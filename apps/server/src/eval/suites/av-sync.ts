/**
 * av-sync: a rendered clip's picture and sound stay together through a range join, the render's seek and its jump
 * cuts (pause trims, disfluency cuts).
 *
 * Each case joins a download the way a ranged project does (`buildSparseSource`, black filler before the range), reads
 * the clip from it the way the render does (`seekVideoArgs`) and cuts it with the render's own graph (`jumpCutGraph`;
 * a clip without cuts takes the render's straight path). Then:
 *   - `lengthGapSec`: |video − audio| stream duration of the result; must be ≤ 0.1 s
 *   - per kept piece, a 1 s probe from its middle is found in the source by picture (frame difference) and by sound
 *     (cross-correlation); `syncErrSec` is the largest |picture offset − sound offset| over the pieces (≤ 0.1 s),
 *     `soundErrSec` the largest sound offset (the sound must sit where the cut plan puts it).
 *
 * A case with `freezes` also holds the frame for each window (`freezePieces`, docs/specs/freeze.md), the way an asset layer
 * with `freeze` does: the output must run the holds longer than the cut clip (`lengthErrSec` ≤ 0.1 s), each hold must be
 * one still frame (`heldDiff`, mean absolute difference over 32×32 gray frames, ≤ 1) and silent (`holdRms` ≤ 0.01), and
 * the pieces after it stay in step with their sound, shifted by the holds.
 *
 * `range-*` cases are about the download, not the clip: a piece whose picture and sound were cut off together, or whose
 * picture alone was (`cut`, seconds of each that arrived), must be refused by the join instead of leaving the rest of
 * its range black or silent; a whole piece, and one whose sound ends a little before the video does, must be joined.
 *
 * Cases: `open-gop-after-filler` and `freeze-around-cuts` are synthetic (an open-GOP High profile piece with recovery-point keyframes after the
 * filler's Baseline parameters, the shape of a YouTube range) and runs offline. The others are the clips of the
 * 2026-12-02 report whose renders came out with picture and sound 1.5–2.7 s apart: YouTube links, standard licence, so
 * the fixture holds the link, the format, the downloaded range, the clip and its cuts, and the range is downloaded
 * into `.cache/media` (`network`).
 */
import fs from "node:fs/promises";
import path from "node:path";
import { existsSync } from "node:fs";
import { probeInfo, seekVideoArgs } from "../../media.js";
import { buildSparseSource } from "../../pipeline/sparse.js";
import { freezePieces, jumpCutGraph } from "../../pipeline/render.js";
import { cutPlan } from "../../pipeline/disfluency.js";
import { DownloadFailedError, type StageContext } from "../../pipeline/common.js";
import type { CaseResult, EvalContext, Suite } from "../framework.js";

interface Case {
  id: string;
  /** a YouTube range: the link, the format the project downloaded and the range it fetched (source seconds) */
  url?: string;
  format?: string;
  span?: [number, number];
  /** the clip on the source clock, and its cuts (source seconds) */
  clip: [number, number];
  cuts: Array<[number, number]>;
  /** freeze windows (source seconds), each held like an asset layer with `freeze` */
  freezes?: Array<[number, number]>;
  note?: string;
}

const FPS = 30;
const PROBE_SEC = 1;
/** how far either side of where a probe should be it is searched for */
const SEARCH_SEC = 2;
const MAX_LENGTH_GAP = 0.1;
// the probe sits on whole frames and the encode adds AAC priming (~23 ms): 0.1 s is three frames, below what a viewer notices
const MAX_SYNC_ERR = 0.1;
const MAX_SOUND_ERR = 0.05;

// the synthetic case: a 40 s piece placed at 30 s, the clip starting just past its recovery point at 4 s
const SYN_AT = 30;
const SYNTHETIC: Case = {
  id: "open-gop-after-filler",
  clip: [SYN_AT + 4.5, SYN_AT + 24.5],
  cuts: [
    [SYN_AT + 7.5, SYN_AT + 8.1],
    [SYN_AT + 12, SYN_AT + 13.5],
  ],
};

