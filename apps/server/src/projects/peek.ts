import { msg } from "@lingui/core/runtime-macro";
import { LRUCache } from "lru-cache";
import { z } from "zod";
import { CommandError, type MediaTools } from "../media.js";
import type { HeatBin } from "@reelsaw/shared";
import { t } from "../i18n.js";

const oembedSchema = z.object({ title: z.string().optional(), thumbnail_url: z.string().optional(), author_name: z.string().optional() });

/** Best-effort title + thumbnail for a URL before ingest runs (YouTube/Vimeo oEmbed, 4 s budget). */
export async function peekUrlMeta(url: string): Promise<{ title?: string | undefined; thumbnail?: string | undefined; uploader?: string | undefined }> {
  let host = "";
  try {
    host = new URL(url).hostname.replace(/^www\./, "");
  } catch {
    return {};
  }
  const oembed = /(^|\.)(youtube\.com|youtu\.be)$/.test(host)
    ? `https://www.youtube.com/oembed?format=json&url=${encodeURIComponent(url)}`
    : /(^|\.)vimeo\.com$/.test(host)
      ? `https://vimeo.com/api/oembed.json?url=${encodeURIComponent(url)}`
      : null;
  if (!oembed) return { title: host };
  try {
    const res = await fetch(oembed, { signal: AbortSignal.timeout(4000) });
    if (!res.ok) return { title: host };
    const j = oembedSchema.safeParse(await res.json());
    if (!j.success) return { title: host };
    return { title: j.data.title, thumbnail: j.data.thumbnail_url, uploader: j.data.author_name };
  } catch {
    return { title: host };
  }
}

/**
 * What every surface says when a link is a stream with no finished video yet: live, scheduled, or just ended and still
 * being processed by the site (YouTube's `post_live`, which reports no length and downloads for hours).
 */
export const LIVE_SOURCE_MESSAGE =
  "This link is a live stream, one that has not started yet, or one that just ended and is still being processed, so there is no finished video to download. Add it again once its recording is up (a stream that just ended can take a few hours), or upload the file instead (New project → Upload).";

/**
 * Every `live_status` yt-dlp sets (its README, "OUTPUT TEMPLATE"), and whether a finished video is behind it. The lookup
 * and the download filter are both derived from this, so they cannot disagree. A link whose extractor leaves the field
 * unset (a direct .mp4 through the generic extractor) is a finished file, and so is a value yt-dlp adds later: refusing
 * one would refuse ordinary videos, and the download limits still cap whatever it turns out to be.
 *
 * `post_live` is a stream that ended but whose recording the site is still processing: no length to check limits
 * against, and a fragment-by-fragment download of the whole stream (a day-long one ran for hours before it was stopped).
 */
export const LIVE_STATUSES = {
  not_live: "finished",
  was_live: "finished",
  is_live: "unfinished",
  is_upcoming: "unfinished",
  post_live: "unfinished",
} as const satisfies Record<string, "finished" | "unfinished">;

const UNFINISHED = new Set(Object.entries(LIVE_STATUSES).flatMap(([status, kind]) => (kind === "unfinished" ? [status] : [])));

/** Whether an info dict's live fields say there is no finished video to download yet. */
export function isUnfinishedStream(info: { is_live?: boolean | null | undefined; live_status?: string | null | undefined }): boolean {
  return info.is_live === true || UNFINISHED.has(info.live_status ?? "");
}

/**
 * A link that cannot become a project as it is (a live stream; an age-restricted, private or removed video), found by
 * the length lookup: checking the link says so, and creating a project from it is refused, instead of a failed download.
 */
export class UnusableSourceError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "UnusableSourceError";
  }
}

