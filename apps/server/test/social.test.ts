// Social posting's provider-independent logic and the YouTube upload flow, against a mocked fetch (no network, no
// database): text shaping, retry and limit arithmetic, error sorting, the once-only create step, token sealing with a
// rotated key, and YouTube's resumable upload resuming from where the platform says it stopped.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { loadConfig } from "../src/config.js";
import { createSecretBox } from "../src/ai/crypto.js";
import { cleanHashtags, composePost, xLength } from "../src/social/text.js";
import { stampAutoPost } from "@reelsaw/shared";
import { dailyLimitWaitSec, keepsCheckpoint, MAX_ATTEMPTS, nextDelaySec, privacyFor } from "../src/social/posts.js";
import { autoPostTakes } from "../src/social/auto-post.js";
import { totalFromContentRange } from "../src/social/video.js";
import { classify, createOnce, ProviderError, retryAfterOf } from "../src/social/providers/http.js";
import { rangeEnd, youtube } from "../src/social/providers/youtube.js";
import { tiktok, tiktokChunks } from "../src/social/providers/tiktok.js";
import { instagram } from "../src/social/providers/instagram.js";
import { threads } from "../src/social/providers/threads.js";
import type { Checkpoint, PublishInput } from "../src/social/providers/types.js";

const base = { DATABASE_URL: "postgres://x", BETTER_AUTH_SECRET: "x".repeat(32) };