// the same clip with two freezes: one opening mid-piece, one opening inside a cut (it stops at the next kept piece)
const SYNTHETIC_FREEZE: Case = {
  ...SYNTHETIC,
  id: "freeze-around-cuts",
  freezes: [
    [SYN_AT + 9.5, SYN_AT + 11],
    [SYN_AT + 13, SYN_AT + 15],
  ],
};
/** What arrived of the synthetic 40 s piece's picture and sound, and whether the join may take it. */
interface RangeCase {
  id: string;
  cut: { video: number; audio: number };
  /** the video's length on the source clock: SYN_AT + 40 when the range is the video's last */
  videoSec: number;
  refuse: boolean;
}
const RANGE_CASES: RangeCase[] = [
  // the shape of a dropped connection: both streams stop, not at the same time (a 301 s range came with 126 s and 156 s)
  { id: "range-cut-off", cut: { video: 17, audio: 21 }, videoSec: SYN_AT + 60, refuse: true },
  { id: "range-picture-cut-off", cut: { video: 17, audio: 40 }, videoSec: SYN_AT + 60, refuse: true },
  { id: "range-whole", cut: { video: 40, audio: 40 }, videoSec: SYN_AT + 60, refuse: false },
  // a video's own last seconds: its tracks need not end together, and a fetch would answer the same every time
  { id: "range-sound-ends-early-at-video-end", cut: { video: 40, audio: 37.9 }, videoSec: SYN_AT + 40, refuse: false },
];
const MAX_HELD_DIFF = 1;
const MAX_HOLD_RMS = 0.01;

const run = (ctx: EvalContext, args: string[]) => ctx.exec(ctx.config().FFMPEG_PATH, ["-hide_banner", "-v", "error", ...args]);
const probe = async (ctx: EvalContext, file: string) =>
  probeInfo(
    JSON.parse(
      (await ctx.exec(ctx.config().FFPROBE_PATH, ["-v", "error", "-print_format", "json", "-show_format", "-show_streams", file])).toString(),
    ) as Parameters<typeof probeInfo>[0],
  );

/** the services `buildSparseSource` uses, on this machine's ffmpeg */
const stageContext = (ctx: EvalContext): StageContext =>
  ({
    projectId: "eval",
    signal: new AbortController().signal,
    log: ctx.log,
    svc: {
      media: { ffprobe: (file: string) => probe(ctx, file), ffmpeg: (argv: string[]) => run(ctx, argv) },
      resources: { withCpu: (_: unknown, fn: (threads: number) => unknown) => fn(2) },
    },
  }) as unknown as StageContext;

/** 32×32 gray frames at FPS of `[at, at + dur)` of `file` */
async function frames(ctx: EvalContext, file: string, at: number, dur: number): Promise<Uint8Array[]> {
  const raw = await run(ctx, [
    "-ss",
    at.toFixed(3),
    "-i",
    file,
    "-t",
    dur.toFixed(3),
    "-map",
    "0:v:0",
    "-vf",
    `fps=${FPS},scale=32:32,format=gray`,
    "-f",
    "rawvideo",
    "-",
  ]);
  const out: Uint8Array[] = [];
  for (let o = 0; o + 1024 <= raw.length; o += 1024) out.push(raw.subarray(o, o + 1024));
  return out;
}

const SR = 8000;
async function sound(ctx: EvalContext, file: string, at: number, dur: number): Promise<Float32Array> {
  const raw = await run(ctx, ["-ss", at.toFixed(3), "-i", file, "-t", dur.toFixed(3), "-vn", "-ac", "1", "-ar", String(SR), "-f", "f32le", "-"]);
  return new Float32Array(raw.buffer.slice(raw.byteOffset, raw.byteOffset + (raw.byteLength & ~3)));
}

/** Where (seconds from `ref`'s start) the frames of `probe` match best, by mean absolute difference. */
function pictureShift(probeF: Uint8Array[], ref: Uint8Array[]): number {
  let best = Infinity;
  let at = 0;
  for (let k = 0; k + probeF.length <= ref.length; k++) {
    let d = 0;
    for (let f = 0; f < probeF.length; f++) {
      const a = probeF[f] ?? new Uint8Array(1024);
      const b = ref[k + f] ?? new Uint8Array(1024);
      for (let i = 0; i < 1024; i++) d += Math.abs((a[i] ?? 0) - (b[i] ?? 0));
    }
    if (d < best) {
      best = d;
      at = k;
    }
  }
  return at / FPS;
}

