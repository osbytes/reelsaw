/**
 * Posting clips (docs/SOCIAL.md): asking for a post now or at a time, cancelling, retrying, and listing what was
 * posted where. Each post is a row whose `social.publish` jobs (publish.ts) carry its `seq`; every change here is one
 * unit of work: the row, its event (clip.post_*) and its job commit together. The web app, `post_clip` and
 * `reelsaw social` call this.
 */
import { randomBytes } from "node:crypto";
import { and, desc, eq, inArray, sql, type SQL } from "drizzle-orm";
import { msg, plural } from "@lingui/core/runtime-macro";
import { SOCIAL_PLATFORM_FACTS, renderedSec, type PostClipInput, type SocialPlatform, type SocialPostStatus, type SocialPrivacy } from "@reelsaw/shared";
import { schema } from "../db/index.js";
import type { SocialPostOrigin, SocialPostRow } from "../db/schema.js";
import { AppError, t } from "../i18n.js";
import { SOCIAL_QUEUE } from "../queue/boss.js";
import type { Services } from "../services.js";
import type { UnitOfWork } from "../uow.js";
import { tokenBox } from "./accounts.js";
import { parseCheckpoint } from "./providers/http.js";
import { providerFor } from "./providers/index.js";
import type { Checkpoint } from "./providers/types.js";

const newPostId = () => `spo_${randomBytes(9).toString("base64url")}`;
export const POST_LIST_MAX = 100;
/** the furthest ahead a post may be scheduled */
const MAX_SCHEDULE_DAYS = 366;

/** Seconds before attempt 2, 3, …; 7 attempts over about 10 h. Rate limits and "still processing" do not use them up. */
const RETRY_DELAYS_SEC = [60, 300, 900, 3600, 3 * 3600, 6 * 3600] as const;
export const MAX_ATTEMPTS = RETRY_DELAYS_SEC.length + 1;
/** a post that has waited on rate limits or a render this long fails instead of waiting on */
export const MAX_WAIT_MS = 3 * 86_400_000;

/** Seconds to wait after `attempt` attempts failed; null = that was the last. */
export function nextDelaySec(attempt: number): number | null {
  return RETRY_DELAYS_SEC[attempt - 1] ?? null;
}

/**
 * A platform's posts-per-day limit (pure): with `publishedAt` the account's posts in the last 24 h, the seconds until
 * the oldest leaves the window when the limit is reached; null when there is room (or no limit).
 */
export function dailyLimitWaitSec(publishedAt: readonly Date[], limit: number | null, now: Date): number | null {
  if (limit === null) return null;
  const day = 86_400_000;
  const inWindow = publishedAt.filter((d) => now.getTime() - d.getTime() < day).sort((a, b) => a.getTime() - b.getTime());
  if (inWindow.length < limit) return null;
  const oldest = inWindow[inWindow.length - limit];
  return oldest ? Math.max(60, Math.ceil((oldest.getTime() + day - now.getTime()) / 1000)) : null;
}

/**
 * The privacy a post uses on a platform: the one asked for, or null when the platform cannot honour it. Never a wider
 * one: a post asked to be private is not posted publicly on a platform that only posts publicly (a manual post is
 * refused, an auto-post records a failed post with the reason).
 */
export function privacyFor(platform: SocialPlatform, asked: SocialPrivacy): SocialPrivacy | null {
  return SOCIAL_PLATFORM_FACTS[platform].privacy.includes(asked) ? asked : null;
}

/** Why a platform cannot take a post with this privacy, in the words the post's error and the refusal share. */
function privacyRefusal(platform: SocialPlatform, privacy: SocialPrivacy) {
  const label = SOCIAL_PLATFORM_FACTS[platform].label;
  return msg({
    id: "social.privacy_unsupported",
    message: msg`${{ label }} posts cannot be ${{ privacy }}; it offers ${{ offered: SOCIAL_PLATFORM_FACTS[platform].privacy.join(", ") }}.`,
  });
}

interface PostView {
  id: string;
  clipId: string;
  projectId: string;
  accountId: string | null;
  platform: SocialPlatform;
  account: string;
  origin: SocialPostOrigin;
  status: SocialPostStatus;
  title: string | null;
  description: string | null;
  hashtags: string[] | null;
  privacy: SocialPrivacy;
  scheduledAt: Date | null;
  attempt: number;
  nextAttemptAt: Date | null;
  platformPostId: string | null;
  url: string | null;
  error: string | null;
  uncertain: boolean;
  publishedAt: Date | null;
  createdAt: Date;
}