/** The link is a live, scheduled or still-processing stream: refused before anything is downloaded, on every attempt alike. */
export class LiveSourceError extends UnusableSourceError {
  constructor() {
    // LIVE_SOURCE_MESSAGE in the requester's language (the constant stays English for stored failure reasons)
    super(
      t(
        msg({
          id: "source.live",
          message:
            "This link is a live stream, one that has not started yet, or one that just ended and is still being processed, so there is no finished video to download. Add it again once its recording is up (a stream that just ended can take a few hours), or upload the file instead (New project → Upload).",
        }),
      ),
    );
    this.name = "LiveSourceError";
  }
}

/**
 * yt-dlp `--match-filter` that skips the same links as `isUnfinishedStream`, for when the lookup could not tell, instead
 * of recording a stream until it ends. A skipped link exits 0 with no info line and no file, so the download step reads
 * that as this refusal.
 *
 * yt-dlp fails a comparison against a field the extractor left unset unless the operator ends in `?`, and many leave
 * `live_status` unset (a direct .mp4 link through the generic extractor), so every comparison here carries the `?`;
 * otherwise ordinary files are refused as live streams. test/live-filter.test.ts runs the real yt-dlp over every status.
 */
export const NOT_LIVE_FILTER = ["!is_live", ...[...UNFINISHED].filter((s) => s !== "is_live").map((s) => `live_status!=?${s}`)].join(" & ");

/**
 * The length yt-dlp reports for a link without downloading it, in seconds; null when it does not say (some sites).
 * Throws `LiveSourceError` for a live, scheduled or still-processing stream (no length, and a download that would run
 * until the stream ends, or through every fragment of it), and the lookup's own error when it fails. Used when a link
 * is checked (check_source, the New project form), when
 * the project is created (a refusal with the upgrade offer instead of a failed project) and again before ingest downloads;
 * the binding check still runs on the probed file.
 *
 * Those three ask about the same link within seconds of each other, and each lookup is a yt-dlp run of a few seconds
 * (through the download proxies, when set), so an answer is reused for `LENGTH_REUSE_MS`, and a caller that asks while
 * the lookup is still running waits for that one. `signal` ends the caller's wait, not the lookup. A failed lookup is not
 * kept: the next caller tries again. A video that came back with nothing to download is a failed lookup too
 * (`refusedLookup`).
 */
export async function announcedDuration(media: Pick<MediaTools, "ytdlp">, url: string, signal?: AbortSignal): Promise<number | null> {
  const known = await announced(media, url, signal);
  if (known.live) throw new LiveSourceError();
  return known.sec;
}

/**
 * The remembered answer, else the running lookup's, else a new lookup's. The lookup outlives a caller that stops waiting:
 * a blocked proxy takes a few seconds to say so and the next one a few more, and stopping there made creating the project
 * and ingest each start again at the blocked one.
 */
async function announced(media: Pick<MediaTools, "ytdlp">, url: string, signal?: AbortSignal): Promise<Announced> {
  signal?.throwIfAborted();
  const known = lengths.get(url);
  if (known) return known;
  let lookup = running.get(url);
  if (!lookup) {
    lookup = lookUp(media, url, AbortSignal.timeout(LOOKUP_LIMIT_MS)).finally(() => running.delete(url));
    lookup.catch(() => undefined); // every caller may have stopped waiting by the time it fails
    running.set(url, lookup);
  }
  return signal ? await untilAborted(lookup, signal) : await lookup;
}

/** `work`'s result, or `signal`'s reason if it aborts first; `work` itself goes on. */
function untilAborted<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const stop = () => reject(signal.reason as Error);
    signal.addEventListener("abort", stop, { once: true });
    work.then(resolve, reject).finally(() => signal.removeEventListener("abort", stop));
  });
}

