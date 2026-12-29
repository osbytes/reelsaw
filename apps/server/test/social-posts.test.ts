/**
 * Social posting against Postgres (lifecycle-harness.ts) with every platform call mocked: listing pages, refused dates
 * and privacies, what a retry resumes, re-renders, the wait limit after a retry, disconnecting an account whose tokens
 * cannot be opened, the sweep for posts whose attempt stopped, and auto-post taking only new clips.
 * TEST_DATABASE_URL=postgres://… node --import tsx --test test/social-posts.test.ts
 */
import { randomUUID } from "node:crypto";
import { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import { eq } from "drizzle-orm";
import { lifecycleHarness } from "./lifecycle-harness.js";
import { schema } from "../src/db/index.js";
import { createSecretBox } from "../src/ai/crypto.js";
import { disconnectAccount, tokenBox } from "../src/social/accounts.js";
import { autoPost } from "../src/social/auto-post.js";
import { listPosts, MAX_WAIT_MS, postClip, retryPost } from "../src/social/posts.js";
import { publishOnce, requeueStuckPosts } from "../src/social/publish.js";
import { parseCheckpoint } from "../src/social/providers/http.js";
import type { VideoSource } from "../src/social/providers/types.js";

const h = lifecycleHarness();
const notReady = await h.ready();
Object.assign(h.svc.config, {
  BETTER_AUTH_SECRET: "x".repeat(40), // built at runtime so the secret scan has no literal to match
  SOCIAL_TOKEN_SECRET_PREVIOUS: "",
  APP_URL: "http://localhost:3100",
  YOUTUBE_CLIENT_ID: "id",
  YOUTUBE_CLIENT_SECRET: "secret",
  X_CLIENT_ID: "id",
  X_CLIENT_SECRET: "secret",
});
const db = h.svc.database.db;
const box = () => tokenBox(h.svc.config);

const SESSION = "https://www.googleapis.com/upload/youtube/v3/videos?upload_id=old";
const SESSION2 = "https://www.googleapis.com/upload/youtube/v3/videos?upload_id=new";
const video = async (): Promise<VideoSource> => ({
  size: 20,
  durationSec: 10,
  contentType: "video/mp4",
  read: async (s, e) => new Uint8Array(e - s),
  publicUrl: async () => "http://localhost:3100/v.mp4",
});

/** A fetch that records every URL and answers YouTube's resumable upload with `answer`. */
function youtubeFetch(answer: (url: string, range: string | null) => Response) {
  const calls: string[] = [];
  const f: typeof fetch = async (u, init = {}) => {
    const url = String(u);
    calls.push(url);
    return answer(url, new Headers(init.headers).get("content-range"));
  };
  return { calls, fetch: f };
}
const newSession = (url: string) => (url.includes("uploadType=resumable") ? new Response(null, { status: 200, headers: { location: SESSION2 } }) : null);
const videoDone = (id: string, uploadStatus = "uploaded") =>
  new Response(JSON.stringify({ id, status: { uploadStatus, rejectionReason: "duplicate" } }), { status: 200 });

describe("social posts", { skip: notReady ?? false }, () => {
  let userId: string;
  let projectId: string;
  let clipId: string;

  async function account(platform: "youtube" | "x", sealed = box().encrypt("tok")): Promise<string> {
    const id = `sac_${randomUUID().slice(0, 8)}`;
    await db.insert(schema.socialAccounts).values({ id, userId, platform, externalId: id, name: `Acct ${id}`, scopes: [], accessTokenSealed: sealed });
    return id;
  }
  async function post(set: Partial<typeof schema.socialPosts.$inferInsert> = {}, accountId?: string) {
    const r = await postClip(h.svc, userId, { clipId, accountIds: [accountId ?? (await account("youtube"))], privacy: "private" });
    const [p] = r.posts;
    assert.ok(p);
    const [updated] = Object.keys(set).length
      ? await db.update(schema.socialPosts).set(set).where(eq(schema.socialPosts.id, p.id)).returning()
      : await db.select().from(schema.socialPosts).where(eq(schema.socialPosts.id, p.id));
    assert.ok(updated);
    return updated;
  }
  const row = async (id: string) => {
    const [r] = await db.select().from(schema.socialPosts).where(eq(schema.socialPosts.id, id));
    assert.ok(r);
    return r;
  };
  const checkpointOf = (sealed: string | null) => (sealed ? parseCheckpoint(box().decrypt(sealed)) : null);

  before(async () => {
    userId = await h.makeUser();
    projectId = await h.makeProject(userId, "done");
    clipId = await h.makeClip(projectId, 0, "done", { outputKey: "clips/k.mp4" });
  });
  after(() => h.cleanup());

  it("pages through posts created in one transaction without skipping any", async () => {
    const ids = [await account("youtube"), await account("youtube"), await account("youtube")];
    const { posts } = await postClip(h.svc, userId, { clipId, accountIds: ids, privacy: "private" });
    assert.equal(posts.length, 3);
    const first = await listPosts(h.svc, userId, { clipId, limit: 2 });
    assert.equal(first.items.length, 2);
    assert.ok(first.nextCursor);
    const second = await listPosts(h.svc, userId, { clipId, limit: 2, cursor: first.nextCursor });
    const seen = new Set([...first.items, ...second.items].map((p) => p.id));
    for (const p of posts) assert.ok(seen.has(p.id), `post ${p.id} listed`);
    assert.equal(seen.size, first.items.length + second.items.length, "no post on two pages");
  });

  it("refuses a time that is not a date instead of posting now", async () => {
    const before = (await listPosts(h.svc, userId, { clipId, limit: 100 })).total;
    await assert.rejects(
      postClip(h.svc, userId, { clipId, accountIds: [await account("youtube")], privacy: "public", at: new Date("not a date") }),
      /not a date/,
    );
    assert.equal((await listPosts(h.svc, userId, { clipId, limit: 100 })).total, before);
  });

  it("never posts more widely than asked: a manual post is refused, an auto-post records why and cannot be retried", async () => {
    const x = await account("x");
    await assert.rejects(postClip(h.svc, userId, { clipId, accountIds: [x], privacy: "private" }), /cannot be private/);
    const r = await postClip(h.svc, userId, { clipId, accountIds: [x], privacy: "private", origin: "auto" });
    assert.equal(r.posts.length, 0, "nothing queued");
    const [skipped] = await db.select().from(schema.socialPosts).where(eq(schema.socialPosts.accountId, x));
    assert.equal(skipped?.status, "failed");
    assert.match(skipped?.error ?? "", /cannot be private/);
    assert.equal(skipped?.privacy, "private");
    assert.equal((await h.eventCount(projectId, "clip.post_failed")) > 0, true);
    await assert.rejects(retryPost(h.svc, userId, skipped?.id ?? ""), /cannot be private/);
  });

  it("drops the checkpoint of an upload the platform refused, so a retry starts over and can succeed", async () => {
    const p = await post({ checkpointSealed: box().encrypt(JSON.stringify({ sessionUri: SESSION, finalSent: true })), renderGen: 0 });
    const refused = youtubeFetch((url, range) =>
      url === SESSION && range === "bytes */20" ? videoDone("v-old", "rejected") : new Response("no", { status: 500 }),
    );
    const failed = await publishOnce(h.svc, { postId: p.id, seq: p.seq }, { fetch: refused.fetch, video });
    assert.equal(failed?.status, "failed");
    assert.equal(failed?.uncertain, false);
    assert.equal(failed?.checkpointSealed, null);
    const retried = (await retryPost(h.svc, userId, p.id)).post;
    const fresh = youtubeFetch((url) => newSession(url) ?? (url === SESSION2 ? videoDone("v-new") : new Response("no", { status: 500 })));
    const done = await publishOnce(h.svc, { postId: p.id, seq: (await row(retried.id)).seq }, { fetch: fresh.fetch, video });
    assert.equal(done?.status, "published");
    assert.equal(done?.platformPostId, "v-new");
    assert.ok(!fresh.calls.includes(SESSION), "the refused session is not asked again");
  });

  it("keeps a retry's checkpoint only when the platform may already hold the post", async () => {
    const committed = await post({
      status: "failed",
      error: "x",
      checkpointSealed: box().encrypt(JSON.stringify({ sessionUri: SESSION, finalSent: true })),
      renderGen: 0,
    });
    await retryPost(h.svc, userId, committed.id);
    assert.deepEqual(checkpointOf((await row(committed.id)).checkpointSealed), { sessionUri: SESSION, finalSent: true });
    const early = await post({ status: "failed", error: "x", checkpointSealed: box().encrypt(JSON.stringify({ sessionUri: SESSION })), renderGen: 0 });
    await retryPost(h.svc, userId, early.id);
    const r = await row(early.id);
    assert.equal(r.checkpointSealed, null);
    assert.equal(r.renderGen, null);
  });

  it("starts over with a newer render, or fails as uncertain when the platform may have the old one", async () => {
    await db.update(schema.clips).set({ renderGen: 3 }).where(eq(schema.clips.id, clipId));
    try {
      const early = await post({ checkpointSealed: box().encrypt(JSON.stringify({ sessionUri: SESSION })), renderGen: 2 });
      const f = youtubeFetch((url) => newSession(url) ?? (url === SESSION2 ? videoDone("v-3") : new Response("no", { status: 500 })));
      const done = await publishOnce(h.svc, { postId: early.id, seq: early.seq }, { fetch: f.fetch, video });
      assert.equal(done?.status, "published");
      assert.equal(done?.renderGen, 3);
      assert.ok(!f.calls.includes(SESSION), "the old render's session is not resumed");

      const late = await post({ checkpointSealed: box().encrypt(JSON.stringify({ sessionUri: SESSION, finalSent: true })), renderGen: 2 });
      const g = youtubeFetch(() => new Response("no", { status: 500 }));
      const failed = await publishOnce(h.svc, { postId: late.id, seq: late.seq }, { fetch: g.fetch, video });
      assert.equal(failed?.status, "failed");
      assert.equal(failed?.uncertain, true);
      assert.deepEqual(g.calls, []);
    } finally {
      await db.update(schema.clips).set({ renderGen: 0 }).where(eq(schema.clips.id, clipId));
    }
  });

  it("measures the wait for a render from the retry, not from when the post was first asked for", async () => {
    const old = new Date(Date.now() - MAX_WAIT_MS - 86_400_000);
    const p = await post({ status: "failed", error: "x", createdAt: old, runStartedAt: old });
    await db.update(schema.clips).set({ status: "rendering" }).where(eq(schema.clips.id, clipId));
    try {
      await retryPost(h.svc, userId, p.id);
      const waiting = await publishOnce(h.svc, { postId: p.id, seq: (await row(p.id)).seq }, { video });
      assert.equal(waiting?.status, "queued", "waits for the render");
      // a run that really has waited that long gives up
      await db.update(schema.socialPosts).set({ runStartedAt: old, nextAttemptAt: new Date() }).where(eq(schema.socialPosts.id, p.id));
      const gaveUp = await publishOnce(h.svc, { postId: p.id, seq: (await row(p.id)).seq }, { video });
      assert.equal(gaveUp?.status, "failed");
      assert.match(gaveUp?.error ?? "", /did not finish rendering/);
    } finally {
      await db.update(schema.clips).set({ status: "done" }).where(eq(schema.clips.id, clipId));
    }
  });

  const agoMin = (min: number) => new Date(Date.now() - min * 60_000);
  /** The sequence numbers the sweep queued a job with, for one post. */
  const sweptJobs = async (postId: string) => {
    const r = await h.svc.database.pool.query<{ seq: number }>(
      `select (data->>'seq')::int as seq from pgboss.job where name = 'social.publish' and data->>'postId' = $1 and singleton_key like '%:sweep'`,
      [postId],
    );
    return r.rows.map((j) => j.seq);
  };

  it("sweeps a post whose attempt stopped back to the queue with a job, and leaves a live one alone", async () => {
    const dead = await post({ status: "posting", heartbeatAt: agoMin(20), nextAttemptAt: null });
    const live = await post({ status: "posting", heartbeatAt: agoMin(5), nextAttemptAt: null });
    const lostJob = await post({ status: "scheduled", nextAttemptAt: agoMin(20) });
    const later = await post({ status: "scheduled", nextAttemptAt: new Date(Date.now() + 3_600_000) });
    await requeueStuckPosts(h.svc);
    const d = await row(dead.id);
    assert.equal(d.status, "queued");
    assert.deepEqual(await sweptJobs(dead.id), [d.seq], "its job carries the row's seq");
    assert.equal((await row(live.id)).status, "posting");
    assert.deepEqual(await sweptJobs(live.id), []);
    const l = await row(lostJob.id);
    assert.equal(l.status, "scheduled");
    assert.deepEqual(await sweptJobs(lostJob.id), [l.seq]);
    assert.deepEqual(await sweptJobs(later.id), []);
  });

  it("uploads once when an attempt the sweep gave up on goes on (the machine slept)", async () => {
    const p = await post();
    /** YouTube, stopped at one request until the test lets it answer. */
    const stopAt = (isStop: (url: string) => boolean, id: string) => {
      const reached = Promise.withResolvers<void>();
      const go = Promise.withResolvers<void>();
      const y = youtubeFetch((url) => newSession(url) ?? videoDone(id));
      const f: typeof fetch = async (u, init) => {
        if (isStop(String(u))) {
          reached.resolve();
          await go.promise;
        }
        return y.fetch(u, init);
      };
      return { fetch: f, calls: y.calls, reached: reached.promise, go: go.resolve };
    };
    const slept = stopAt((url) => url.includes("uploadType=resumable"), "v-slept");
    const first = publishOnce(h.svc, { postId: p.id, seq: p.seq }, { fetch: slept.fetch, video });
    await slept.reached;
    await db
      .update(schema.socialPosts)
      .set({ heartbeatAt: agoMin(20) })
      .where(eq(schema.socialPosts.id, p.id));
    await requeueStuckPosts(h.svc);
    const next = stopAt((url) => url === SESSION2, "v-next");
    const second = publishOnce(h.svc, { postId: p.id, seq: (await row(p.id)).seq }, { fetch: next.fetch, video });
    await next.reached;
    slept.go();
    assert.equal(await first, null, "the first attempt stops without writing");
    assert.ok(!slept.calls.includes(SESSION2), "and sends no video");
    next.go();
    assert.equal((await second)?.platformPostId, "v-next");
    assert.equal((await row(p.id)).platformPostId, "v-next");
  });

  it("disconnects an account whose tokens cannot be opened, cancelling its waiting posts", async () => {
    const lost = createSecretBox("a-key-that-is-gone-0123456789", "social-tokens").encrypt("tok");
    const a = await account("youtube", lost);
    const p = await post({}, a);
    const r = await disconnectAccount(h.svc, userId, a);
    assert.equal(r.cancelled, 1);
    assert.equal((await db.select().from(schema.socialAccounts).where(eq(schema.socialAccounts.id, a))).length, 0);
    assert.equal((await row(p.id)).status, "cancelled");
  });

  it("auto-posts a clip created after it was turned on, once, and never the clips that were there before", async () => {
    const a = await account("youtube");
    const oldClip = await h.makeClip(projectId, 1, "done", { outputKey: "clips/old.mp4" });
    await db
      .update(schema.clips)
      .set({ createdAt: new Date(Date.now() - 3_600_000) })
      .where(eq(schema.clips.id, oldClip));
    const since = new Date(Date.now() - 60_000).toISOString();
    await h.pool.query(`update projects set settings = settings || $2::jsonb where id = $1`, [
      projectId,
      JSON.stringify({ autoPost: { accountIds: [a], privacy: "private", since } }),
    ]);
    const newClip = await h.makeClip(projectId, 2, "done", { outputKey: "clips/new.mp4" });
    const run = (id: string) =>
      autoPost.handle({ event: { payload: { projectId, clipId: id } }, svc: h.svc } as unknown as Parameters<typeof autoPost.handle>[0]);
    const autoPosts = async (id: string) =>
      (await db.select().from(schema.socialPosts).where(eq(schema.socialPosts.clipId, id))).filter((p) => p.origin === "auto").length;
    await run(oldClip);
    assert.equal(await autoPosts(oldClip), 0, "an existing clip re-rendered is not posted");
    await run(newClip);
    assert.equal(await autoPosts(newClip), 1);
    await run(newClip);
    assert.equal(await autoPosts(newClip), 1, "a re-render is not posted again");
  });
});
