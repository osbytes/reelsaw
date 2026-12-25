/**
 * A sparse source (docs/specs/range-clipping.md, slice 3): a link with ranges downloads only its padded ranges
 * (`--download-sections`), and they are joined on the source clock with a black, silent filler for the time no range
 * asked for. The result is one ordinary file as long as the video, so every stage that reads the source by time
 * (transcription, scene and text scans, the editor's player, render) works unchanged, while only the ranges were
 * fetched, transcribed and counted.
 *
 * The join is a stream copy (concat demuxer, each part cut with `outpoint`), so a piece is never re-encoded unless its
 * codecs or frame rate differ from the first piece's. The filler is one short black block encoded to match it, frame
 * rate included, and listed as many times as a gap needs: a few KB a minute. A filler at one frame a second made the
 * joined file report 1 fps when it came first, and ffmpeg 5.1 (the image's) then renders a clip cut in several
 * segments with its picture about a second behind its sound.
 * A spike (plan 3.1) found yt-dlp's sections start on the requested second for YouTube, so each piece is placed at its
 * requested start.
 *
 * The joined file stores one set of H.264 parameters (the first part's, often the filler's Baseline ones), and
 * YouTube's open GOPs make some sync frames recovery points that carry none of their own. A seek that landed on one
 * decoded it with the filler's parameters: garbage until the next IDR, seconds later, so a render's picture began
 * late and fell out of step with its sound. So every part goes in with its own parameters on each keyframe
 * (`withInbandParams`), and any sync frame decodes on its own.
 *
 * ffmpeg fetches the sections, and a connection that drops half way can end its download with what had arrived and no
 * error: a playable file, minutes short. So a clean exit is not proof of a whole piece; its picture and its sound are
 * measured against the range (`missingSec`) before it is kept, reused or joined.
 */
import fs from "node:fs/promises";
import path from "node:path";
import type { ProbeInfo } from "../media.js";
import { ENCODE_PASS_CPU } from "../resources.js";
import { DownloadFailedError, type StageContext } from "./common.js";

/** The downloaded ranges of a project's sparse source, in source seconds; undefined when the whole video is there. */
export function sparseSpans(sourceMeta: Record<string, unknown> | null | undefined): Array<[number, number]> | undefined {
  return (sourceMeta?.["sparse"] as { spans?: Array<[number, number]> } | undefined)?.spans;
}

/** One downloaded stretch of the video: the file and the source seconds it holds. */
export interface SourcePiece {
  path: string;
  startSec: number;
  endSec: number;
}

/** A section may come this much shorter than its range: whole ones match it to a tenth of a second. */
const MAX_MISSING_SEC = 1;
/** At the very end of a video its tracks need not stop together, and the site's rounded length may lie past both. */
const VIDEO_END_SLACK_SEC = 5;

/**
 * How many seconds of a downloaded section can be played from its start with picture and sound: its shorter stream,
 * since the file's own length is its longer one. At the end of the video a stream may stop a little early; that is
 * the video's own, not the download's, so there the file's length stands.
 */
export function playableSec(probe: Pick<ProbeInfo, "durationSec" | "videoSec" | "audioSec">, atVideoEnd: boolean): number {
  const shortest = Math.min(probe.durationSec, probe.videoSec ?? probe.durationSec, probe.audioSec ?? probe.durationSec);
  return atVideoEnd && probe.durationSec - shortest <= VIDEO_END_SLACK_SEC ? probe.durationSec : shortest;
}

/** Whether a range reaches the end of a video `videoSec` long (the site's length is rounded to a second). */
export const reachesVideoEnd = (endSec: number, videoSec: number): boolean => endSec >= videoSec - 1;

/** Seconds of its range a downloaded section lacks, or 0 when it is whole (to MAX_MISSING_SEC). */
export function missingSec(
  probe: Pick<ProbeInfo, "durationSec" | "videoSec" | "audioSec">,
  span: { startSec: number; endSec: number },
  videoSec: number,
): number {
  const atEnd = reachesVideoEnd(span.endSec, videoSec);
  const missing = span.endSec - span.startSec - playableSec(probe, atEnd);
  return missing > (atEnd ? VIDEO_END_SLACK_SEC : MAX_MISSING_SEC) ? missing : 0;
}

/**
 * What a finished piece was downloaded for: the link, its span and the format asked for. A retry keeps a piece only
 * when all three match, so a changed range, plan (a source cap) or link fetches it again.
 */
export interface PieceKey {
  url: string;
  span: [number, number];
  format: string;
}

interface PieceMark {
  key: PieceKey;
  /** the piece's file name in the project folder */
  file: string;
  /** yt-dlp's `--print-json` line for the piece: the video's title and facts when every piece is kept */
  info: string | null;
}

const markPath = (dir: string, stem: string) => path.join(dir, `${stem}.done.json`);

const sameKey = (a: PieceKey, b: PieceKey) => a.url === b.url && a.format === b.format && a.span[0] === b.span[0] && a.span[1] === b.span[1];