describe("post text", () => {
  it("cleans hashtags: no #, no spaces, no case-insensitive repeats", () => {
    assert.deepEqual(cleanHashtags(["#Big Tips", "bigtips", "##ok", "", "snake_case", "!"]), ["BigTips", "ok", "snake_case"]);
  });

  it("weights X characters like twitter-text: Latin 1, CJK and emoji 2", () => {
    assert.equal(xLength("hello"), 5);
    assert.equal(xLength("日本"), 4);
    assert.equal(xLength("👍"), 2);
  });

  it("fits X's 280 by shortening the body and keeping the tags", () => {
    const p = composePost("x", { title: "T", description: "a ".repeat(400), hashtags: ["one", "two"] });
    assert.ok(xLength(p.text) <= 280, `length ${xLength(p.text)}`);
    assert.match(p.text, /…\n\n#one #two$/);
  });

  it("keeps one tag on Threads and strips angle brackets on YouTube", () => {
    assert.equal(composePost("threads", { title: "", description: "hi", hashtags: ["a", "b"] }).text, "hi\n\n#a");
    const yt = composePost("youtube", { title: "<b>Title</b>", description: "x > y", hashtags: [] });
    assert.equal(yt.title, "bTitle/b");
    assert.equal(yt.text, "x  y");
  });

  it("escapes LinkedIn's little text and writes its hashtag markup", () => {
    assert.equal(composePost("linkedin", { title: "", description: "a (b) #c", hashtags: ["d"] }).text, "a \\(b\\) \\#c\n\n{hashtag|\\#|d}");
  });
});

describe("retries and limits", () => {
  it("backs off on a schedule, then stops", () => {
    assert.equal(nextDelaySec(1), 60);
    assert.equal(nextDelaySec(MAX_ATTEMPTS - 1), 6 * 3600);
    assert.equal(nextDelaySec(MAX_ATTEMPTS), null);
  });

  it("waits for the oldest post of the last 24 h to leave the window once the daily limit is reached", () => {
    const now = new Date("2026-12-03T12:00:00Z");
    const hoursAgo = (h: number) => new Date(now.getTime() - h * 3_600_000);
    assert.equal(dailyLimitWaitSec([hoursAgo(1)], 2, now), null);
    assert.equal(dailyLimitWaitSec([hoursAgo(1), hoursAgo(20)], 2, now), 4 * 3600);
    // a post older than a day no longer counts
    assert.equal(dailyLimitWaitSec([hoursAgo(1), hoursAgo(25)], 2, now), null);
    assert.equal(dailyLimitWaitSec([hoursAgo(1)], null, now), null);
  });

  it("refuses a privacy the platform lacks and never widens it", () => {
    assert.equal(privacyFor("youtube", "unlisted"), "unlisted");
    assert.equal(privacyFor("x", "private"), null);
    assert.equal(privacyFor("instagram", "private"), null);
    assert.equal(privacyFor("threads", "public"), "public");
  });

  it("keeps a retry's checkpoint only where the platform may already hold the post", () => {
    // a container or session before its publishing step: dropped, so a dead one does not fail every retry
    assert.equal(keepsCheckpoint("instagram", { container: "c1", uploaded: true }, false), false);
    assert.equal(keepsCheckpoint("youtube", { sessionUri: "s" }, false), false);
    assert.equal(keepsCheckpoint("tiktok", { publishId: "p", nextChunk: 1 }, false), false);
    // past the step that makes the post: kept, so the retry asks the platform instead of posting again
    assert.equal(keepsCheckpoint("instagram", { container: "c1", publishing: true }, false), true);
    assert.equal(keepsCheckpoint("youtube", { sessionUri: "s", finalSent: true }, false), true);
    assert.equal(keepsCheckpoint("tiktok", { publishId: "p", finalSent: true }, false), true);
    assert.equal(keepsCheckpoint("x", { mediaId: "m", creating: true }, false), true);
    assert.equal(keepsCheckpoint("facebook", { videoId: "v", finishSent: true }, false), true);
    // uncertain: the owner says it is not there
    assert.equal(keepsCheckpoint("youtube", { sessionUri: "s", finalSent: true }, true), false);
    assert.equal(keepsCheckpoint("youtube", null, false), false);
  });
});

describe("auto-post", () => {
  const since = "2026-12-03T12:00:00.000Z";
  const auto = { accountIds: ["a1"], privacy: "private" as const, since };
  it("takes clips created after it was turned on, once", () => {
    assert.equal(autoPostTakes(auto, { createdAt: new Date("2026-12-03T12:00:01Z") }, false), true);
    // an existing clip re-rendered by a new style for every clip
    assert.equal(autoPostTakes(auto, { createdAt: new Date("2026-12-01T00:00:00Z") }, false), false);
    // a re-render of a clip it already posted
    assert.equal(autoPostTakes(auto, { createdAt: new Date("2026-12-03T12:00:01Z") }, true), false);
    // no stamp: it cannot tell new clips from old ones
    assert.equal(autoPostTakes({ accountIds: ["a1"], privacy: "private" }, { createdAt: new Date() }, false), false);
  });

  it("stamps the time it was turned on and keeps it while it stays on", () => {
    const now = new Date("2026-12-04T00:00:00Z");
    assert.equal(stampAutoPost(null, { accountIds: ["a1"], privacy: "public", since: "1999-01-01T00:00:00Z" }, now)?.since, now.toISOString());
    assert.equal(stampAutoPost(auto, { accountIds: ["a2"], privacy: "public" }, now)?.since, since);
    assert.equal(stampAutoPost(auto, null, now), null);
  });
});

describe("provider errors", () => {
  const now = new Date("2026-12-03T12:00:00Z");
  const res = (status: number, headers: Record<string, string> = {}) => new Response(null, { status, headers });

  it("reads Retry-After as seconds or a date, and X's reset time", () => {
    assert.equal(retryAfterOf(res(429, { "retry-after": "30" }), now), 30);
    assert.equal(retryAfterOf(res(429, { "retry-after": "Thu, 03 Dec 2026 12:02:00 GMT" }), now), 120);
    assert.equal(retryAfterOf(res(429, { "x-rate-limit-reset": String(now.getTime() / 1000 + 90) }), now), 90);
    assert.equal(retryAfterOf(res(429), now), null);
  });

  it("sorts statuses into what the job does next", () => {
    assert.equal(classify(res(401), "", "t", now).kind, "auth");
    assert.equal(classify(res(429), "", "t", now).retryAfterSec, 900);
    assert.equal(classify(res(503), "", "t", now).kind, "transient");
    const r = classify(res(400), JSON.stringify({ error: { message: "too long" } }), "Upload", now);
    assert.equal(r.kind, "rejected");
    assert.match(r.message, /too long/);
  });

  it("never sends the create step twice: a lost answer makes the next attempt uncertain", async () => {
    const saved: Checkpoint[] = [];
    const input = { checkpoint: null as Checkpoint | null, save: async (c: Checkpoint) => void saved.push(c) };
    await assert.rejects(
      createOnce(input, "Post", async () => {
        throw new ProviderError("transient", "timed out");
      }),
      /timed out/,
    );
    let called = false;
    await assert.rejects(
      createOnce(input, "Post", async () => {
        called = true;
      }),
      (e: unknown) => e instanceof ProviderError && e.kind === "uncertain",
    );
    assert.equal(called, false);
  });

  it("lets a refused create be tried again", async () => {
    const input = { checkpoint: null as Checkpoint | null, save: async () => {} };
    await assert.rejects(
      createOnce(input, "Post", async () => {
        throw new ProviderError("rejected", "duplicate text");
      }),
    );
    assert.equal(await createOnce(input, "Post", async () => "id-1"), "id-1");
  });
});

describe("token sealing", () => {
  it("opens values sealed with a previous secret and says they need sealing again", () => {
    const old = createSecretBox("old-secret-0123456789", "social-tokens");
    const sealed = old.encrypt("token");
    const box = createSecretBox("new-secret-0123456789", "social-tokens", ["old-secret-0123456789"]);
    assert.deepEqual(box.open(sealed), { plain: "token", current: false });
    assert.deepEqual(box.open(box.encrypt("token")), { plain: "token", current: true });
    assert.throws(() => createSecretBox("new-secret-0123456789", "social-tokens").decrypt(sealed));
  });
});

describe("config", () => {
  it("wants both halves of a platform's credentials", () => {
    assert.throws(() => loadConfig({ ...base, YOUTUBE_CLIENT_ID: "id" }), /YOUTUBE_CLIENT_SECRET/);
    assert.doesNotThrow(() => loadConfig({ ...base, YOUTUBE_CLIENT_ID: "id", YOUTUBE_CLIENT_SECRET: "s" }));
  });
});

describe("sizes", () => {
  it("parses Content-Range totals and YouTube's Range", () => {
    assert.equal(totalFromContentRange("bytes 0-0/12345"), 12345);
    assert.equal(totalFromContentRange(undefined), null);
    assert.equal(rangeEnd("bytes=0-1048575"), 1048576);
    assert.equal(rangeEnd(null), 0);
  });

  it("chunks TikTok uploads: one up to 64 MB, else 10 MB chunks with the remainder in the last", () => {
    assert.deepEqual(tiktokChunks(1000), { chunkSize: 1000, count: 1 });
    const mb = 1024 * 1024;
    assert.deepEqual(tiktokChunks(105 * mb), { chunkSize: 10 * mb, count: 10 });
  });
});

/** A provider's publish input against a mocked fetch: every request is recorded, `handler` answers it. */
const bytes = new Uint8Array(20).map((_, i) => i);
function setup(handler: (url: string, init: RequestInit) => Response, checkpoint: Checkpoint | null = null) {
  const calls: { url: string; method: string; headers: Record<string, string> }[] = [];
  const saved: Checkpoint[] = [];
  const fetchMock: typeof fetch = async (u, init = {}) => {
    const url = String(u);
    const headers = Object.fromEntries(Object.entries(init.headers ?? {}).map(([k, v]) => [k.toLowerCase(), String(v)]));
    calls.push({ url, method: init.method ?? "GET", headers });
    return handler(url, init);
  };
  const input: PublishInput = {
    env: {
      config: loadConfig(base),
      fetch: fetchMock,
      redirectUri: "http://x/cb",
      now: () => new Date(),
    },
    accessToken: "test-token",
    account: { externalId: "UC1", handle: null, meta: {} },
    video: {
      size: bytes.length,
      durationSec: 30,
      contentType: "video/mp4",
      read: async (s, e) => bytes.slice(s, e),
      publicUrl: async () => "http://x/v.mp4",
    },
    text: { title: "A title", text: "Text" },
    privacy: "private",
    checkpoint,
    save: async (c) => void saved.push(structuredClone(c)),
    signal: new AbortController().signal,
  };
  return { input, calls, saved };
}

describe("YouTube resumable upload (mocked)", () => {
  const SESSION = "https://www.googleapis.com/upload/youtube/v3/videos?upload_id=abc";

  const done = () => new Response(JSON.stringify({ id: "vid1", status: { uploadStatus: "uploaded" } }), { status: 200 });

  it("starts a session, saves it, sends the file and returns the Shorts link", async () => {
    const { input, calls, saved } = setup((url, init) => {
      if (url.includes("uploadType=resumable")) return new Response(null, { status: 200, headers: { location: SESSION } });
      if (url === SESSION && init.method === "PUT") return done();
      return new Response("unexpected", { status: 500 });
    });
    const out = await youtube.publish(input);
    assert.deepEqual(out, { status: "published", postId: "vid1", url: "https://www.youtube.com/shorts/vid1" });
    assert.equal(saved[0]?.["sessionUri"], SESSION);
    assert.equal(saved.at(-1)?.["finalSent"], true);
    assert.equal(calls[1]?.headers["content-range"], "bytes 0-19/20");
  });

  it("resumes from the byte the session reports instead of starting over", async () => {
    const { input, calls } = setup(
      (_url, init) => {
        const range = new Headers(init.headers).get("content-range");
        if (range === "bytes */20") return new Response(null, { status: 308, headers: { range: "bytes=0-9" } });
        if (range === "bytes 10-19/20") return done();
        return new Response("unexpected", { status: 500 });
      },
      { sessionUri: SESSION },
    );
    const out = await youtube.publish(input);
    assert.equal(out.status, "published");
    assert.equal(calls.length, 2);
    assert.ok(!calls.some((c) => c.url.includes("uploadType=resumable")), "no second session");
  });

  it("returns the finished video when an earlier attempt's last chunk landed but its answer was lost", async () => {
    const { input, calls } = setup(() => done(), { sessionUri: SESSION, finalSent: true });
    assert.equal((await youtube.publish(input)).status, "published");
    assert.equal(calls.length, 1);
  });

  it("stops as uncertain when the session is gone after the whole file was sent", async () => {
    const { input } = setup(() => new Response(null, { status: 404 }), { sessionUri: SESSION, finalSent: true });
    await assert.rejects(youtube.publish(input), (e: unknown) => e instanceof ProviderError && e.kind === "uncertain");
  });

  it("treats a used-up quota as a rate limit to wait out", async () => {
    const { input } = setup(() => new Response(JSON.stringify({ error: { errors: [{ reason: "quotaExceeded" }] } }), { status: 403 }));
    await assert.rejects(youtube.publish(input), (e: unknown) => e instanceof ProviderError && e.kind === "rate_limited" && e.retryAfterSec === 3600);
  });
});

describe("TikTok upload (mocked)", () => {
  const UPLOAD = "https://open-upload.tiktokapis.com/upload/?id=u1";
  const UPLOAD2 = "https://open-upload.tiktokapis.com/upload/?id=u2";
  const ok = (data: unknown) => new Response(JSON.stringify({ data, error: { code: "ok" } }), { status: 200 });
  const sentLast = { publishId: "p1", uploadUrl: UPLOAD, chunkSize: 20, count: 1, nextChunk: 0, finalSent: true };

  it("asks the saved publish id first when the last chunk may have arrived, and sends nothing when it did", async () => {
    const { input, calls } = setup((url) =>
      url.includes("/status/fetch/") ? ok({ status: "PUBLISH_COMPLETE", publicaly_available_post_id: [42] }) : new Response("unexpected", { status: 500 }),
    );
    input.checkpoint = sentLast;
    input.account = { externalId: "o1", handle: "me", meta: {} };
    assert.deepEqual(await tiktok.publish(input), { status: "published", postId: "42", url: "https://www.tiktok.com/@me/video/42" });
    assert.equal(calls.length, 1);
  });

  it("stops as uncertain when TikTok refuses the resent last chunk, never starting a second publish", async () => {
    const { input, calls } = setup((url) => {
      if (url.includes("/status/fetch/")) return ok({ status: "PROCESSING_UPLOAD" });
      if (url === UPLOAD) return new Response(null, { status: 403 });
      return new Response("unexpected", { status: 500 });
    }, sentLast);
    await assert.rejects(tiktok.publish(input), (e: unknown) => e instanceof ProviderError && e.kind === "uncertain");
    assert.ok(!calls.some((c) => c.url.includes("/video/init/")), "no new publish");
  });

  it("starts a new publish when the upload URL expired before the last chunk was ever sent", async () => {
    const { input, calls, saved } = setup(
      (url) => {
        if (url === UPLOAD) return new Response(null, { status: 404 });
        if (url.includes("/creator_info/")) return ok({ privacy_level_options: ["SELF_ONLY"] });
        if (url.includes("/video/init/")) return ok({ publish_id: "p2", upload_url: UPLOAD2 });
        if (url === UPLOAD2) return new Response(null, { status: 201 });
        if (url.includes("/status/fetch/")) return ok({ status: "PUBLISH_COMPLETE" });
        return new Response("unexpected", { status: 500 });
      },
      { publishId: "p1", uploadUrl: UPLOAD, chunkSize: 20, count: 1, nextChunk: 0 },
    );
    const out = await tiktok.publish(input);
    assert.deepEqual(out, { status: "published", postId: "p2", url: null });
    assert.equal(calls.filter((c) => c.url.includes("/video/init/")).length, 1);
    // the last chunk is marked as sent before it goes out
    const put = calls.findIndex((c) => c.url === UPLOAD2);
    assert.ok(put > 0);
    assert.ok(saved.some((c) => c["publishId"] === "p2" && c["finalSent"] === true));
  });
});

describe("Meta containers (mocked)", () => {
  it("marks Instagram's publish as begun before media_publish, and links the Reel through the shared helper", async () => {
    const order: string[] = [];
    const { input, saved } = setup(
      (url, init) => {
        if (url.includes("/c1?fields=status_code")) return new Response(JSON.stringify({ status_code: "FINISHED" }), { status: 200 });
        if (url.endsWith("/media_publish") && init.method !== "GET") {
          order.push(`publish:${saved.some((c) => c["publishing"] === true)}`);
          return new Response(JSON.stringify({ id: "m1" }), { status: 200 });
        }
        if (url.includes("/m1?fields=permalink")) return new Response(JSON.stringify({ permalink: "https://www.instagram.com/reel/x/" }), { status: 200 });
        return new Response("unexpected", { status: 500 });
      },
      { container: "c1", uri: "https://rupload.facebook.com/ig-api-upload/c1", uploaded: true },
    );
    assert.deepEqual(await instagram.publish(input), { status: "published", postId: "m1", url: "https://www.instagram.com/reel/x/" });
    assert.deepEqual(order, ["publish:true"]);
    assert.equal(instagram.mayHavePosted({ container: "c1", publishing: true }), true);
    assert.equal(instagram.mayHavePosted({ container: "c1", uploaded: true }), false);
  });

  it("does the same for Threads", async () => {
    const { input, saved } = setup(
      (url) => {
        if (url.includes("/c2?fields=status")) return new Response(JSON.stringify({ status: "FINISHED" }), { status: 200 });
        if (url.endsWith("/threads_publish")) return new Response(JSON.stringify({ id: "t1" }), { status: 200 });
        if (url.includes("/t1?fields=permalink")) return new Response(JSON.stringify({ permalink: "https://www.threads.net/@me/post/x" }), { status: 200 });
        return new Response("unexpected", { status: 500 });
      },
      { container: "c2" },
    );
    assert.deepEqual(await threads.publish(input), { status: "published", postId: "t1", url: "https://www.threads.net/@me/post/x" });
    assert.ok(saved.some((c) => c["publishing"] === true));
    assert.equal(threads.mayHavePosted({ container: "c2" }), false);
  });
});
