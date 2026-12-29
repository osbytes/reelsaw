/**
 * The `social.publish` job (docs/SOCIAL.md, "How posting works"): one attempt at one post. The claim is a conditional
 * update on the post's status and `seq`, so a job that runs twice, early, or after a cancel exits. The provider saves
 * its progress (an upload session, a publish id) as it goes; `save` also renews the heartbeat and stops the attempt
 * when the post was cancelled or retried meanwhile. What comes back decides the row: published (clip.posted), still
 * processing (look again soon), a rate limit (wait it out), a failure worth retrying (backoff), or a failure for good
 * (clip.post_failed). An answer that leaves it unknown whether the platform has the post fails as uncertain and is never
 * posted again on its own. A refusal drops the checkpoint with it: the session, container or publish id the platform
 * refused would refuse every retry, so a retry starts over.
 */
import { and, eq, gte, inArray, sql } from "drizzle-orm";
import { SOCIAL_PLATFORM_FACTS, renderedSec } from "@reelsaw/shared";
import { schema } from "../db/index.js";
import type { SocialPostRow } from "../db/schema.js";
import { SOCIAL_QUEUE } from "../queue/boss.js";
import type { Services } from "../services.js";
import { AccountUnusable, accessTokenFor, markReconnect, providerEnv, refreshDueAccounts, tokenBox } from "./accounts.js";
import { dailyLimitWaitSec, MAX_ATTEMPTS, MAX_WAIT_MS, nextDelaySec, privacyFor } from "./posts.js";
import { parseCheckpoint, ProviderError } from "./providers/http.js";
import { providerFor } from "./providers/index.js";
import type { Checkpoint, VideoSource } from "./providers/types.js";
import { composePost } from "./text.js";
import { clipVideo } from "./video.js";

/** a `posting` row whose heartbeat is older than this belonged to a process that died mid-upload */
const STUCK_MS = 15 * 60_000;
const SWEEP_MS = 5 * 60_000;

interface PublishJob {
  postId: string;
  seq: number;
}

/** The post moved on (cancelled, retried, swept) while this attempt ran: it stops without writing. */
class Superseded extends Error {}

interface PublishOptions {
  /** tests: instead of the network */
  fetch?: typeof fetch;
  now?: () => Date;
  /** tests: instead of reading the render from storage */
  video?: (clip: { id: string; outputKey: string; outputBytes: number | null; durationSec: number }) => Promise<VideoSource>;
}

type Outcome =
  | { kind: "published"; postId: string; url: string | null; renderGen: number }
  | { kind: "wait"; seconds: number; reason: string; countsAttempt: boolean; checkpoint?: Checkpoint }
  /** `dropCheckpoint`: the platform refused what the checkpoint names, so a retry must not resume from it */
  | { kind: "failed"; error: string; uncertain: boolean; dropCheckpoint?: boolean }
  | { kind: "cancelled"; reason: string };

/**
 * One attempt. Returns the row as it was left, or null when the job had nothing to do (stale seq, not due, gone).
 * The worker runs it per job; tests call it with a mocked fetch and video.
 */
export async function publishOnce(svc: Services, job: PublishJob, opts: PublishOptions = {}): Promise<SocialPostRow | null> {
  const now = opts.now?.() ?? new Date();
  const db = svc.database.db;
  const P = schema.socialPosts;
  const [post] = await db
    .update(P)
    .set({ status: "posting", attempt: sql`${P.attempt} + 1`, heartbeatAt: now, nextAttemptAt: null, updatedAt: now })
    .where(
      and(
        eq(P.id, job.postId),
        eq(P.seq, job.seq),
        inArray(P.status, ["scheduled", "queued"]),
        sql`coalesce(${P.nextAttemptAt}, now()) <= ${new Date(now.getTime() + 5000)}`,
      ),
    )
    .returning();
  if (!post) return null;
  const log = svc.log.child({
    module: "social",
    postId: post.id,
    clipId: post.clipId,
    projectId: post.projectId,
    userId: post.userId,
    platform: post.platform,
  });
  let outcome: Outcome;
  try {
    outcome = await attempt(svc, post, now, opts, log);
  } catch (err) {
    if (err instanceof Superseded) {
      log.info({ seq: job.seq }, "social post attempt superseded");
      return null;
    }
    // a bug, the database or storage, not the platform: retried on the same schedule
    log.error({ err, attempt: post.attempt }, "social post attempt failed");
    const delay = nextDelaySec(post.attempt);
    outcome =
      delay === null
        ? { kind: "failed", error: `Reelsaw could not post this: ${err instanceof Error ? err.message.slice(0, 200) : String(err)}`, uncertain: false }
        : { kind: "wait", seconds: delay, reason: "error", countsAttempt: true };
  }
  return record(svc, post, outcome, now, log);
}