/** Where (seconds from `ref`'s start) `probe` matches best, by normalised cross-correlation in 1 ms steps. */
function soundShift(probeS: Float32Array, ref: Float32Array): number {
  const step = SR / 1000;
  let best = -Infinity;
  let at = 0;
  let pe = 0;
  for (const v of probeS) pe += v * v;
  for (let k = 0; k + probeS.length <= ref.length; k += step) {
    let dot = 0;
    let re = 0;
    for (let i = 0; i < probeS.length; i++) {
      const r = ref[k + i] ?? 0;
      dot += (probeS[i] ?? 0) * r;
      re += r * r;
    }
    const c = dot / Math.sqrt(pe * re + 1e-12);
    if (c > best) {
      best = c;
      at = k;
    }
  }
  return at / SR;
}

/** The synthetic piece: moving test card, noise whose loudness wanders, and keyframes after the first that are recovery points. */
async function syntheticPiece(ctx: EvalContext, file: string) {
  await run(ctx, [
    ...["-y", "-f", "lavfi", "-i", "testsrc2=s=640x360:r=30000/1001:d=40", "-f", "lavfi", "-i", "anoisesrc=r=44100:color=pink:seed=7:d=40"],
    ...["-af", "volume='0.1+0.9*abs(sin(t*2.3)*sin(t*0.7))':eval=frame"],
    ...["-c:v", "libx264", "-profile:v", "high", "-x264-params", "open-gop=1:keyint=120:min-keyint=120:scenecut=0", "-bf", "3"],
    ...["-c:a", "aac", "-video_track_timescale", "30000", file],
  ]);
}

/** The range as the project downloaded it: yt-dlp's section of the format, stream copied (no forced keyframes). */
async function download(ctx: EvalContext, c: Case & { url: string; format: string; span: [number, number] }, file: string) {
  if (existsSync(file)) return;
  if (ctx.offline) throw new Error("not cached and --offline is set");
  const cfg = ctx.config();
  const tmp = `${file}.part.mp4`;
  await ctx.exec(cfg.YTDLP_PATH, [
    ...["-q", "--no-warnings", "-f", c.format, "--download-sections", `*${c.span[0]}-${c.span[1]}`, "--merge-output-format", "mp4", "-o", tmp, "--", c.url],
  ]);
  await fs.rename(tmp, file);
}