const postView = (p: SocialPostRow): PostView => ({
  id: p.id,
  clipId: p.clipId,
  projectId: p.projectId,
  accountId: p.accountId,
  platform: p.platform,
  account: p.accountName,
  origin: p.origin,
  status: p.status,
  title: p.title,
  description: p.description,
  hashtags: p.hashtags,
  privacy: p.privacy,
  scheduledAt: p.scheduledAt,
  attempt: p.attempt,
  nextAttemptAt: p.nextAttemptAt,
  platformPostId: p.platformPostId,
  url: p.url,
  error: p.error,
  uncertain: p.uncertain,
  publishedAt: p.publishedAt,
  createdAt: p.createdAt,
});

const ref = (p: Pick<SocialPostRow, "projectId" | "clipId" | "id" | "platform" | "accountId" | "accountName">) => ({
  projectId: p.projectId,
  clipId: p.clipId,
  postId: p.id,
  platform: p.platform,
  accountId: p.accountId,
  account: p.accountName,
});

/** The first attempt's job, on the unit's connection: at `at`, or now. Keyed by the post and its seq, so it is sent once. */
async function sendPostJob(u: Pick<UnitOfWork, "send">, postId: string, seq: number, at: Date | null, now = new Date(), tag = "") {
  const delay = at ? Math.max(0, Math.ceil((at.getTime() - now.getTime()) / 1000)) : 0;
  await u.send(SOCIAL_QUEUE, { postId, seq }, { singletonKey: `post:${postId}:${seq}${tag}`, ...(delay > 0 ? { startAfterSeconds: delay } : {}) });
}

interface PostRequest extends Omit<PostClipInput, "privacy"> {
  privacy: SocialPrivacy;
  origin?: SocialPostOrigin;
}

/**
 * Post one clip to the accounts asked for, now or at `at`. Each account must be this owner's, connected and offered
 * here, and take the privacy asked for. An auto-post skips a clip already auto-posted to an account (a re-render), and
 * to an account whose platform lacks the privacy asked for it records a failed post saying so instead of posting.
 */