async function lookUp(media: Pick<MediaTools, "ytdlp">, url: string, signal: AbortSignal): Promise<Announced> {
  // warnings stay on: with --ignore-no-formats-error (which a scheduled stream needs, to say it is one) they carry the
  // reason a video could not be read
  const { stdout } = await media.ytdlp(["--no-playlist", "--no-download", "--ignore-no-formats-error", "--dump-single-json", "--", url], {
    signal,
    download: "none",
    check: (r) => {
      const refused = refusedLookup(readInfo(r.stdout), r.stderr);
      if (refused) throw refused;
    },
  });
  const info = readInfo(stdout);
  const heatmap = (info.heatmap ?? []).flatMap((b) =>
    typeof b.start_time === "number" && typeof b.end_time === "number" && typeof b.value === "number"
      ? [{ startSec: b.start_time, endSec: b.end_time, value: b.value }]
      : [],
  );
  const answer = { sec: info.duration ?? null, live: isUnfinishedStream(info), heatmap };
  lengths.set(url, answer);
  return answer;
}

function readInfo(stdout: string): z.infer<typeof announcedSchema> {
  const jsonLine = stdout
    .split("\n")
    .reverse()
    .find((l) => l.trim().startsWith("{"));
  const parsed = jsonLine ? announcedSchema.safeParse(JSON.parse(jsonLine)) : null;
  return parsed?.success ? parsed.data : {};
}

/**
 * The failure behind a lookup that exited 0 with nothing in it. `--ignore-no-formats-error` turns YouTube's bot check,
 * and a private or removed video, into a warning and an info dict with no formats and no length. Read as "the site does
 * not say", that skipped the other proxies and the minutes check, and was remembered. The warning becomes yt-dlp's
 * `ERROR:` line again, so the pool, the block check and the user's message read it as they read a failed download.
 * Null for an answer worth keeping: a length, a live status, or formats without a length (some sites never say).
 */
function refusedLookup(info: z.infer<typeof announcedSchema>, stderr: string): CommandError | null {
  if (info.duration || info.formats?.length !== 0 || isUnfinishedStream(info)) return null;
  const reason = stderr
    .split(/\r?\n/)
    .filter((l) => /^WARNING: \[/.test(l))
    .at(-1);
  return new CommandError("yt-dlp", 0, reason ? reason.replace(/^WARNING:/, "ERROR:") : "ERROR: No video formats found!");
}

/** The fields of a yt-dlp info dict the lookup reads; anything malformed counts as not said. */
const announcedSchema = z.object({
  duration: z.number().positive().nullish().catch(null),
  is_live: z.boolean().nullish().catch(null),
  live_status: z.string().nullish().catch(null),
  /** only how many: an empty list is a video nothing can be downloaded from */
  formats: z.array(z.unknown()).nullish().catch(null),
  /** YouTube's Most replayed: how often each stretch is watched (docs/specs/range-clipping.md) */
  heatmap: z
    .array(z.object({ start_time: z.number().optional(), end_time: z.number().optional(), value: z.number().optional() }))
    .nullish()
    .catch(null),
});

interface Announced {
  sec: number | null;
  live: boolean;
  /** the site's replay heatmap; empty when it has none */
  heatmap: HeatBin[];
}

/**
 * A link's replay heatmap (YouTube's Most replayed), from the same lookup as its length and remembered with it: empty
 * when the site has none (new or small videos, most other sites).
 */
export async function announcedHeatmap(media: Pick<MediaTools, "ytdlp">, url: string, signal?: AbortSignal): Promise<HeatBin[]> {
  const known = await announced(media, url, signal);
  if (known.live) throw new LiveSourceError();
  return known.heatmap;
}

/** How long a link's looked-up length is reused: long enough to span checking a link, creating it and ingest starting. */
const LENGTH_REUSE_MS = 10 * 60_000;
/** Each link's answer, boxed so a link that announces no length is kept too (`sec: null`); least recently used goes first. */
const lengths = new LRUCache<string, Announced>({ max: 500, ttl: LENGTH_REUSE_MS });
/** How long one lookup may run, whoever still waits for it: room for every proxy to answer, and an end for a hung one. */
const LOOKUP_LIMIT_MS = 60_000;
/** The lookups running now, by link. */
const running = new Map<string, Promise<Announced>>();

/** Drop every remembered length (tests). */
export function forgetAnnouncedDurations() {
  lengths.clear();
  running.clear();
}
