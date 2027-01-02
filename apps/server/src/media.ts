import { spawn, execFile } from "node:child_process";
import fs from "node:fs/promises";
import path from "node:path";
import { llmContext } from "./ai/trace.js";
import { memorySnapshot, oomKillCount } from "./memory-snapshot.js";
import { promisify } from "node:util";
import type { Config } from "./config.js";
import { withSpan } from "./otel.js";
import type { Logger } from "./log.js";
import { parseSceneScores, pickSceneCuts } from "./pipeline/scenes.js";
import { createYtdlpProxyPool, ffmpegCanUse, parseYtdlpProxies, withFfmpegProxy, type ProxySnapshot } from "./ytdlp-proxy.js";

const execFileAsync = promisify(execFile);

export interface RunResult {
  stdout: string;
  stderr: string;
}
export interface RunOptions {
  signal?: AbortSignal | undefined;
  /** each complete stderr line (split on \n or \r, so carriage-return progress bars arrive as lines) */
  onStderr?: ((line: string) => void) | undefined;
  /**
   * each complete stdout line; yt-dlp writes its `[download]` progress here, not to stderr. A caller that reads lines
   * gets `stdout: ""` back and keeps what it needs itself: progress output has no size bound, and buffering it all
   * once grew past V8's string limit and crashed the process (`RangeError: Invalid string length`).
   */
  onStdout?: (line: string) => void;
  /** most stdout kept when there is no `onStdout`; past it the child is killed and the run rejects (default 64 MB) */
  maxStdoutBytes?: number;
  cwd?: string;
}

/** Ceiling on a buffered stdout (ffprobe JSON, yt-dlp `--dump-single-json` are a few MB at most). */
export const MAX_STDOUT_BYTES = 64 * 1024 * 1024;

export class OutputTooLargeError extends Error {
  constructor(cmd: string, limit: number) {
    super(`${cmd} wrote more than ${Math.round(limit / 1024 / 1024)} MB to stdout; stopped it`);
  }
}
/** A yt-dlp download whose file grew past its limit on disk; the same link is as big on every attempt. */
export class DownloadTooLargeError extends Error {
  constructor(readonly limitBytes: number) {
    super(`yt-dlp wrote a file larger than ${Math.round(limitBytes / 1024 / 1024)} MB; stopped it`);
  }
}

/** A yt-dlp download whose folder stopped growing: a hung connection would otherwise hold its job until the job expires. */
export class DownloadStalledError extends Error {
  constructor(readonly stallMs: number) {
    super(`yt-dlp wrote nothing for ${Math.round(stallMs / 1000)} s; stopped it`);
  }
}

/** A yt-dlp download that kept writing but was not done in its time: an exit that trickles bytes never stalls, it just takes an hour. */
export class DownloadSlowError extends Error {
  constructor(readonly maxRunMs: number) {
    super(`yt-dlp was not done after ${Math.round(maxRunMs / 1000)} s; stopped it`);
  }
}

export type YtdlpOptions = RunOptions & {
  /**
   * `stallMs`: stop the download (DownloadStalledError) once the folder's bytes have not changed for that long.
   * `maxRunMs`: stop it (DownloadSlowError) once one run has taken that long. The clock starts again at each exit, and
   * waiting for a proxy's free slot does not count.
   */
  download: { dir: string; maxFileBytes: number; stallMs?: number; maxRunMs?: number } | "none";
  /** Judges a run that exited 0: a throw counts as that exit's failure, read like yt-dlp's own, so the pool tries the next. */
  check?: (result: RunResult) => void;
};

/** How often a download's files are measured: a fast link writes ~100 MB a second, so the overshoot stays small. */
const DOWNLOAD_POLL_MS = 1000;

/** The largest file in `dir` and all its files together (yt-dlp's `.part` and fragment files included); 0 when empty or missing. */
export async function folderBytes(dir: string): Promise<{ largest: number; total: number }> {
  const names = await fs.readdir(dir).catch(() => [] as string[]);
  let largest = 0;
  let total = 0;
  for (const name of names) {
    const st = await fs.stat(path.join(dir, name)).catch(() => null);
    if (!st?.isFile()) continue;
    total += st.size;
    if (st.size > largest) largest = st.size;
  }
  return { largest, total };
}

/** The largest file in `dir`; 0 when the folder is empty or missing. */
export async function largestFileBytes(dir: string): Promise<number> {
  return (await folderBytes(dir)).largest;
}

