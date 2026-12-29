import { beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { setImmediate } from "node:timers/promises";
import { createLogger } from "../src/log.js";
import { createMediaTools } from "../src/media.js";
import { createYtdlpProxyPool, type ProxyCandidate } from "../src/ytdlp-proxy.js";
import { isAgeRestricted, isPermanentDownloadFailure } from "../src/ytdlp-errors.js";
import { LiveSourceError, NOT_LIVE_FILTER, announcedDuration, forgetAnnouncedDurations } from "../src/projects/peek.js";

describe("NOT_LIVE_FILTER", () => {
  // yt-dlp fails `key!=value` when the extractor left `key` unset; `key!=?value` passes it. A direct .mp4 link has no
  // live_status, so a comparison without the `?` refuses every such file as a live stream (#300)
  it("lets a field the extractor left unset pass every comparison", () => {
    for (const clause of NOT_LIVE_FILTER.split("&").map((c) => c.trim())) {
      if (/^!?\w+$/.test(clause)) continue; // a unary test (`!is_live`) already passes an unset field
      assert.match(clause, /^\w+\s*(?:!?[*^$~]?=|[<>]=?)\s*\?/, `"${clause}" needs a ? after its operator`);
    }
  });
});

/** A yt-dlp that answers the metadata lookup with `answer` (a duration, null for none, an info dict, or an error) and counts its runs. */
function fakeYtdlp(answer: () => number | null | Error | Record<string, unknown>) {
  const runs: string[] = [];
  return {
    runs,
    media: {
      ytdlp: async (args: string[]) => {
        runs.push(args[args.length - 1]!);
        const a = answer();
        if (a instanceof Error) throw a;
        const info = a === null ? { id: "x" } : typeof a === "number" ? { id: "x", duration: a } : { id: "x", ...a };
        const stdout = `[info] noise\n${JSON.stringify(info)}\n`;
        return { stdout, stderr: "", proxyId: "direct" };
      },
    },
  };
}

const LINK = "https://video.example/watch?v=1";

describe("announcedDuration", () => {
  beforeEach(() => forgetAnnouncedDurations());

  it("looks a link up once while checking it, creating it and ingesting it", async () => {
    const y = fakeYtdlp(() => 754);
    assert.equal(await announcedDuration(y.media as never, LINK), 754);
    assert.equal(await announcedDuration(y.media as never, LINK), 754);
    assert.equal(await announcedDuration(y.media as never, LINK), 754);
    assert.equal(y.runs.length, 1);
  });

  it("keeps a link that announces no length too", async () => {
    const y = fakeYtdlp(() => null);
    assert.equal(await announcedDuration(y.media as never, LINK), null);
    assert.equal(await announcedDuration(y.media as never, LINK), null);
    assert.equal(y.runs.length, 1);
  });

  it("looks each link up on its own", async () => {
    const y = fakeYtdlp(() => 60);
    await announcedDuration(y.media as never, LINK);
    await announcedDuration(y.media as never, `${LINK}0`);
    assert.deepEqual(y.runs, [LINK, `${LINK}0`]);
  });

  it("does not keep a failed lookup: the next caller tries again", async () => {
    let fail = true;
    const y = fakeYtdlp(() => (fail ? new Error("yt-dlp exited with 1") : 90));
    await assert.rejects(announcedDuration(y.media as never, LINK));
    fail = false;
    assert.equal(await announcedDuration(y.media as never, LINK), 90);
    assert.equal(y.runs.length, 2);
  });

  /** A yt-dlp whose runs end when the test says so, or when their own signal aborts. */
  function slowYtdlp() {
    const runs: Array<{ finish: (sec: number) => void; fail: (err: Error) => void; signal: AbortSignal }> = [];
    const media = {
      ytdlp: (_args: string[], opts: { signal: AbortSignal }) =>
        new Promise((resolve, reject) => {
          opts.signal.addEventListener("abort", () => reject(opts.signal.reason as Error), { once: true });
          const finish = (sec: number) => resolve({ stdout: JSON.stringify({ id: "x", duration: sec }), stderr: "", proxyId: "direct" });
          runs.push({ finish, fail: reject, signal: opts.signal });
        }),
    };
    const run = (n: number) => {
      const r = runs[n];
      assert.ok(r, `yt-dlp run ${n} started`);
      return r;
    };
    return { media: media as never, runs, run };
  }

  it("lets the lookup go on for the next caller when one stops waiting", async () => {
    const y = slowYtdlp();
    const wait = new AbortController();
    const check = announcedDuration(y.media, LINK, wait.signal);
    wait.abort(new Error("waited long enough"));
    await assert.rejects(check, /waited long enough/);
    assert.equal(y.run(0).signal.aborted, false);
    const create = announcedDuration(y.media, LINK);
    y.run(0).finish(754);
    assert.equal(await create, 754);
    assert.equal(y.runs.length, 1);
  });

  it("keeps the answer of a lookup nobody waited for", async () => {
    const y = slowYtdlp();
    const wait = new AbortController();
    const check = announcedDuration(y.media, LINK, wait.signal);
    wait.abort(new Error("waited long enough"));
    await assert.rejects(check);
    y.run(0).finish(754);
    await setImmediate();
    assert.equal(await announcedDuration(y.media, LINK), 754);
    assert.equal(y.runs.length, 1);
  });

  it("fails every caller waiting for a lookup that fails, then looks again", async () => {
    const y = slowYtdlp();
    const both = [announcedDuration(y.media, LINK), announcedDuration(y.media, LINK, new AbortController().signal)];
    y.run(0).fail(new Error("yt-dlp exited with 1"));
    for (const r of await Promise.allSettled(both)) assert.equal(r.status, "rejected");
    const again = announcedDuration(y.media, LINK);
    assert.equal(y.runs.length, 2);
    y.run(1).finish(90);
    assert.equal(await again, 90);
  });

  it("starts no lookup for a caller that has already stopped", async () => {
    const y = slowYtdlp();
    await assert.rejects(announcedDuration(y.media, LINK, AbortSignal.abort(new Error("cancelled"))), /cancelled/);
    assert.equal(y.runs.length, 0);
  });

  it("refuses a live stream, remembered like any other answer", async () => {
    const y = fakeYtdlp(() => ({ is_live: true, live_status: "is_live", duration: null }));
    await assert.rejects(announcedDuration(y.media as never, LINK), LiveSourceError);
    await assert.rejects(announcedDuration(y.media as never, LINK), LiveSourceError);
    assert.equal(y.runs.length, 1);
  });

  it("refuses a stream that has not started yet", async () => {
    const y = fakeYtdlp(() => ({ is_live: false, live_status: "is_upcoming" }));
    await assert.rejects(announcedDuration(y.media as never, LINK), LiveSourceError);
  });

  // a stream that just ended reports no length (so no minutes check) and downloads fragment by fragment for hours
  it("refuses a stream that ended but is still being processed", async () => {
    const y = fakeYtdlp(() => ({ is_live: false, was_live: true, live_status: "post_live", duration: null }));
    await assert.rejects(announcedDuration(y.media as never, LINK), LiveSourceError);
  });

  it("accepts the recording of a stream that has ended", async () => {
    const y = fakeYtdlp(() => ({ is_live: false, live_status: "was_live", was_live: true, duration: 5400 }));
    assert.equal(await announcedDuration(y.media as never, LINK), 5400);
  });
});

/**
 * What yt-dlp 2026.12.12 answers with `--ignore-no-formats-error` when YouTube hands over nothing: exit 0, an info dict
 * with no formats and no length, and the reason only as a warning.
 */
const nothing = (reason: string, info: Record<string, unknown> = {}) => ({
  stdout: `${JSON.stringify({ id: "x", title: "youtube video #x", formats: [], ...info })}\n`,
  stderr: [
    `WARNING: [youtube] ${reason}`,
    'WARNING: Extractor failed to obtain "title". Creating a generic title instead',
    "WARNING: No video formats found!",
    "WARNING: Requested format is not available",
  ].join("\n"),
});
const BOT = "Sign in to confirm you\u2019re not a bot. Use --cookies-from-browser or --cookies for the authentication.";
const found = (sec: number) => ({ stdout: `${JSON.stringify({ id: "x", duration: sec, formats: [{}] })}\n`, stderr: "" });

describe("a lookup that exits 0 with nothing in it", () => {
  beforeEach(() => forgetAnnouncedDurations());
  const exit = (id: string, priority: number): ProxyCandidate => ({ id, url: null, priority, concurrency: 0 });

  /** The real proxy pool over scripted yt-dlp runs, one answer per attempt. */
  function pooled(answers: Array<{ stdout: string; stderr: string }>) {
    const pool = createYtdlpProxyPool([exit("a", 2), exit("b", 1)]);
    const tried: string[] = [];
    const media = {
      ytdlp: async (_args: string[], opts: { check?: (r: { stdout: string; stderr: string }) => void }) => {
        const { value, id } = await pool.run(async (choice) => {
          tried.push(choice.id);
          const r = answers.shift() ?? nothing(BOT);
          opts.check?.(r);
          return r;
        });
        return { ...value, proxyId: id };
      },
    };
    return { media: media as never, tried };
  }

  it("asks the next exit after a bot check, and keeps that answer", async () => {
    const y = pooled([nothing(BOT), found(754)]);
    assert.equal(await announcedDuration(y.media, LINK), 754);
    assert.equal(await announcedDuration(y.media, LINK), 754);
    assert.deepEqual(y.tried, ["a", "b"]);
  });

  it("fails when every exit is checked, and is not remembered as a link with no length", async () => {
    const y = pooled([nothing(BOT), nothing(BOT), found(754)]);
    await assert.rejects(announcedDuration(y.media, LINK), /not a bot/);
    assert.equal(await announcedDuration(y.media, LINK), 754);
  });

  it("says a private video is private, without asking another exit", async () => {
    const y = pooled([nothing("Private video. Sign in if you've been granted access to this video")]);
    const err = await announcedDuration(y.media, LINK).catch((e: unknown) => e);
    assert.ok(err instanceof Error && isPermanentDownloadFailure(err.message));
    assert.deepEqual(y.tried, ["a"]);
  });

  it("says an age-restricted video is one", async () => {
    const y = pooled([nothing("Sign in to confirm your age. This video may be inappropriate for some users.")]);
    const err = await announcedDuration(y.media, LINK).catch((e: unknown) => e);
    assert.ok(err instanceof Error && isAgeRestricted(err.message));
  });

  it("still reads a scheduled stream as one, and a file with no length as unknown", async () => {
    const upcoming = pooled([nothing("This live event will begin in 3 hours.", { live_status: "is_upcoming" })]);
    await assert.rejects(announcedDuration(upcoming.media, LINK), LiveSourceError);
    const quiet = pooled([{ stdout: JSON.stringify({ id: "x", formats: [{}] }), stderr: "" }]);
    assert.equal(await announcedDuration(quiet.media, `${LINK}0`), null);
    assert.deepEqual(quiet.tried, ["a"]);
  });

  it("reaches the pool through the media tools", { skip: process.platform === "win32" ? "the stub is a shell script" : false }, async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "reelsaw-peek-"));
    try {
      const write = (name: string, r: { stdout: string; stderr: string }) => {
        fs.writeFileSync(path.join(dir, `${name}.out`), r.stdout);
        fs.writeFileSync(path.join(dir, `${name}.err`), r.stderr);
      };
      write("first", nothing(BOT));
      write("second", found(754));
      const bin = path.join(dir, "yt-dlp");
      fs.writeFileSync(bin, `#!/bin/sh\ncd "${dir}"\nif [ -e ran ]; then n=second; else n=first; fi\necho x >> ran\ncat $n.err >&2\ncat $n.out\n`, {
        mode: 0o755,
      });
      const media = createMediaTools(
        {
          FFMPEG_ENCODER: "libx264",
          FFMPEG_PATH: "ffmpeg",
          YTDLP_PATH: bin,
          YTDLP_PROXY: "a=http://127.0.0.1:1;priority=2,b=http://127.0.0.1:2;priority=1",
        } as never,
        createLogger({ LOG_LEVEL: "fatal", LOG_FORMAT: "json" }),
      );
      assert.equal(await announcedDuration(media, LINK), 754);
      assert.equal(fs.readFileSync(path.join(dir, "ran"), "utf8").trim().split("\n").length, 2);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