export async function postClip(svc: Services, userId: string, input: PostRequest, now = new Date()): Promise<{ posts: PostView[]; message: string }> {
  const origin = input.origin ?? "user";
  const at = input.at ?? null;
  // every surface hands a Date: one from an unreadable string must not pass the checks below and post right away
  if (at && !Number.isFinite(at.getTime()))
    throw new AppError("BAD_REQUEST", msg({ id: "social.schedule_invalid", message: "That is not a date and time. Give one like 2026-12-24T09:00Z." }));
  if (at && at.getTime() > now.getTime() + MAX_SCHEDULE_DAYS * 86_400_000)
    throw new AppError("BAD_REQUEST", msg({ id: "social.schedule_too_far", message: "Schedule posts at most a year ahead." }));
  if (at && at.getTime() < now.getTime() - 5 * 60_000)
    throw new AppError("BAD_REQUEST", msg({ id: "social.schedule_past", message: "That time has passed. Pick a time ahead, or post now." }));
  const skipped: SocialPostRow[] = [];
  const created = await svc.tx(async (u) => {
    skipped.length = 0;
    const [row] = await u.db
      .select({ clip: schema.clips, project: { id: schema.projects.id, deletedAt: schema.projects.deletedAt } })
      .from(schema.clips)
      .innerJoin(schema.projects, eq(schema.projects.id, schema.clips.projectId))
      .where(and(eq(schema.clips.id, input.clipId), eq(schema.projects.userId, userId)));
    if (!row || row.clip.deletedAt || row.project.deletedAt) throw new AppError("NOT_FOUND", msg({ id: "social.no_such_clip", message: "No such clip" }));
    const clip = row.clip;
    if (clip.status === "failed")
      throw new AppError("CONFLICT", msg({ id: "social.clip_failed", message: "This clip failed to render. Re-render it, then post it." }));
    const accounts = await u.db
      .select()
      .from(schema.socialAccounts)
      .where(and(eq(schema.socialAccounts.userId, userId), inArray(schema.socialAccounts.id, [...new Set(input.accountIds)])));
    if (accounts.length !== new Set(input.accountIds).size)
      throw new AppError("NOT_FOUND", msg({ id: "social.no_such_account", message: "No such connected account" }));
    const out: SocialPostRow[] = [];
    for (const a of accounts) {
      const label = SOCIAL_PLATFORM_FACTS[a.platform].label;
      if (!providerFor(a.platform).configured(svc.config))
        throw new AppError("BAD_REQUEST", msg({ id: "social.platform_gone", message: msg`${{ label }} is no longer set up on this server.` }));
      if (a.status === "reconnect")
        throw new AppError(
          "CONFLICT",
          msg({ id: "social.account_reconnect", message: msg`Reconnect the ${{ label }} account ${{ name: a.name }} first (Settings → Connected accounts).` }),
        );
      const privacy = privacyFor(a.platform, input.privacy);
      if (!privacy) {
        if (origin !== "auto") throw new AppError("BAD_REQUEST", privacyRefusal(a.platform, input.privacy));
        // an auto-post never widens who sees the clip: the account is skipped, and the post row says why (once per clip)
        const error = t(privacyRefusal(a.platform, input.privacy));
        const [p] = await u.db
          .insert(schema.socialPosts)
          .values({
            id: newPostId(),
            userId,
            projectId: clip.projectId,
            clipId: clip.id,
            accountId: a.id,
            platform: a.platform,
            accountName: accountName(a),
            origin,
            status: "failed",
            privacy: input.privacy,
            error,
            runStartedAt: now,
          })
          .onConflictDoNothing({ target: [schema.socialPosts.clipId, schema.socialPosts.accountId], where: sql`${schema.socialPosts.origin} = 'auto'` })
          .returning();
        if (p) {
          await u.emit("clip.post_failed", { ...ref(p), error });
          skipped.push(p);
        }
        continue;
      }
      // the file that gets posted: freeze holds, the cold open and the intro / outro make it longer than the span
      const duration = renderedSec(clip);
      const max = SOCIAL_PLATFORM_FACTS[a.platform].maxDurationSec;
      // YouTube takes longer videos too (as regular videos rather than Shorts); the rest refuse them
      if (a.platform !== "youtube" && duration > max + 1)
        throw new AppError(
          "BAD_REQUEST",
          msg({
            id: "social.clip_too_long",
            message: msg`${{ label }} takes videos up to ${{ max }} s through its API; this clip is ${{ duration: Math.round(duration) }} s. Shorten it first.`,
          }),
        );
      const scheduled = at && at.getTime() > now.getTime() + 30_000 ? at : null;
      const values = {
        id: newPostId(),
        userId,
        projectId: clip.projectId,
        clipId: clip.id,
        accountId: a.id,
        platform: a.platform,
        accountName: accountName(a),
        origin,
        status: scheduled ? ("scheduled" as const) : ("queued" as const),
        title: input.title ?? null,
        description: input.description ?? null,
        hashtags: input.hashtags ?? null,
        privacy,
        scheduledAt: scheduled,
        runStartedAt: scheduled ?? now,
        nextAttemptAt: scheduled ?? now,
      };
      const [p] =
        origin === "auto"
          ? await u.db
              .insert(schema.socialPosts)
              .values(values)
              .onConflictDoNothing({ target: [schema.socialPosts.clipId, schema.socialPosts.accountId], where: sql`${schema.socialPosts.origin} = 'auto'` })
              .returning()
          : await u.db.insert(schema.socialPosts).values(values).returning();
      if (!p) continue;
      await sendPostJob(u, p.id, p.seq, scheduled, now);
      await u.emit("clip.post_scheduled", { ...ref(p), at: scheduled?.toISOString() ?? null, ...(origin === "auto" ? { auto: true } : {}) });
      out.push(p);
    }
    return out;
  });
  const log = svc.log.child({ module: "social" });
  if (created.length) log.info({ userId, clipId: input.clipId, posts: created.map((p) => p.id), origin, at: at?.toISOString() }, "social posts queued");
  if (skipped.length)
    log.warn({ userId, clipId: input.clipId, posts: skipped.map((p) => p.id), privacy: input.privacy }, "auto-post skipped accounts without that privacy");
  const n = created.length;
  return {
    posts: created.map(postView),
    message: at
      ? t(msg({ id: "social.scheduled", message: plural({ n }, { one: "Scheduled # post.", other: "Scheduled # posts." }) }))
      : t(msg({ id: "social.queued", message: plural({ n }, { one: "Posting to # account now.", other: "Posting to # accounts now." }) })),
  };
}