export interface ProbeInfo {
  durationSec: number;
  width?: number | undefined;
  height?: number | undefined;
  hasAudio: boolean;
  fps?: number | undefined;
  /** frames in the first video stream when the container says (an animated GIF or WebP has more than one) */
  frames?: number | undefined;
  /**
   * the only picture is a still: cover art (an audio file's artwork, `attached_pic`) or a video track of one frame.
   * Rendered as is, a clip's seek lands past that frame and ffmpeg writes sound alone (pipeline/ingest.ts stillAsVideo).
   */
  still?: boolean | undefined;
  /** what a stream-copy join needs to match (pipeline/sparse.ts): codecs, the audio's rate and channels, the video's timescale */
  videoCodec?: string | undefined;
  audioCodec?: string | undefined;
  sampleRate?: number | undefined;
  channels?: number | undefined;
  videoTimescale?: number | undefined;
  /**
   * the video's frame rate as ffmpeg states it (r_frame_rate, "30000/1001"): exact, where `fps` is rounded. A joined
   * source keeps its pieces' rate (pipeline/sparse.ts), since ffmpeg sizes frames by it.
   */
  frameRate?: string | undefined;
  /** the picture's and the sound's own lengths when the container records them: a video track can end before the file */
  videoSec?: number | undefined;
  audioSec?: number | undefined;
}

type ProbeStream = {
  codec_type?: string;
  codec_name?: string;
  sample_rate?: string;
  channels?: number;
  time_base?: string;
  width?: number;
  height?: number;
  duration?: string;
  r_frame_rate?: string;
  nb_frames?: string;
  disposition?: { attached_pic?: number };
};

/**
 * Demuxers that read other files or network addresses named inside the file: a playlist, a concat list, a session
 * description, a manifest. ffmpeg picks concat and SDP by their content, whatever the extension, and HLS by an .m3u8
 * name; an uploaded one would make every later ffmpeg run read files next to it on this machine (other sources), or
 * fetch from the network, into the user's clips. No source, asset or render output is one of these.
 */
const INDIRECT_FORMATS = new Set(["concat", "hls", "applehttp", "dash", "sdp", "rtp", "rtsp", "imf", "webm_dash_manifest"]);

/** The indirect demuxer a probe found (ffprobe's format_name, a comma list such as "mov,mp4,m4a"), or none. */
export function indirectFormat(formatName: string | undefined): string | undefined {
  return formatName?.split(",").find((f) => INDIRECT_FORMATS.has(f.trim()));
}

/** A file that is a playlist or reference list rather than media (indirectFormat). Never worth another attempt. */
export class IndirectMediaError extends Error {
  constructor(readonly format: string) {
    super(`This file is a ${format} playlist or reference list, not a video or audio file. Upload the media file itself.`);
    this.name = "IndirectMediaError";
  }
}

/** ProbeInfo from ffprobe's JSON. A real video stream wins over cover art, wherever the container lists it. */
export function probeInfo(json: { format?: { duration?: string }; streams?: ProbeStream[] }): ProbeInfo {
  const videos = json.streams?.filter((s) => s.codec_type === "video") ?? [];
  const video = videos.find((s) => !s.disposition?.attached_pic) ?? videos[0];
  const audio = json.streams?.find((s) => s.codec_type === "audio");
  const duration = Number(json.format?.duration ?? video?.duration ?? audio?.duration ?? 0);
  let fps: number | undefined;
  if (video?.r_frame_rate) {
    const [n, d] = video.r_frame_rate.split("/").map(Number);
    if (n && d) fps = n / d;
  }
  const frames = Number(video?.nb_frames);
  return {
    durationSec: duration,
    width: video?.width,
    height: video?.height,
    hasAudio: !!audio,
    fps,
    ...(frames > 0 ? { frames } : {}),
    ...(video && (video.disposition?.attached_pic || frames === 1) ? { still: true } : {}),
    ...(video?.codec_name ? { videoCodec: video.codec_name } : {}),
    ...(audio?.codec_name ? { audioCodec: audio.codec_name } : {}),
    ...(audio?.sample_rate ? { sampleRate: Number(audio.sample_rate) } : {}),
    ...(audio?.channels ? { channels: audio.channels } : {}),
    ...(fps ? { frameRate: video?.r_frame_rate } : {}),
    ...(video?.time_base?.includes("/") ? { videoTimescale: Number(video.time_base.split("/")[1]) } : {}),
    ...(Number(video?.duration) > 0 ? { videoSec: Number(video?.duration) } : {}),
    ...(Number(audio?.duration) > 0 ? { audioSec: Number(audio?.duration) } : {}),
  };
}

export class CommandError extends Error {
  constructor(
    public cmd: string,
    public code: number | null,
    public stderr: string,
    /** the signal that ended the process when it did not exit on its own (code is then null) */
    public signal: NodeJS.Signals | null = null,
  ) {
    // "exited with null" said nothing: a process killed from outside (out of memory, a stopped job) has no code
    const how =
      code === null
        ? `was stopped by ${signal ?? "a signal"}${signal === "SIGKILL" ? " (usually the server running out of memory)" : ""}`
        : `exited with ${code}`;
    super(`${cmd} ${how}: ${commandKey(stderr)}${stderr.slice(-1200)}`);
  }
}