async function attempt(svc: Services, post: SocialPostRow, now: Date, opts: PublishOptions, log: Services["log"]): Promise<Outcome> {
  const db = svc.database.db;
  // since this run began (asked for, its scheduled time, or a retry), so a retried post gets the whole wait again
  const waited = now.getTime() - post.runStartedAt.getTime();
  const [row] = await db
    .select({ clip: schema.clips, projectDeleted: schema.projects.deletedAt })
    .from(schema.clips)
    .innerJoin(schema.projects, eq(schema.projects.id, schema.clips.projectId))
    .where(eq(schema.clips.id, post.clipId));
  if (!row || row.projectDeleted || row.clip.deletedAt) return { kind: "cancelled", reason: "The clip or its project was deleted." };
  const clip = row.clip;
  if (!post.accountId) return { kind: "cancelled", reason: "The account was disconnected." };
  if (clip.status === "failed") return { kind: "failed", error: "The clip failed to render.", uncertain: false };
  // a clip being (re-)rendered is posted once its render is done, never from the file it is replacing
  if (clip.status !== "done" || !clip.outputKey) {
    if (waited > MAX_WAIT_MS) return { kind: "failed", error: "The clip did not finish rendering in time.", uncertain: false };
    return { kind: "wait", seconds: 60, reason: "render", countsAttempt: false };
  }
  const provider = providerFor(post.platform);
  const label = SOCIAL_PLATFORM_FACTS[post.platform].label;
  // postClip and retryPost refuse these; a row that says otherwise is never posted with a wider audience than it asks
  if (!privacyFor(post.platform, post.privacy)) return { kind: "failed", error: `${label} cannot post as ${post.privacy}.`, uncertain: false };
  if (provider.dailyPostLimit !== null) {
    const recent = await db
      .select({ at: schema.socialPosts.publishedAt })
      .from(schema.socialPosts)
      .where(and(eq(schema.socialPosts.accountId, post.accountId), gte(schema.socialPosts.publishedAt, new Date(now.getTime() - 86_400_000))));
    const wait = dailyLimitWaitSec(
      recent.flatMap((r) => (r.at ? [r.at] : [])),
      provider.dailyPostLimit,
      now,
    );
    if (wait !== null) {
      log.info({ limit: provider.dailyPostLimit, waitSec: wait }, "social post waits for the daily limit");
      return { kind: "wait", seconds: wait, reason: "daily limit", countsAttempt: false };
    }
  }
  let token: string;
  let account: { externalId: string; handle: string | null; meta: Record<string, string> };
  try {
    const t = await accessTokenFor(svc, post.accountId, opts.fetch);
    token = t.token;
    account = { externalId: t.account.externalId, handle: t.account.handle, meta: t.account.meta };
  } catch (err) {
    if (err instanceof AccountUnusable) return { kind: "failed", error: err.message, uncertain: false };
    throw err;
  }
  const durationSec = renderedSec(clip);
  const ref = { id: clip.id, outputKey: clip.outputKey, outputBytes: clip.outputBytes, durationSec };
  const video = await (opts.video ? opts.video(ref) : clipVideo(svc, ref, post.userId));
  const text = composePost(post.platform, {
    title: post.title ?? clip.title,
    description: post.description ?? clip.caption,
    hashtags: post.hashtags ?? clip.hashtags,
  });
  const box = tokenBox(svc.config);
  let checkpoint = post.checkpointSealed ? parseCheckpoint(box.decrypt(post.checkpointSealed)) : null;
  // the progress saved belongs to the render it uploaded; the clip has been re-rendered since
  if (checkpoint && post.renderGen !== null && post.renderGen !== clip.renderGen) {
    if (provider.mayHavePosted(checkpoint))
      return {
        kind: "failed",
        error: `The clip was re-rendered while ${label} may already have taken the earlier version; check the account, then retry to post the new one.`,
        uncertain: true,
      };
    log.info({ uploadedGen: post.renderGen, renderGen: clip.renderGen }, "social post starts over with the new render");
    checkpoint = null;
  }
  const controller = new AbortController();
  const save = async (c: Checkpoint) => {
    const [ok] = await db
      .update(schema.socialPosts)
      .set({ checkpointSealed: box.encrypt(JSON.stringify(c)), heartbeatAt: new Date(), renderGen: clip.renderGen, updatedAt: new Date() })
      .where(and(eq(schema.socialPosts.id, post.id), eq(schema.socialPosts.seq, post.seq), eq(schema.socialPosts.status, "posting")))
      .returning({ id: schema.socialPosts.id });
    if (!ok) {
      controller.abort();
      throw new Superseded();
    }
  };
  log.debug({ attempt: post.attempt, resumed: !!checkpoint, bytes: video.size, privacy: post.privacy }, "social post uploading");
  try {
    const r = await provider.publish({
      env: providerEnv(svc.config, post.platform, opts.fetch),
      accessToken: token,
      account,
      video,
      text,
      privacy: post.privacy,
      checkpoint,
      save,
      signal: controller.signal,
    });
    if (r.status === "published") return { kind: "published", postId: r.postId, url: r.url, renderGen: clip.renderGen };
    if (waited > MAX_WAIT_MS) return { kind: "failed", error: `${label} did not finish processing the video in time.`, uncertain: true };
    return { kind: "wait", seconds: r.retryInSec, reason: "processing", countsAttempt: false, checkpoint: r.checkpoint };
  } catch (err) {
    if (err instanceof Superseded) throw err;
    if (!(err instanceof ProviderError)) throw err;
    log.warn({ kind: err.kind, reason: err.message, attempt: post.attempt }, "social post attempt refused");
    switch (err.kind) {
      case "auth":
        await markReconnect({ db }, post.accountId, err.message);
        return { kind: "failed", error: `Reconnect the ${label} account: ${err.message}`, uncertain: false };
      case "rate_limited":
        if (waited > MAX_WAIT_MS) return { kind: "failed", error: err.message, uncertain: false };
        return { kind: "wait", seconds: err.retryAfterSec ?? 900, reason: "rate limit", countsAttempt: false };
      case "transient": {
        const delay = nextDelaySec(post.attempt);
        return delay === null
          ? { kind: "failed", error: err.message, uncertain: false }
          : { kind: "wait", seconds: delay, reason: "retry", countsAttempt: true };
      }
      case "rejected":
        return { kind: "failed", error: err.message, uncertain: false, dropCheckpoint: true };
      case "uncertain":
        return { kind: "failed", error: err.message, uncertain: true };
    }
  }
}