const accountName = (a: { name: string; handle: string | null }) => (a.handle ? `${a.name} (@${a.handle.replace(/^@/, "")})` : a.name);

async function ownPostForUpdate(u: Pick<UnitOfWork, "db">, userId: string, postId: string) {
  const [p] = await u.db
    .select()
    .from(schema.socialPosts)
    .where(and(eq(schema.socialPosts.id, postId), eq(schema.socialPosts.userId, userId)))
    .for("update");
  if (!p) throw new AppError("NOT_FOUND", msg({ id: "social.no_such_post", message: "No such post" }));
  return p;
}

/**
 * Cancel a post that has not gone out. One that is uploading stops at its next step; one the platform already took
 * cannot be called back from here (delete it on the platform).
 */
export async function cancelPost(svc: Services, userId: string, postId: string) {
  const row = await svc.tx(async (u) => {
    const p = await ownPostForUpdate(u, userId, postId);
    if (p.status === "published")
      throw new AppError("CONFLICT", msg({ id: "social.already_published", message: "This post is already published; delete it on the platform." }));
    if (p.status === "cancelled" || p.status === "failed") return p;
    const [r] = await u.db
      .update(schema.socialPosts)
      .set({ status: "cancelled", seq: sql`${schema.socialPosts.seq} + 1`, nextAttemptAt: null, updatedAt: new Date() })
      .where(eq(schema.socialPosts.id, p.id))
      .returning();
    await u.emit("clip.post_cancelled", { ...ref(p), reason: "Cancelled by its owner." });
    return r ?? p;
  });
  return { post: postView(row), message: t(msg({ id: "social.cancelled", message: "Post cancelled." })) };
}

/**
 * Whether a retry keeps the post's checkpoint (pure): only one from which the platform may already hold the post (its
 * last chunk sent, its publish call begun), so the retry asks the platform about it instead of posting a second copy.
 * Anything earlier is dropped and the retry starts over with a new upload: a container, session or publish id the
 * platform refused, or let expire, would refuse it again on every retry. A post that failed as uncertain starts over
 * too: retrying it is the owner saying it is not there. An unreadable checkpoint (its key is gone) cannot be resumed.
 */
export function keepsCheckpoint(platform: SocialPlatform, checkpoint: Checkpoint | null, uncertain: boolean): boolean {
  if (uncertain || !checkpoint) return false;
  return providerFor(platform).mayHavePosted(checkpoint);
}

/**
 * Try a failed or cancelled post again: from where it got to when the platform may already have it, otherwise anew
 * (keepsCheckpoint). The wait limits start again from now.
 */
export async function retryPost(svc: Services, userId: string, postId: string, now = new Date()) {
  const row = await svc.tx(async (u) => {
    const p = await ownPostForUpdate(u, userId, postId);
    if (p.status !== "failed" && p.status !== "cancelled")
      throw new AppError("CONFLICT", msg({ id: "social.retry_not_failed", message: "Only a failed or cancelled post can be tried again." }));
    if (!p.accountId)
      throw new AppError("CONFLICT", msg({ id: "social.retry_no_account", message: "Its account was disconnected. Connect it again and post the clip anew." }));
    // an auto-post recorded as failed because the platform lacks its privacy: retrying would not change that
    if (!privacyFor(p.platform, p.privacy)) throw new AppError("BAD_REQUEST", privacyRefusal(p.platform, p.privacy));
    let checkpoint: Checkpoint | null = null;
    if (p.checkpointSealed)
      try {
        checkpoint = parseCheckpoint(tokenBox(svc.config).decrypt(p.checkpointSealed));
      } catch {
        // sealed under a key that is gone: nothing can resume from it, so the retry starts over (keepsCheckpoint)
        checkpoint = null;
      }
    const keep = keepsCheckpoint(p.platform, checkpoint, p.uncertain);
    const [r] = await u.db
      .update(schema.socialPosts)
      .set({
        status: "queued",
        seq: sql`${schema.socialPosts.seq} + 1`,
        attempt: 0,
        error: null,
        uncertain: false,
        nextAttemptAt: now,
        scheduledAt: null,
        runStartedAt: now,
        ...(keep ? {} : { checkpointSealed: null, renderGen: null }),
        updatedAt: now,
      })
      .where(eq(schema.socialPosts.id, p.id))
      .returning();
    if (!r) throw new AppError("NOT_FOUND", msg({ id: "social.no_such_post", message: "No such post" }));
    await sendPostJob(u, r.id, r.seq, null, now);
    await u.emit("clip.post_scheduled", { ...ref(r), at: null });
    return r;
  });
  return { post: postView(row), message: t(msg({ id: "social.retrying", message: "Trying the post again now." })) };
}