/** Log exports cut a message at a few hundred characters (Sentry), so the lines that say what went wrong lead, short. */
const KEY_MAX = 400;
// ffmpeg's progress, banner and build lines: never the reason a run failed
const NOISE = /^(frame=|size=|video:|Press \[q\]|built with|configuration:|lib\w+ +\d)/;
const FLAGGED = /error|invalid|fail|cannot|no such|unable|not found|unknown|does not contain|nothing was|exhausted|corrupt|killed|out of memory/i;

/**
 * The lines of stderr that say what went wrong, then a "--- tail ---" marker. ffmpeg prints a long banner and the
 * input's header first. Its reason is a line with an error word or, when none has one, the last lines it printed.
 */
function commandKey(stderr: string): string {
  const lines = stderr
    .split(/\r?\n|\r/)
    .map((l) => l.trim())
    .filter((l) => l && !NOISE.test(l));
  const flagged = lines.filter((l) => FLAGGED.test(l));
  const key = (flagged.length ? flagged.slice(-6) : lines.slice(-3)).join("\n");
  if (!key) return "";
  return `${key.length > KEY_MAX ? `${key.slice(0, KEY_MAX)}…` : key}\n--- tail ---\n`;
}

/** H.264 encoders the renders can use. libx264 is the CPU baseline every ffmpeg build has. */
export type VideoEncoder = "libx264" | "h264_nvenc" | "h264_videotoolbox";
export type EncoderSetting = VideoEncoder | "auto";
export interface EncoderChoice {
  /** encoder in use */
  name: VideoEncoder;
  /** FFMPEG_ENCODER as configured */
  requested: EncoderSetting;
  /** sentence for the operator: why this one (probe passed, fell back, pinned) */
  reason: string;
}

/**
 * The two filtergraph pools, for an encode with a filtergraph. `-threads` does not apply to filters; those
 * default to the CPU count, and a 32-core host running several jump-cut graphs then races inside `scale`
 * (`Failed to configure output pad` / EAGAIN on reinit). Filtergraph threads stay at 1: x264/NVENC take the
 * encode cores (`threads` of `media.ffmpeg`, from a lease), and overlay/scale reinit is not safe to parallelise.
 */
export function filterThreadArgs(): string[] {
  return ["-filter_threads", "1", "-filter_complex_threads", "1"];
}

/**
 * Threads of one `media.ffmpeg` pass: a CPU lease's grant (`resources.withCpu`) for a pass that decodes or
 * encodes video, or "light" (one thread) for a single frame, a stream copy or an audio pass. Required, so no pass
 * runs with ffmpeg's default of every core.
 */
export type FfmpegThreads = number | "light";

/**
 * `args` with the thread count placed where ffmpeg reads it: `-threads` is per file and binds to the file that
 * follows it, so it goes before every input (the decoders) and before the output (the encoder). A caller that
 * writes its own `-threads` is refused: the lease is the only source of the number. The filtergraph pools are
 * capped too (`filterThreadArgs`) unless the caller already did, so no pass (a stitched window, a bumper) runs a
 * filtergraph at the CPU count.
 */
export function threadedArgv(args: readonly string[], threads: FfmpegThreads): string[] {
  if (args.includes("-threads")) throw new Error("media.ffmpeg sets -threads from opts.threads (a CPU lease); remove it from the arguments");
  const t = String(threads === "light" ? 1 : Math.max(1, Math.floor(threads)));
  const filters = args.includes("-filter_threads") ? [] : filterThreadArgs();
  const out: string[] = [];
  args.forEach((a, i) => {
    if (a === "-i") out.push("-threads", t);
    if (i === args.length - 1) out.push(...filters, "-threads", t);
    out.push(a);
  });
  return out;
}

export interface SceneScanOptions {
  floor?: number;
  signal?: AbortSignal;
  range?: { start: number; duration: number };
  /** decoder threads: a CPU lease's grant (`resources.withCpu({ kind: "scene-scan", ...sceneScanCpu(pinned) }, …)`) */
  threads: number;
}

/**
 * Thread options of the shot-cut scan, input side. The pass has no encoder, so `-threads` before `-i` sizes the only
 * thing doing work, the decoder (frame threading is lossless: the scene scores are the same at any count). Placed after
 * `-i` it would bind to the null output instead and the decoder would fall back to its own default. The filtergraph
 * stays at one thread, as everywhere (see `filterThreadArgs`).
 */
function sceneScanThreadArgs(threads: number): string[] {
  return ["-threads", String(Math.max(1, Math.floor(threads))), "-filter_threads", "1"];
}