const refOf = (p: SocialPostRow) => ({
  projectId: p.projectId,
  clipId: p.clipId,
  postId: p.id,
  platform: p.platform,
  accountId: p.accountId,
  account: p.accountName,
});

/** Write the attempt's outcome with its event and next job, in one unit of work. */
async function record(svc: Services, post: SocialPostRow, o: Outcome, now: Date, log: Services["log"]): Promise<SocialPostRow | null> {
  const P = schema.socialPosts;
  const box = tokenBox(svc.config);
  return svc.tx(async (u) => {
    // a published post is recorded even if it was cancelled meanwhile: it is live on the platform, and the row says so
    const mine = o.kind === "published" ? eq(P.id, post.id) : and(eq(P.id, post.id), eq(P.seq, post.seq), eq(P.status, "posting"));
    switch (o.kind) {
      case "published": {
        const [r] = await u.db
          .update(P)
          .set({
            status: "published",
            platformPostId: o.postId,
            url: o.url,
            publishedAt: now,
            error: null,
            uncertain: false,
            nextAttemptAt: null,
            renderGen: o.renderGen,
            updatedAt: now,
          })
          .where(mine)
          .returning();
        if (r) await u.emit("clip.posted", { ...refOf(r), platformPostId: o.postId, url: o.url });
        log.info({ platformPostId: o.postId, url: o.url, attempt: post.attempt }, "social post published");
        return r ?? null;
      }
      case "wait": {
        const at = new Date(now.getTime() + o.seconds * 1000);
        const [r] = await u.db
          .update(P)
          .set({
            status: "queued",
            nextAttemptAt: at,
            // waiting on a render, a limit or the platform's processing is not a failed attempt
            ...(o.countsAttempt ? {} : { attempt: sql`greatest(${P.attempt} - 1, 0)` }),
            ...(o.checkpoint ? { checkpointSealed: box.encrypt(JSON.stringify(o.checkpoint)) } : {}),
            updatedAt: now,
          })
          .where(mine)
          .returning();
        if (r)
          await u.send(SOCIAL_QUEUE, { postId: r.id, seq: r.seq }, { singletonKey: `post:${r.id}:${r.seq}:${at.getTime()}`, startAfterSeconds: o.seconds });
        if (o.reason !== "processing" && o.reason !== "render")
          log.info({ waitSec: o.seconds, reason: o.reason, attempt: post.attempt, max: MAX_ATTEMPTS }, "social post waits");
        return r ?? null;
      }
      case "failed": {
        const [r] = await u.db
          .update(P)
          .set({
            status: "failed",
            error: o.error,
            uncertain: o.uncertain,
            nextAttemptAt: null,
            ...(o.dropCheckpoint ? { checkpointSealed: null, renderGen: null } : {}),
            updatedAt: now,
          })
          .where(mine)
          .returning();
        if (r) await u.emit("clip.post_failed", { ...refOf(r), error: o.error, ...(o.uncertain ? { uncertain: true } : {}) });
        // the platform or the account is the user's, not the operator's: a warning, never an error report
        log.warn({ reason: o.error, uncertain: o.uncertain, attempt: post.attempt }, "social post failed");
        return r ?? null;
      }
      case "cancelled": {
        const [r] = await u.db
          .update(P)
          .set({ status: "cancelled", error: o.reason, seq: sql`${P.seq} + 1`, nextAttemptAt: null, updatedAt: now })
          .where(mine)
          .returning();
        if (r) await u.emit("clip.post_cancelled", { ...refOf(r), reason: o.reason });
        log.info({ reason: o.reason }, "social post cancelled");
        return r ?? null;
      }
    }
  });
}