async function runCase(ctx: EvalContext, c: Case): Promise<CaseResult> {
  const dir = path.join(ctx.cacheDir, "av-sync", c.id);
  await fs.mkdir(dir, { recursive: true });
  // the piece and where it sits on the source clock
  let piece: string;
  let span: [number, number];
  if (c.url && c.format && c.span) {
    piece = path.join(ctx.cacheDir, "media", `av-sync-${c.id}.mp4`);
    await fs.mkdir(path.dirname(piece), { recursive: true });
    try {
      await download(ctx, { ...c, url: c.url, format: c.format, span: c.span }, piece);
    } catch (err) {
      return { id: c.id, pass: false, skipped: `range not available: ${(err as Error).message.slice(0, 120)}` };
    }
    span = c.span;
  } else {
    piece = path.join(dir, "piece.mp4");
    if (!existsSync(piece)) await syntheticPiece(ctx, piece);
    span = [SYN_AT, SYN_AT + 40];
  }
  // a fresh join each run: the join is what is under test
  const joinDir = await fs.mkdtemp(path.join(dir, "join-"));
  try {
    const joined = await buildSparseSource(stageContext(ctx), [{ path: piece, startSec: span[0], endSec: span[1] }], span[1] + 5, joinDir);
    const [at, end] = c.clip;
    const duration = end - at;
    const cuts = c.cuts.map(([s, e]) => ({ start: s - at, end: e - at }));
    const plan = cutPlan(duration, cuts);
    const kept: Array<{ start: number; end: number; holdSec?: number }> = cuts.length ? plan.keep : [{ start: 0, end: duration }];
    const frozen = freezePieces(
      kept,
      (c.freezes ?? []).map(([s, e]) => ({ start: s - at, end: e - at })),
      null,
    );
    const pieces = frozen.pieces;
    const holdSec = frozen.holds.reduce((n, h) => n + h.sec, 0);
    if ((c.freezes?.length ?? 0) !== frozen.holds.length) throw new Error(`${c.freezes?.length} freezes planned, ${frozen.holds.length} held`);
    const out = path.join(joinDir, "clip.mp4");
    const graph =
      cuts.length || frozen.holds.length
        ? jumpCutGraph(
            pieces,
            duration,
            pieces.map(() => "[0:v]"),
            (i) => `[t${i}]scale=320:180,setsar=1`,
          )
        : `[0:v]fps=${FPS},scale=320:180,setsar=1[cv];[0:a:0]anull[ca]`;
    await run(ctx, [
      ...["-y", ...seekVideoArgs(at, duration), "-i", joined, "-filter_complex", graph, "-map", "[cv]", "-map", "[ca]"],
      ...["-r", String(FPS), "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p", "-c:a", "aac", "-ar", "48000", out],
    ]);
    const streams = JSON.parse(
      (await ctx.exec(ctx.config().FFPROBE_PATH, ["-v", "error", "-show_entries", "stream=codec_type,duration", "-of", "json", out])).toString(),
    ) as {
      streams: Array<{ codec_type: string; duration?: string }>;
    };
    const len = (kind: string) => Number(streams.streams.find((s) => s.codec_type === kind)?.duration ?? Number.NaN);
    const videoSec = len("video");
    const audioSec = len("audio");
    const lengthGap = Math.abs(videoSec - audioSec);

    // each piece's middle, found in the piece as downloaded (its own parameters, so a plain seek decodes it right)
    let syncErr = 0;
    let soundErr = 0;
    let pictureErr = 0;
    let probes = 0;
    const perPiece: string[] = [];
    let outAt = 0;
    let heldDiff = 0;
    let holdRms = 0;
    for (const pc of pieces) {
      if (pc.holdSec) {
        // inside the hold, away from the crossfades at its seams: one frame, no sound
        const inner = Math.max(0, pc.holdSec - 0.2);
        const fr = await frames(ctx, out, outAt + 0.1, inner);
        for (const f of fr) {
          let d = 0;
          for (let i = 0; i < 1024; i++) d += Math.abs((f[i] ?? 0) - (fr[0]?.[i] ?? 0));
          heldDiff = Math.max(heldDiff, d / 1024);
        }
        const snd = await sound(ctx, out, outAt + 0.1, inner);
        let e = 0;
        for (const v of snd) e += v * v;
        holdRms = Math.max(holdRms, Math.sqrt(e / Math.max(1, snd.length)));
        outAt += pc.holdSec;
        continue;
      }
      const len = pc.end - pc.start;
      if (len >= PROBE_SEC + 0.2) {
        const om = outAt + len / 2 - PROBE_SEC / 2;
        const sm = at + pc.start + len / 2 - PROBE_SEC / 2 - span[0]; // in the piece's own clock
        const refAt = Math.max(0, sm - SEARCH_SEC);
        const refDur = PROBE_SEC + 2 * SEARCH_SEC;
        const pic = pictureShift(await frames(ctx, out, om, PROBE_SEC), await frames(ctx, piece, refAt, refDur)) + refAt - sm;
        const snd = soundShift(await sound(ctx, out, om, PROBE_SEC), await sound(ctx, piece, refAt, refDur)) + refAt - sm;
        syncErr = Math.max(syncErr, Math.abs(pic - snd));
        soundErr = Math.max(soundErr, Math.abs(snd));
        pictureErr = Math.max(pictureErr, Math.abs(pic));
        probes++;
        perPiece.push(`${(pic - snd).toFixed(3)}`);
      }
      outAt += len;
    }
    const expectSec = plan.newDuration + holdSec;
    const lengthErr = Math.abs(videoSec - expectSec);
    const pass =
      lengthGap <= MAX_LENGTH_GAP &&
      syncErr <= MAX_SYNC_ERR &&
      soundErr <= MAX_SOUND_ERR &&
      lengthErr <= MAX_LENGTH_GAP &&
      heldDiff <= MAX_HELD_DIFF &&
      holdRms <= MAX_HOLD_RMS;
    return {
      id: c.id,
      pass,
      metrics: {
        clipSec: Number(plan.newDuration.toFixed(2)),
        videoSec: Number(videoSec.toFixed(2)),
        audioSec: Number(audioSec.toFixed(2)),
        lengthGapSec: Number(lengthGap.toFixed(3)),
        syncErrSec: Number(syncErr.toFixed(3)),
        soundErrSec: Number(soundErr.toFixed(3)),
        pictureErrSec: Number(pictureErr.toFixed(3)),
        pieces: pieces.length,
        probes,
        ...(frozen.holds.length
          ? {
              holdSec: Number(holdSec.toFixed(2)),
              lengthErrSec: Number(lengthErr.toFixed(3)),
              heldDiff: Number(heldDiff.toFixed(2)),
              holdRms: Number(holdRms.toFixed(4)),
            }
          : {}),
        offsets: perPiece.join(" "),
      },
      notes: pass
        ? ""
        : [
            lengthGap > MAX_LENGTH_GAP ? `video ${videoSec.toFixed(2)} s vs audio ${audioSec.toFixed(2)} s` : "",
            syncErr > MAX_SYNC_ERR ? `picture ${syncErr.toFixed(2)} s off its sound` : "",
            soundErr > MAX_SOUND_ERR ? `sound ${soundErr.toFixed(2)} s off the cut plan` : "",
            lengthErr > MAX_LENGTH_GAP ? `video ${videoSec.toFixed(2)} s, expected ${expectSec.toFixed(2)} s with the holds` : "",
            heldDiff > MAX_HELD_DIFF ? `the held frame moves (${heldDiff.toFixed(1)})` : "",
            holdRms > MAX_HOLD_RMS ? `sound during a hold (rms ${holdRms.toFixed(3)})` : "",
          ]
            .filter(Boolean)
            .join("; "),
    };
  } finally {
    await fs.rm(joinDir, { recursive: true, force: true });
  }
}