/**
 * The input half of a frame sampler that spawns ffmpeg itself: its decoder's threads, placed before `-ss`/`-i`
 * (`-threads` binds to the file that follows). A video sampler takes them from a CPU lease (`resources.withCpu`
 * with SAMPLE_CPU); a single frame or an audio-only pass takes 1. Without it the decoder uses every core.
 */
export function decodeThreadArgs(threads: number): string[] {
  return ["-threads", String(Math.max(1, Math.floor(threads)))];
}

/** Seconds a video seek starts decoding before the time asked for (`seekVideoArgs`); more than the IDR spacing seen in sources. */
const SEEK_PREROLL_SEC = 10;

/**
 * The input options that read `[startSec, startSec + durationSec)` of a video's picture and sound, with the output
 * clock at 0 on `startSec`. Every pass that seeks a source to decode its picture (the render, the face, speaker and
 * text samplers) takes them, because a plain `-ss` decodes from the nearest sync frame before the cut, and a sync
 * frame may be a recovery point that carries no parameter sets of its own (YouTube's open GOPs). In a file whose
 * stored parameters are another stream's (a range join made before the parts carried their own) the decoder then
 * has none that fit, and the picture is garbage or missing until the next IDR, seconds in: a render's video began
 * late and ended its `-t` late, a cut clip's picture ran ahead of its sound, a sampler timed its frames wrong.
 * Seeking `SEEK_PREROLL_SEC` earlier lets the decoder meet an IDR with its parameters first; `-itsoffset` moves the
 * clock back, so ffmpeg's accurate seek still drops everything before `startSec` and `-t` still counts from it.
 */
export function seekVideoArgs(startSec: number, durationSec?: number): string[] {
  const at = Math.max(0, startSec);
  const pre = Math.min(SEEK_PREROLL_SEC, at);
  return [
    ...(at > 0 ? ["-ss", (at - pre).toFixed(3)] : []),
    ...(pre > 0 ? ["-itsoffset", (-pre).toFixed(3)] : []),
    ...(durationSec !== undefined ? ["-t", durationSec.toFixed(3)] : []),
  ];
}

/** The frame rate of a rendered clip. */
export const CLIP_FPS = 30;

/**
 * The filter that takes `fps` frames a second for a sampler that times frame i at `i / fps`: the picture on screen at
 * that moment. With ffmpeg's default rounding frame i is the last one before `(i + 0.5) / fps`: at 4 fps a sample showed
 * the picture up to 125 ms later than its time says, and the last sample before a cut could be of the next shot.
 */
export const samplerFps = (fps: number) => `fps=${fps}:round=up:start_time=0`;

/**
 * The output half of every frame sampler: RGB24 frames on stdout. Frame-threaded rawvideo fails to open
 * (`ff_frame_thread_encoder_init`), so the encoder gets one thread. `-threads` is per file and binds to the file that
 * follows it: before `-i` it limited only the decoder and the encoder kept frame threading, which is why it went in
 * as an input option and still failed. It sits here, right before the output, so it cannot be misplaced again.
 */
export const rgbFramesToPipe = ["-threads", "1", "-filter_threads", "1", "-f", "rawvideo", "-pix_fmt", "rgb24", "pipe:1"] as const;

/**
 * `-c:v …` and its quality settings per encoder, tuned to look alike: libx264 crf 21 is the
 * reference; NVENC's constant-quality 23 with VBR and VideoToolbox's q 65 land near it. The caller
 * adds -pix_fmt yuv420p and the frame rate.
 */
export function videoEncodeArgs(encoder: VideoEncoder): string[] {
  switch (encoder) {
    case "h264_nvenc":
      return ["-c:v", "h264_nvenc", "-preset", "p4", "-rc", "vbr", "-cq", "23", "-b:v", "0", "-bf", "2"];
    case "h264_videotoolbox":
      return ["-c:v", "h264_videotoolbox", "-q:v", "65", "-allow_sw", "1"];
    default:
      return ["-c:v", "libx264", "-preset", "veryfast", "-crf", "21"];
  }
}

/** Encoders worth probing for a setting, in order; libx264 is the fallback and is never probed. */
export function encoderCandidates(requested: EncoderSetting, platform: NodeJS.Platform = process.platform): VideoEncoder[] {
  if (requested !== "auto") return requested === "libx264" ? [] : [requested];
  // VideoToolbox exists only on macOS and only outside Docker, where ffmpeg sees the host's hardware
  return platform === "darwin" ? ["h264_nvenc", "h264_videotoolbox"] : ["h264_nvenc"];
}