interface ListPostsInput {
  clipId?: string | undefined;
  projectId?: string | undefined;
  status?: SocialPostStatus | undefined;
  /** the `nextCursor` of the previous page */
  cursor?: string | undefined;
  limit?: number | undefined;
}

/**
 * A list cursor's time: created_at to the microsecond, as Postgres keeps it. A JavaScript Date holds milliseconds, so a
 * cursor written from one falls between posts created in one transaction (same created_at) and skips the rest of them.
 */
const CURSOR_AT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z$/;

/** A page of the account's posts, newest first, keyed on (created_at, id); the cursor carries created_at to the microsecond. */
export async function listPosts(svc: Pick<Services, "database">, userId: string, input: ListPostsInput = {}) {
  const p = schema.socialPosts;
  const limit = Math.min(input.limit ?? 50, POST_LIST_MAX);
  const filters: SQL[] = [eq(p.userId, userId)];
  if (input.clipId) filters.push(eq(p.clipId, input.clipId));
  if (input.projectId) filters.push(eq(p.projectId, input.projectId));
  if (input.status) filters.push(eq(p.status, input.status));
  const where = and(...filters);
  let page = where;
  if (input.cursor) {
    const [at, id] = input.cursor.split("|");
    if (at && id && CURSOR_AT.test(at)) page = and(where, sql`(${p.createdAt}, ${p.id}) < (${at}::timestamptz, ${id})`);
  }
  const [rows, [{ total } = { total: 0 }]] = await Promise.all([
    svc.database.db
      .select({ post: p, at: sql<string>`to_char(${p.createdAt} at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')` })
      .from(p)
      .where(page)
      .orderBy(desc(p.createdAt), desc(p.id))
      .limit(limit + 1),
    svc.database.db.select({ total: sql<number>`count(*)::int` }).from(p).where(where),
  ]);
  const items = rows.slice(0, limit);
  const last = items.at(-1);
  return { items: items.map((r) => postView(r.post)), nextCursor: rows.length > limit && last ? `${last.at}|${last.post.id}` : null, total: Number(total) };
}

/** Posts of these clips (a project page, get_clip): bounded per clip by what a person posts. */
export async function postsOfClips(svc: Pick<Services, "database">, userId: string, clipIds: readonly string[]): Promise<PostView[]> {
  if (!clipIds.length) return [];
  const rows = await svc.database.db
    .select()
    .from(schema.socialPosts)
    .where(and(eq(schema.socialPosts.userId, userId), inArray(schema.socialPosts.clipId, [...clipIds])))
    .orderBy(desc(schema.socialPosts.createdAt))
    .limit(500);
  return rows.map(postView);
}

/** Auto-post settings name accounts by id; the ones the owner still has, connected, on an offered platform. */
export async function usableAccountIds(svc: Services, userId: string, ids: readonly string[]): Promise<string[]> {
  if (!ids.length) return [];
  const rows = await svc.database.db
    .select({ id: schema.socialAccounts.id, platform: schema.socialAccounts.platform })
    .from(schema.socialAccounts)
    .where(and(eq(schema.socialAccounts.userId, userId), inArray(schema.socialAccounts.id, [...ids]), eq(schema.socialAccounts.status, "active")));
  return rows.filter((r) => providerFor(r.platform).configured(svc.config)).map((r) => r.id);
}