/**
 * A piece an earlier attempt finished, when its mark matches `key` and its file is still there; null otherwise. A link
 * with many ranges is many downloads, and one refusal fails the attempt: without this every retry starts at part 1,
 * so a long list of ranges might never get through a site that turns away one request in a few. `whole` says whether
 * the file holds its range (`missingSec`): a piece marked before that was checked may have been cut off.
 */
export async function keptPiece(
  dir: string,
  stem: string,
  key: PieceKey,
  whole: (file: string) => Promise<boolean>,
): Promise<{ path: string; info: string | null } | null> {
  const mark = await fs
    .readFile(markPath(dir, stem), "utf8")
    .then((s) => JSON.parse(s) as PieceMark)
    .catch(() => null);
  if (!mark || !sameKey(mark.key, key) || path.basename(mark.file) !== mark.file) return null;
  const file = path.join(dir, mark.file);
  const size = await fs
    .stat(file)
    .then((s) => s.size)
    .catch(() => 0);
  // a file that cannot be read is no piece either: fetch it again
  return size > 0 && (await whole(file).catch(() => false)) ? { path: file, info: mark.info } : null;
}

/** Record that `file` holds the finished piece for `key`; written only after yt-dlp exited cleanly and the piece was found whole. */
export async function markPiece(dir: string, stem: string, key: PieceKey, file: string, info: string | null): Promise<void> {
  const mark: PieceMark = { key, file: path.basename(file), info };
  const tmp = `${markPath(dir, stem)}.tmp`;
  await fs.writeFile(tmp, JSON.stringify(mark));
  await fs.rename(tmp, markPath(dir, stem));
}

/** What a part must share with the first piece for a stream-copy join. */
type Shape = {
  [K in "width" | "height" | "videoCodec" | "audioCodec" | "sampleRate" | "channels" | "videoTimescale" | "frameRate"]-?: NonNullable<ProbeInfo[K]>;
};

/** The shape a piece is joined in, from its probe; null when the probe lacks something a join needs. */
export function joinShape(p: ProbeInfo): Shape | null {
  const { width, height, videoCodec, audioCodec, sampleRate, channels, videoTimescale, frameRate } = p;
  if (!width || !height || !videoCodec || !audioCodec || !sampleRate || !channels || !videoTimescale || !frameRate) return null;
  return { width, height, videoCodec, audioCodec, sampleRate, channels, videoTimescale, frameRate };
}

const sameShape = (a: Shape, b: Shape) =>
  a.width === b.width &&
  a.height === b.height &&
  a.videoCodec === b.videoCodec &&
  a.audioCodec === b.audioCodec &&
  a.sampleRate === b.sampleRate &&
  a.channels === b.channels &&
  a.videoTimescale === b.videoTimescale &&
  a.frameRate === b.frameRate;

/** Seconds in the filler block; a gap lists it as often as it needs, the last time cut short. */
const FILLER_BLOCK_SEC = 30;

/** The outpoints that cover a gap of `sec` with a block `block` seconds long: whole blocks, then the rest. */
export function fillerCuts(sec: number, block = FILLER_BLOCK_SEC): number[] {
  const out: number[] = [];
  let left = sec;
  while (left > block + 0.0005) {
    out.push(block);
    left -= block;
  }
  if (left > 0.0005) out.push(left);
  return out;
}

/**
 * The concat list that lays the parts on the source clock: each gap a filler cut to the gap's length, each piece cut
 * to its range's length (a section file may run a few frames long). Pure, so the layout is unit tested.
 */
export function concatPlan(
  pieces: ReadonlyArray<{ startSec: number; endSec: number }>,
  durationSec: number,
): Array<{ kind: "filler"; sec: number } | { kind: "piece"; index: number; sec: number }> {
  const out: Array<{ kind: "filler"; sec: number } | { kind: "piece"; index: number; sec: number }> = [];
  let at = 0;
  pieces.forEach((p, index) => {
    if (p.startSec > at + 0.01) out.push({ kind: "filler", sec: p.startSec - at });
    out.push({ kind: "piece", index, sec: p.endSec - p.startSec });
    at = p.endSec;
  });
  if (durationSec > at + 0.01) out.push({ kind: "filler", sec: durationSec - at });
  return out;
}

/** Why a cut-off section was refused, as the project shows it once the retries are spent. */
export const cutOffMessage = (part: string, missing: number): string =>
  `Could not download: ${part} stopped ${Math.round(missing)} seconds early. Try again, or upload the file instead.`;