/** Wrapper around the external media binaries (ffmpeg, ffprobe, yt-dlp). */
export interface MediaTools {
  run(bin: string, args: string[], opts?: RunOptions): Promise<RunResult>;
  /** One ffmpeg pass; `threads` is a CPU lease's grant or "light" (`threadedArgv` places it). */
  ffmpeg(args: string[], opts: { threads: FfmpegThreads; signal?: AbortSignal | undefined; onProgress?: (sec: number) => void }): Promise<RunResult>;
  /** the H.264 encoder renders use, decided by `check()` from FFMPEG_ENCODER and a probe */
  encoder(): EncoderChoice;
  /** `-c:v …` for the encoder in use (or a named one, for a software retry after a hardware failure) */
  videoEncodeArgs(encoder?: VideoEncoder): string[];
  ffprobe(file: string): Promise<ProbeInfo>;
  /** `proxyId`: the YTDLP_PROXY candidate that served it, "direct" with no pool, "explicit" when `args` carry `--proxy` */
  /**
   * `--download-sections` in `args` makes ffmpeg fetch the media, so the proxy is chosen for ffmpeg (`withFfmpegProxy`:
   * https:// and credentialed http:// proxies through a localhost bridge, SOCKS never); read from the arguments so no
   * caller can forget it.
   */
  /**
   * `download`: where the files land and the most one file may grow to, or "none" for a lookup (`--no-download`).
   * Required because `--max-filesize` only refuses a size the server announces: a link that streams with no length
   * (chunked, no Content-Length) grows on disk until it is stopped, so the files themselves are watched.
   */
  ytdlp(args: string[], opts: YtdlpOptions): Promise<RunResult & { proxyId: string }>;
  /** operator-ranked yt-dlp egress candidates and their circuit state (`reelsaw ytdlp-proxies`) */
  ytdlpProxies(): { next: string | null; candidates: ProxySnapshot[] };
  /**
   * Mono 16 kHz MP3 of the file's audio from `span.fromSec` (seconds into the file) for `span.durationSec` (null: to the
   * end); no span is all of it. A project's ranges each transcribe their own stretch (pipeline/transcribe.ts).
   */
  extractAudio(input: string, output: string, signal?: AbortSignal, span?: { fromSec: number; durationSec: number | null }): Promise<void>;
  segmentAudio(input: string, outPattern: string, chunkSeconds: number, signal?: AbortSignal): Promise<void>;
  /**
   * Shot-cut times in seconds. `floor` = minimum scene score; cuts must also stand out from local motion. With `range`,
   * only that stretch is decoded and the times are relative to `range.start` (a clip's cuts on its own clock).
   * `threads` is the decoder thread budget, required so every caller takes it from a CPU lease
   * (`resources.withCpu`, or the pure `cpuGrant` without a governor). A failed decode throws; a clean
   * run that found nothing is `[]`.
   */
  detectScenes(input: string, opts: SceneScanOptions): Promise<number[]>;
  /** Verifies every binary executes. */
  check(): Promise<void>;
}

/** Parses "time=00:01:23.45" from ffmpeg progress lines to seconds. */
export function parseProgressTime(line: string): number | undefined {
  const m = /time=(\d+):(\d+):(\d+(?:\.\d+)?)/.exec(line);
  if (!m) return undefined;
  return Number(m[1]) * 3600 + Number(m[2]) * 60 + Number(m[3]);
}

/**
 * Feeds complete lines (split on \n or \r) to `onLine`, buffering the unfinished tail across chunks. A tail longer
 * than `maxLine` without a line break is dropped rather than grown without bound.
 */
export function lineSplitter(onLine?: (line: string) => void, maxLine = MAX_STDOUT_BYTES): (chunk: string) => void {
  if (!onLine) return () => {};
  let partial = "";
  let discarding = false; // the current line outgrew maxLine: skip the rest of it rather than emit its tail as a line
  let pendingCR = false; // the last chunk ended in \r: a \n opening this one finishes that same break
  return (input) => {
    // only the new chunk is scanned, so a long line costs linear time, not a rescan of everything buffered so far
    const chunk = pendingCR && input.startsWith("\n") ? input.slice(1) : input;
    pendingCR = chunk.endsWith("\r");
    const parts = chunk.split(/\r?\n|\r/);
    const last = parts.pop() ?? "";
    for (const p of parts) {
      if (discarding) discarding = false;
      else onLine(partial + p);
      partial = "";
    }
    if (discarding) return;
    partial += last;
    if (partial.length > maxLine) {
      partial = "";
      discarding = true;
    }
  };
}

/**
 * Runs a binary and collects its output. Nothing here may throw from a stream handler: an exception there is
 * uncaught, and the process (HTTP and workers) exits. Every buffer is bounded, and a handler's own error rejects the run.
 */