async function runRangeCase(ctx: EvalContext, c: RangeCase): Promise<CaseResult> {
  const dir = path.join(ctx.cacheDir, "av-sync", SYNTHETIC.id);
  await fs.mkdir(dir, { recursive: true });
  const whole = path.join(dir, "piece.mp4");
  if (!existsSync(whole)) await syntheticPiece(ctx, whole);
  const joinDir = await fs.mkdtemp(path.join(dir, "range-"));
  try {
    const piece = path.join(joinDir, "piece-0.mp4");
    await run(ctx, [
      ...["-y", "-t", String(c.cut.video), "-i", whole, "-t", String(c.cut.audio), "-i", whole],
      ...["-map", "0:v:0", "-map", "1:a:0", "-c", "copy", piece],
    ]);
    let refused = "";
    try {
      await buildSparseSource(stageContext(ctx), [{ path: piece, startSec: SYN_AT, endSec: SYN_AT + 40 }], c.videoSec, joinDir);
    } catch (err) {
      // only the refusal counts: any other failure is a broken case
      if (!(err instanceof DownloadFailedError)) throw err;
      refused = err.message;
    }
    return {
      id: c.id,
      pass: !!refused === c.refuse,
      metrics: { videoArrivedSec: c.cut.video, audioArrivedSec: c.cut.audio, refused: refused ? 1 : 0 },
      notes: refused || (c.refuse ? "a cut-off range was joined as if it were whole" : ""),
    };
  } finally {
    await fs.rm(joinDir, { recursive: true, force: true });
  }
}

export const avSyncSuite: Suite = {
  name: "av-sync",
  description:
    "rendered clips from a range join keep picture and sound together: stream lengths within 0.1 s, and every piece between jump cuts in step with its sound and freeze holds still, silent and the right length; a range whose download was cut off is refused, not joined (synthetic cases offline, the reported YouTube clips with network)",
  needs: [],
  async run(ctx) {
    const cases = JSON.parse(await fs.readFile(path.join(ctx.fixtures("av-sync"), "cases.json"), "utf8")) as { cases: Case[] };
    const out: CaseResult[] = [];
    for (const c of [SYNTHETIC, SYNTHETIC_FREEZE, ...cases.cases]) {
      try {
        out.push(await runCase(ctx, c));
      } catch (err) {
        out.push({ id: c.id, pass: false, notes: (err as Error).message.slice(0, 300) });
      }
    }
    for (const c of RANGE_CASES) {
      try {
        out.push(await runRangeCase(ctx, c));
      } catch (err) {
        out.push({ id: c.id, pass: false, notes: (err as Error).message.slice(0, 300) });
      }
    }
    return out;
  },
  summarize(results) {
    // the range cases render no clip: each is its own pass or fail in the baseline
    const ran = results.filter((r) => !r.skipped && !r.id.startsWith("range-"));
    const passed = ran.filter((r) => r.pass).length;
    const worst = (k: string) => Math.max(0, ...ran.map((r) => Number(r.metrics?.[k] ?? 0)));
    return {
      inSync: { value: ran.length ? passed / ran.length : 1, better: "higher", ratio: { k: passed, n: ran.length } },
      worstLengthGapSec: { value: worst("lengthGapSec"), better: "lower", tolerance: 0.02 },
      worstSyncErrSec: { value: worst("syncErrSec"), better: "lower", tolerance: 0.02 },
    };
  },
};