/** Join the pieces (in source order, not overlapping) into one file `durationSec` long on the source clock. */
export async function buildSparseSource(ctx: StageContext, pieces: SourcePiece[], durationSec: number, dir: string): Promise<string> {
  const { svc } = ctx;
  const [first] = pieces;
  if (!first) throw new Error("No pieces to join");
  const probes: ProbeInfo[] = [];
  // the last gate before the ranges become the project's source: a gap joined here is black and silent for good
  for (const [i, p] of pieces.entries()) {
    const probe = await svc.media.ffprobe(p.path);
    const missing = missingSec(probe, p, durationSec);
    if (missing) throw new DownloadFailedError(cutOffMessage(`part ${i + 1} of ${pieces.length}`, missing));
    probes.push(probe);
  }
  const firstShape = probes[0] ? joinShape(probes[0]) : null;
  if (!firstShape) throw new Error("The first downloaded range has no usable video and audio");
  // the filler is H.264 and AAC, so every part is joined in those codecs (the format asked for prefers them anyway)
  const shape: Shape = { ...firstShape, videoCodec: "h264", audioCodec: "aac" };
  const encode = (argv: string[]) =>
    svc.resources.withCpu({ kind: "sparse-source", cpu: ENCODE_PASS_CPU, ids: { projectId: ctx.projectId } }, (threads) =>
      svc.media.ffmpeg(argv, { signal: ctx.signal, threads }),
    );
  // a piece in another shape (another codec or frame rate, or a site that served another encode for one range) is
  // re-encoded to it
  const parts: string[] = [];
  for (const [i, p] of pieces.entries()) {
    const s = probes[i] ? joinShape(probes[i]) : null;
    if (s && sameShape(s, shape)) {
      parts.push(p.path);
      continue;
    }
    const out = path.join(dir, `piece-${i}-joined.mp4`);
    await encode([
      "-y",
      "-i",
      p.path,
      "-vf",
      `scale=${shape.width}:${shape.height}:force_original_aspect_ratio=decrease,pad=${shape.width}:${shape.height}:(ow-iw)/2:(oh-ih)/2`,
      "-c:v",
      "libx264",
      "-preset",
      "veryfast",
      "-pix_fmt",
      "yuv420p",
      "-r",
      shape.frameRate,
      "-c:a",
      "aac",
      "-ar",
      String(shape.sampleRate),
      "-ac",
      String(shape.channels),
      "-video_track_timescale",
      String(shape.videoTimescale),
      out,
    ]);
    parts.push(out);
  }
  const keyed = (file: string, i: number | "filler") =>
    withInbandParams(ctx, file, path.join(dir, i === "filler" ? "filler-keyed.mp4" : `piece-${i}-keyed.mp4`));
  for (const [i, p] of parts.entries()) parts[i] = await keyed(p, i);
  const quote = (file: string) => `file '${file.replace(/'/g, "'\\''")}'`;
  let filler: string | null = null;
  const lines: string[] = [];
  for (const step of concatPlan(pieces, durationSec)) {
    if (step.kind === "piece") {
      lines.push(quote(parts[step.index] ?? ""), `outpoint ${step.sec.toFixed(3)}`);
      continue;
    }
    // black and silent in the first piece's shape and frame rate, encoded once and listed for every gap
    filler ??= await keyed(await encodeFiller(encode, shape, path.join(dir, "filler.mp4")), "filler");
    for (const sec of fillerCuts(step.sec)) lines.push(quote(filler), `outpoint ${sec.toFixed(3)}`);
  }
  const list = path.join(dir, "sparse.txt");
  await fs.writeFile(list, `${lines.join("\n")}\n`);
  const out = path.join(dir, "source.mp4");
  await svc.media.ffmpeg(["-y", "-f", "concat", "-safe", "0", "-i", list, "-c", "copy", "-movflags", "+faststart", out], {
    signal: ctx.signal,
    threads: "light",
  });
  return out;
}

/**
 * `file` copied with its SPS and PPS in front of every keyframe, recovery points included, so a decoder that starts at
 * any of its sync frames has the parameters that frame was encoded with, whatever parameters the joined file stores.
 */
async function withInbandParams(ctx: StageContext, file: string, out: string): Promise<string> {
  await ctx.svc.media.ffmpeg(["-y", "-i", file, "-map", "0:v:0", "-map", "0:a:0", "-c", "copy", "-bsf:v", "h264_mp4toannexb,dump_extra=freq=keyframe", out], {
    signal: ctx.signal,
    threads: "light",
  });
  return out;
}

/** One block of black, silent filler in `shape`: a keyframe first, so every listing of it joins cleanly. */
async function encodeFiller(encode: (argv: string[]) => Promise<unknown>, shape: Shape, file: string): Promise<string> {
  await encode([
    "-y",
    "-f",
    "lavfi",
    "-i",
    `color=c=black:s=${shape.width}x${shape.height}:r=${shape.frameRate}`,
    "-f",
    "lavfi",
    "-i",
    `anullsrc=r=${shape.sampleRate}:cl=${shape.channels === 1 ? "mono" : "stereo"}`,
    // a frame past the block, so its outpoint always cuts rather than runs short
    "-t",
    String(FILLER_BLOCK_SEC + 1),
    "-c:v",
    "libx264",
    "-preset",
    "ultrafast",
    "-tune",
    "stillimage",
    "-pix_fmt",
    "yuv420p",
    "-c:a",
    "aac",
    "-b:a",
    "32k",
    "-video_track_timescale",
    String(shape.videoTimescale),
    file,
  ]);
  return file;
}