export function runRaw(bin: string, args: string[], opts: RunOptions = {}): Promise<RunResult> {
  return new Promise((resolve, reject) => {
    const child = spawn(bin, args, { signal: opts.signal, cwd: opts.cwd, stdio: ["ignore", "pipe", "pipe"] });
    const maxStdout = opts.maxStdoutBytes ?? MAX_STDOUT_BYTES;
    // decode across chunk boundaries: a multibyte character split between two chunks would otherwise become U+FFFD
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    let stdout = "";
    let stdoutBytes = 0;
    let stderr = "";
    let failure: Error | undefined;
    const fail = (err: unknown) => {
      if (failure) return;
      failure = err instanceof Error ? err : new Error(String(err));
      child.kill("SIGKILL");
    };
    const outLines = lineSplitter(opts.onStdout, maxStdout);
    const errLines = lineSplitter(opts.onStderr, 64 * 1024);
    child.stdout.on("data", (s: string) => {
      if (failure) return;
      try {
        if (opts.onStdout) return outLines(s);
        stdoutBytes += Buffer.byteLength(s);
        if (stdoutBytes > maxStdout) return fail(new OutputTooLargeError(bin, maxStdout));
        stdout += s;
      } catch (err) {
        fail(err);
      }
    });
    child.stderr.on("data", (s: string) => {
      if (failure) return;
      try {
        stderr += s;
        if (stderr.length > 200_000) stderr = stderr.slice(-100_000);
        errLines(s);
      } catch (err) {
        fail(err);
      }
    });
    child.on("error", reject);
    child.on("close", (code, signal) => {
      if (failure) reject(failure);
      else if (code === 0) resolve({ stdout, stderr });
      else reject(new CommandError(bin, code, stderr, signal));
    });
  });
}

/** argv for the log: long values cut, the proxy URL (may carry credentials) and cookies path masked. */
export function loggableArgv(args: string[]): string[] {
  return args.slice(0, 120).map((a, i) => (["--proxy", "--cookies"].includes(args[i - 1] ?? "") ? "[redacted]" : a.length > 400 ? `${a.slice(0, 400)}…` : a));
}