/**
 * Posts whose job was lost: a `posting` row whose process died (no heartbeat for 15 minutes) goes back to queued, and
 * a due row gets a job. A `posting` row also gets a new `seq`: its process may only have been asleep, and the old attempt
 * must find itself superseded, not go on uploading beside the new one. Bounded batches, `skip locked` so two processes'
 * sweeps never take the same rows; a job for a post that a live job will claim first finds nothing to do (the claim is
 * conditional).
 */
export async function requeueStuckPosts(svc: Services): Promise<number> {
  const rows = await svc.tx(async (u) => {
    const { rows } = await u.db.execute<{ id: string; seq: number }>(sql`
      with stuck as (
        select id from social_posts
        where (status = 'posting' and heartbeat_at < now() - ${`${STUCK_MS / 1000} seconds`}::interval)
           or (status in ('scheduled', 'queued') and next_attempt_at < now() - ${`${STUCK_MS / 1000} seconds`}::interval)
        order by id limit 200
        for update skip locked)
      update social_posts p set status = case when p.status = 'posting' then 'queued' else p.status end,
        seq = case when p.status = 'posting' then p.seq + 1 else p.seq end, next_attempt_at = now()
      from stuck where p.id = stuck.id
      returning p.id, p.seq`);
    for (const r of rows) await u.send(SOCIAL_QUEUE, { postId: r.id, seq: Number(r.seq) }, { singletonKey: `post:${r.id}:${r.seq}:sweep` });
    return rows;
  });
  if (rows.length) svc.log.child({ module: "social" }).warn({ posts: rows.length }, "requeued social posts whose job was lost");
  return rows.length;
}

/** The worker side: publish jobs, the sweep for lost ones, and the refresh of tokens that run out unused. */
export async function startSocialWorker(svc: Services): Promise<() => void> {
  const { boss } = svc.queue;
  const log = svc.log.child({ module: "social" });
  await boss.work<PublishJob>(SOCIAL_QUEUE, { pollingIntervalSeconds: 2, localConcurrency: svc.config.SOCIAL_POST_CONCURRENCY }, async ([job]) => {
    if (!job) return;
    await publishOnce(svc, job.data).catch((err: unknown) =>
      // recording the outcome failed (the database): the sweep requeues the post once its heartbeat is stale
      log.error({ err, postId: job.data.postId, jobId: job.id }, "social post not recorded"),
    );
  });
  const sweep = () => {
    void requeueStuckPosts(svc).catch((err: unknown) => log.warn({ err }, "social sweep failed"));
    void refreshDueAccounts(svc).catch((err: unknown) => log.warn({ err }, "social token refresh sweep failed"));
  };
  const timer = setInterval(sweep, SWEEP_MS);
  timer.unref();
  return () => clearInterval(timer);
}