export function createMediaTools(config: Config, log: Logger): MediaTools {
  let encoder: EncoderChoice = { name: "libx264", requested: config.FFMPEG_ENCODER, reason: "not probed yet" };
  const ytdlpPool = createYtdlpProxyPool(config.YTDLP_PROXY ? parseYtdlpProxies(config.YTDLP_PROXY) : [], { log });

  /** Encode a few black frames with `enc`; the error text says why a hardware encoder is unusable. */
  async function probeEncoder(enc: VideoEncoder): Promise<string | null> {
    try {
      await execFileAsync(
        config.FFMPEG_PATH,
        [
          "-hide_banner",
          "-nostdin",
          "-v",
          "error",
          "-f",
          "lavfi",
          "-i",
          "color=c=black:s=256x256:r=30:d=0.2",
          "-frames:v",
          "3",
          "-pix_fmt",
          "yuv420p",
          ...videoEncodeArgs(enc),
          "-f",
          "null",
          "-",
        ],
        { timeout: 20_000 },
      );
      return null;
    } catch (err) {
      const e = err as NodeJS.ErrnoException & { stderr?: string; killed?: boolean };
      const text = e.killed ? "the probe timed out after 20 s" : (e.stderr ?? e.message ?? "").trim().split("\n").filter(Boolean).slice(-2).join(" ");
      return text || "ffmpeg exited without a message";
    }
  }

  /** The first candidate whose probe passes, else libx264. A pinned encoder that fails throws so boot stops. */
  async function chooseEncoder(): Promise<EncoderChoice> {
    const requested = config.FFMPEG_ENCODER;
    const candidates = encoderCandidates(requested);
    if (!candidates.length) return { name: "libx264", requested, reason: "FFMPEG_ENCODER=libx264" };
    const failures: string[] = [];
    for (const enc of candidates) {
      const failure = await probeEncoder(enc);
      if (!failure) return { name: enc, requested, reason: `${enc} passed the boot probe${requested === "auto" ? "" : " (FFMPEG_ENCODER)"}` };
      failures.push(`${enc}: ${failure}`);
      if (requested !== "auto")
        throw new Error(
          `FFMPEG_ENCODER=${enc} cannot encode on this machine (${failure}). Give the container the GPU (docker-compose.gpu.yml) or set FFMPEG_ENCODER=auto.`,
        );
    }
    return { name: "libx264", requested, reason: `no hardware encoder available (${failures.join("; ")})` };
  }

  const run: MediaTools["run"] = (bin, args, opts) => {
    const tool = bin.split("/").pop()!;
    // which project/clip/job this belongs to comes from the job's async context (workers set it)
    const ids = () => {
      const { projectId, clipId, jobId } = llmContext();
      return { projectId, clipId, jobId };
    };
    // the OOM killer's count before the run: a rise by the time a signal stops it says the memory limit did
    const oomBefore = oomKillCount();
    return withSpan(`exec ${tool}`, { "process.command": bin, "process.args_count": args.length }, () => runRaw(bin, args, opts)).then(
      (res) => {
        log.debug({ ...ids(), tool, argv: loggableArgv(args) }, "exec");
        return res;
      },
      async (err: unknown) => {
        log.debug({ ...ids(), tool, argv: loggableArgv(args), code: err instanceof CommandError ? err.code : undefined }, "exec failed");
        // stopped from outside, not by our own cancel: what memory looked like says whether it ran out
        if (err instanceof CommandError && err.signal && !opts?.signal?.aborted) {
          const [before, memory] = await Promise.all([oomBefore, memorySnapshot()]);
          const oomKilled = before !== undefined && memory.oomKills !== undefined ? memory.oomKills > before : undefined;
          log.warn({ ...ids(), tool, signal: err.signal, oomKilled, ...memory }, "child process was stopped by a signal");
        }
        throw err;
      },
    );
  };

  const ffmpeg: MediaTools["ffmpeg"] = (args, opts) =>
    run(config.FFMPEG_PATH, ["-hide_banner", "-nostdin", "-y", ...threadedArgv(args, opts.threads)], {
      signal: opts.signal,
      onStderr: opts.onProgress
        ? (line) => {
            const t = parseProgressTime(line);
            if (t !== undefined) opts.onProgress!(t);
          }
        : undefined,
    });

  return {
    run,
    ffmpeg,
    encoder: () => encoder,
    videoEncodeArgs: (enc = encoder.name) => videoEncodeArgs(enc),
    ytdlpProxies: () => ytdlpPool.snapshot(),
    async ytdlp(args, { download, check, ...opts }) {
      const sections = args.includes("--download-sections");
      const cookies = config.YTDLP_COOKIES_FILE ? ["--cookies", config.YTDLP_COOKIES_FILE] : [];
      // YouTube n-sig / PO tokens: eval already passes this; ingest and issue-report must too
      const js = args.includes("--js-runtimes") ? [] : ["--js-runtimes", "node"];
      // progress goes to stdout and has no size bound: only a caller that reads it line by line asks for it
      const progress = opts.onStdout || args.includes("--progress") ? [] : ["--no-progress"];
      // under --quiet (which --print-json implies) yt-dlp runs its ffmpeg downloader at `-loglevel quiet`, and a failed
      // section says only "ffmpeg exited with code 1": ask for ffmpeg's errors, so why it stopped can be read
      const ffmpegLog = sections ? ["--downloader-args", "ffmpeg:-loglevel error"] : [];
      const prefix = [...js, ...cookies, ...progress, ...ffmpegLog];
      if (download === "none" && !args.includes("--no-download") && !args.includes("--simulate")) {
        throw new Error('ytdlp: download "none" needs --no-download or --simulate in the arguments');
      }
      // the file on disk is the bound, not what yt-dlp says: with no announced length its progress has no total
      // and, with stallMs, a folder whose bytes stop changing: a hung connection never ends on its own
      const over = new AbortController();
      let stalled = false;
      let slow = false;
      let runStart: number | null = null;
      let lastTotal = -1;
      let lastChange = Date.now();
      const watch =
        download === "none"
          ? null
          : setInterval(() => {
              void folderBytes(download.dir).then(({ largest, total }) => {
                if (over.signal.aborted) return;
                if (largest > download.maxFileBytes) return over.abort();
                const now = Date.now();
                if (download.maxRunMs !== undefined && runStart !== null && now - runStart >= download.maxRunMs) {
                  slow = true;
                  return over.abort();
                }
                if (total !== lastTotal) {
                  lastTotal = total;
                  lastChange = now;
                } else if (download.stallMs !== undefined && now - lastChange >= download.stallMs) {
                  stalled = true;
                  over.abort();
                }
              });
            }, DOWNLOAD_POLL_MS);
      const signal = opts.signal ? AbortSignal.any([opts.signal, over.signal]) : over.signal;
      const checked = async (argv: string[], s: AbortSignal) => {
        runStart = Date.now();
        try {
          const result = await run(config.YTDLP_PATH, argv, { ...opts, signal: s });
          check?.(result);
          return result;
        } finally {
          runStart = null;
        }
      };
      try {
        if (args.includes("--proxy") || ytdlpPool.size === 0) {
          return { ...(await checked([...prefix, ...args], signal)), proxyId: args.includes("--proxy") ? "explicit" : "direct" };
        }
        const { value, id } = await ytdlpPool.run(
          (choice, s) =>
            sections
              ? withFfmpegProxy(choice.url, (proxy) => checked([...(proxy === null ? [] : ["--proxy", proxy]), ...prefix, ...args], s))
              : checked([...choice.args, ...prefix, ...args], s),
          signal,
          sections ? { accept: ffmpegCanUse } : undefined,
        );
        return { ...value, proxyId: id };
      } catch (err) {
        if (over.signal.aborted && download !== "none" && !opts.signal?.aborted) {
          if (slow) throw new DownloadSlowError(download.maxRunMs ?? 0);
          if (stalled) throw new DownloadStalledError(download.stallMs ?? 0);
          throw new DownloadTooLargeError(download.maxFileBytes);
        }
        throw err;
      } finally {
        if (watch) clearInterval(watch);
      }
    },

    async ffprobe(file) {
      const { stdout } = await run(config.FFPROBE_PATH, ["-v", "error", "-print_format", "json", "-show_format", "-show_streams", file]);
      const json = JSON.parse(stdout) as Parameters<typeof probeInfo>[0] & { format?: { format_name?: string } };
      // refused here, before any caller hands the file to ffmpeg
      const indirect = indirectFormat(json.format?.format_name);
      if (indirect) throw new IndirectMediaError(indirect);
      return probeInfo(json);
    },

    async extractAudio(input, output, signal, span) {
      // -ss before -i seeks the input (exact for audio, and fast on a long file); -t after it bounds the output
      const from = span && span.fromSec > 0 ? ["-ss", span.fromSec.toFixed(3)] : [];
      const until = span?.durationSec != null ? ["-t", span.durationSec.toFixed(3)] : [];
      await ffmpeg([...from, "-i", input, "-vn", ...until, "-ac", "1", "-ar", "16000", "-b:a", "48k", "-f", "mp3", output], { signal, threads: "light" });
    },

    async segmentAudio(input, outPattern, chunkSeconds, signal) {
      await ffmpeg(["-i", input, "-f", "segment", "-segment_time", String(chunkSeconds), "-c", "copy", "-reset_timestamps", "1", outPattern], {
        signal,
        threads: "light",
      });
    },

    async detectScenes(input, { floor = 0.1, signal, range, threads }) {
      // per-frame scene scores on a small copy (fast, and plenty for shot changes), then adaptive
      // peak picking: fixed thresholds miss every cut in dark or low-contrast footage (see scenes.ts).
      // Input seeking (-ss before -i) restarts the output clock at 0, so a range's times are range-relative.
      const lines: string[] = [];
      const seek = range ? ["-ss", range.start.toFixed(3), "-t", range.duration.toFixed(3)] : [];
      try {
        await run(
          config.FFMPEG_PATH,
          [
            "-hide_banner",
            "-nostdin",
            ...sceneScanThreadArgs(threads),
            ...seek,
            "-i",
            input,
            "-an",
            "-vf",
            "scale=320:-2,select='gte(scene,0)',metadata=print:key=lavfi.scene_score",
            "-f",
            "null",
            "-",
          ],
          {
            signal,
            onStderr: (line) => {
              if (line.includes("pts_time:") || line.includes("scene_score=")) lines.push(line);
            },
          },
        );
      } catch (err) {
        // never `[]` for a failure: an empty list is stored as "the detector ran and found no cuts". The caller decides
        // what a failed decode means (a pipeline step records it and retries; a render carries on without cuts).
        if (signal?.aborted) throw err;
        log.warn({ err }, "scene detection failed");
        throw new Error(`Shot-change detection failed: ${err instanceof Error ? err.message.split("\n")[0] : String(err)}`.slice(0, 300), { cause: err });
      }
      const { times, scores } = parseSceneScores(lines);
      return pickSceneCuts(times, scores, { floor });
    },

    async check() {
      const errors: string[] = [];
      for (const [label, bin, args] of [
        ["FFMPEG_PATH", config.FFMPEG_PATH, ["-version"]],
        ["FFPROBE_PATH", config.FFPROBE_PATH, ["-version"]],
        ["YTDLP_PATH", config.YTDLP_PATH, ["--version"]],
      ] as const) {
        try {
          await execFileAsync(bin, [...args], { timeout: 15_000 });
        } catch (err) {
          const code = (err as NodeJS.ErrnoException).code ?? (err as Error).message;
          errors.push(`${label}: cannot execute "${bin}" (${code}). Install it or point ${label} at the binary.`);
        }
      }
      if (errors.length) throw new Error(errors.join("\n"));
      // one decision per boot, with its reason; every encode's argv is on the debug "exec" line
      encoder = await chooseEncoder();
      log.info({ encoder: encoder.name, requested: encoder.requested, reason: encoder.reason }, "video encoder");
    },
  };
}
