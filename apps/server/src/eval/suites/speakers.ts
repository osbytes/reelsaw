/**
 * speakers: active speaker detection on real two-person footage with known talkers.
 * Agreement = fraction of the labelled time where the speaker the render follows matches the truth (unlabelled
 * stretches, e.g. uncertain hand-overs, are not scored). A case with `expectUnsure` (more than two
 * people in the shot) passes only when the detector declines to answer (no runs). With `expectPlan`, what
 * the render makes of the section (`speakerPlan`: one talker's face crop, turns, or the split kept) must match
 * too: a bystander who never talks (a drummer behind a stand-up) must not keep a split.
 *
 * `kind: "follow"` cases run a forced face crop ("Follow speaker") over a real range the way a render does
 * (`followShots`: faces sampled, the range cut at its labelled scene cuts, active speaker detection per shot,
 * `followTalker`) and score the crop it produces against hand-labelled talkers (`talker`: who is talking where,
 * as the x of their face):
 *  - onTalker: share of the labelled time whose crop centre is within TALKER_TOL of the talker's face;
 *  - switchesPerMin: how often the crop moves to another target inside a shot (a move over SWITCH_DX within
 *    1 s, or a change of layout, more than 0.5 s from a scene cut), per minute of range;
 *  - snaps: such moves made in one 0.1 s step (a jump, not a pan).
 */
import fs from "node:fs/promises";
import path from "node:path";
import { loadFaceDetector } from "../../vision/faces.js";
import { loadVad, VAD_SR } from "../../audio/vad.js";
import {
  activeSpeakers,
  speechAt,
  speakerPlan,
  readsTalker,
  shotSeatPaths,
  followTalker,
  FACE_SWITCH_SEC,
  type SpeakerPlan,
  type SpeakerTimeline,
} from "../../pipeline/speaker.js";
import { dropStaticFaces, resolveSegments, sampleFaces, type LayoutConfig, type ResolvedSegment } from "../../pipeline/layout.js";
import type { FaceDetector } from "../../vision/faces.js";
import { loadAsdModel, type AsdModel } from "../../vision/asd.js";
import { materialize, MediaDriftError, type CaseResult, type MediaSource, type Suite } from "../framework.js";

interface FollowCase {
  kind: "follow";
  id: string;
  note?: string;
  source: MediaSource;
  /** seconds inside the materialised media */
  segment: [number, number];
  /** scene cuts inside the segment, seconds from its start (from the project's scenes step) */
  sceneCuts: number[];
  /** who is talking where: x (0..1 of the source width) of the talker's face; unlabelled time (hand-overs) is not scored */
  talker: Array<{ start: number; end: number; x: number }>;
  minOnTalker: number;
  maxSwitchesPerMin: number;
  maxSnaps: number;
}

/** A crop centre this close to the talker's face keeps them well inside a 9:16 crop of a 16:9 source (half its width is 0.16). */
const TALKER_TOL = 0.12;
const SWITCH_DX = 0.12;

interface Spec {
  cases: Array<FollowCase | TwoSeatCase>;
}

type TwoSeatCase = {
  kind?: undefined;
  id: string;
  source: MediaSource;
  segment: [number, number];
  speakers: [number, number];
  truth: Array<{ start: number; end: number; who: 0 | 1 }>;
  minAgreement: number;
  expectUnsure?: boolean;
  expectPlan?: SpeakerPlan["kind"];
};

export const speakersSuite: Suite = {
  name: "speakers",
  description:
    'active speaker detection (LR-ASD audio-visual model; the mouth-motion × audio synchrony fallback with --set ASD_MODEL=false) vs known talkers, incl. a drinking listener and a silent drummer behind a stand-up, and what the render makes of each section (one talker\'s face crop, turns, or the split kept); `follow` cases run "Follow speaker" shot by shot over a real range and score time on the talker, target switches per minute and snaps',
  needs: ["media"],
  async run(ctx) {
    const cfg = ctx.config();
    const spec = JSON.parse(await fs.readFile(path.join(ctx.fixtures("speakers"), "cases.json"), "utf8")) as Spec;
    let faces, vad;
    let asd: AsdModel | null = null;
    try {
      faces = await loadFaceDetector(cfg.FACE_MODEL_PATH);
      vad = await loadVad(cfg.VAD_MODEL_PATH);
      if (cfg.ASD_MODEL) asd = await loadAsdModel(cfg.ASD_MODEL_DIR);
    } catch (err) {
      return [{ id: "(models)", pass: false, skipped: `models unavailable: ${(err as Error).message.slice(0, 100)}` }];
    }
    const out: CaseResult[] = [];
    try {
      for (const c of spec.cases) {
        let media: string;
        try {
          media = await materialize(ctx, { ...c.source, strictSha: true }); // speaking turns are sub-second labels
        } catch (err) {
          out.push(
            err instanceof MediaDriftError
              ? { id: c.id, pass: false, notes: (err as Error).message }
              : { id: c.id, pass: false, skipped: (err as Error).message },
          );
          continue;
        }
        const [s0, s1] = c.segment;
        if (c.kind === "follow") {
          out.push(await judgeFollow(c, { faces, vad, asd, ffmpeg: cfg.FFMPEG_PATH, ffprobe: cfg.FFPROBE_PATH, exec: ctx.exec, config: cfg }, media));
          continue;
        }
        const raw = await ctx.exec(cfg.FFMPEG_PATH, [
          "-hide_banner",
          "-loglevel",
          "error",
          "-ss",
          String(s0),
          "-t",
          String(s1 - s0),
          "-i",
          media,
          "-vn",
          "-ac",
          "1",
          "-ar",
          String(VAD_SR),
          "-f",
          "f32le",
          "pipe:1",
        ]);
        const pcm = new Float32Array(raw.buffer, raw.byteOffset, Math.floor(raw.byteLength / 4));
        const probs = await vad.probabilities(pcm);
        const t0 = Date.now();
        const [srcW, srcH] = (
          await ctx.exec(cfg.FFPROBE_PATH, ["-v", "error", "-select_streams", "v:0", "-show_entries", "stream=width,height", "-of", "csv=p=0", media])
        )
          .toString()
          .trim()
          .split(",")
          .map(Number);
        const tl = await activeSpeakers({ faces, ffmpegPath: cfg.FFMPEG_PATH, threads: 2, asd }, media, s0, s1 - s0, c.speakers, speechAt(probs, 0), pcm, {
          srcAspect: srcW! / srcH!,
        });
        const ms = Date.now() - t0;
        // agreement over 0.1 s steps, with whom the render follows: one talker for the whole section, else the turns
        const plan = speakerPlan(tl);
        const shown = plan.kind === "solo" ? [{ start: 0, end: s1 - s0, who: plan.who }] : tl.runs;
        let agree = 0;
        let total = 0;
        for (let t = 0; t < s1 - s0; t += 0.1) {
          const truth = c.truth.find((r) => t >= r.start && t < r.end);
          if (!truth) continue;
          const got = shown.find((r) => t >= r.start && t < r.end);
          total++;
          if (got?.who === truth.who) agree++;
        }
        const agreement = total ? agree / total : 0;
        const unsure = tl.runs.length === 0;
        out.push({
          id: c.id,
          pass: (c.expectUnsure ? unsure : agreement >= c.minAgreement) && (!c.expectPlan || plan.kind === c.expectPlan),
          metrics: {
            agreement: Number(agreement.toFixed(2)),
            confidence: tl.confidence,
            switches: Math.max(0, tl.runs.length - 1),
            unsure: unsure ? 1 : 0,
            ms,
          },
          notes:
            `talk ${tl.talk[0]}/${tl.talk[1]}${tl.check ? ` (heuristic ${tl.check.talk[0]}/${tl.check.talk[1]})` : ""} → ${plan.kind}${c.expectPlan && plan.kind !== c.expectPlan ? ` (expected ${c.expectPlan})` : ""}; ` +
            (tl.fallback ? `model failed (${tl.fallback}), heuristic: ` : "") +
            (unsure ? "unsure (no runs)" : tl.runs.map((r) => `${r.who === 0 ? "A" : "B"} ${r.start}-${r.end}`).join(", ")),
        });
      }
    } finally {
      await faces.release();
      await vad.release();
      await asd?.release();
    }
    return out;
  },
};

type FollowDeps = {
  faces: FaceDetector;
  vad: Awaited<ReturnType<typeof loadVad>>;
  asd: AsdModel | null;
  ffmpeg: string;
  ffprobe: string;
  exec: (cmd: string, args: string[]) => Promise<Buffer>;
  config: Omit<LayoutConfig, "srcAspect">;
};

/** The render's "Follow speaker" path over one range: active speaker detection per shot, then `followTalker`. */
async function followShots(
  segments: ResolvedSegment[],
  d: FollowDeps,
  media: string,
  s0: number,
  pcm: Float32Array,
  probs: Float32Array,
  srcAspect: number,
): Promise<ResolvedSegment[]> {
  const reads = new Map<ResolvedSegment, SpeakerTimeline>();
  for (const sg of segments) {
    if (!readsTalker(sg)) continue;
    const tl = await activeSpeakers(
      { faces: d.faces, ffmpegPath: d.ffmpeg, threads: 2, asd: d.asd },
      media,
      s0 + sg.start,
      sg.end - sg.start,
      shotSeatPaths(sg),
      speechAt(probs, sg.start),
      pcm.subarray(Math.round(sg.start * VAD_SR), Math.round(sg.end * VAD_SR)),
      { srcAspect, switchSec: FACE_SWITCH_SEC },
    );
    reads.set(sg, tl);
  }
  return followTalker(segments, reads);
}

/** x of the crop centre at `t` (segment-relative), or null when the section shows the whole frame. */
function cropAt(segments: ResolvedSegment[], t: number): number | null {
  const sg = segments.find((s) => t >= s.start && t < s.end) ?? segments.at(-1);
  if (sg?.decision.layout !== "face") return null;
  let prev: { t: number; x: number } | undefined;
  for (const p of sg.decision.track) {
    if (p.t >= t) return prev && p.t > prev.t ? prev.x + ((p.x - prev.x) * (t - prev.t)) / (p.t - prev.t) : p.x;
    prev = p;
  }
  return prev?.x ?? null;
}

async function judgeFollow(c: FollowCase, d: FollowDeps, media: string): Promise<CaseResult> {
  const [s0, s1] = c.segment;
  const dur = s1 - s0;
  const raw = await d.exec(d.ffmpeg, [
    "-hide_banner",
    "-loglevel",
    "error",
    "-ss",
    String(s0),
    "-t",
    String(dur),
    "-i",
    media,
    "-vn",
    "-ac",
    "1",
    "-ar",
    String(VAD_SR),
    "-f",
    "f32le",
    "pipe:1",
  ]);
  const pcm = new Float32Array(raw.buffer, raw.byteOffset, Math.floor(raw.byteLength / 4));
  const probs = await d.vad.probabilities(pcm);
  const [srcW, srcH] = (await d.exec(d.ffprobe, ["-v", "error", "-select_streams", "v:0", "-show_entries", "stream=width,height", "-of", "csv=p=0", media]))
    .toString()
    .trim()
    .split(",")
    .map(Number);
  const srcAspect = (srcW ?? 16) / (srcH ?? 9);
  const t0 = Date.now();
  const sampled = await sampleFaces(d.faces, { ffmpegPath: d.ffmpeg, threads: 2, source: media, startSec: s0, durationSec: dur, sampleFps: 4, srcAspect });
  const samples = dropStaticFaces(sampled).samples;
  const resolved = resolveSegments([{ start: 0, end: dur, mode: "face", manual: true }], samples, { ...d.config, srcAspect }, c.sceneCuts, true);
  const segs = await followShots(resolved, d, media, s0, pcm, probs, srcAspect);
  const ms = Date.now() - t0;
  const nearCut = (a: number, b: number) => c.sceneCuts.some((cut) => cut >= a && cut <= b);
  let on = 0;
  let labelled = 0;
  let switches = 0;
  let snaps = 0;
  let moving = false;
  const step = 0.1;
  for (let t = 0; t + step < dur; t += step) {
    const x = cropAt(segs, t);
    const truth = c.talker.find((r) => t >= r.start && t < r.end);
    if (truth) {
      labelled++;
      if (x !== null && Math.abs(x - truth.x) <= TALKER_TOL) on++;
    }
    const later = cropAt(segs, Math.min(dur - step, t + 1));
    const moved = !nearCut(t - 0.5, t + 1.5) && ((x === null) !== (later === null) || (x !== null && later !== null && Math.abs(later - x) > SWITCH_DX));
    if (moved && !moving) switches++;
    moving = moved;
    const next = cropAt(segs, t + step);
    if (x !== null && next !== null && Math.abs(next - x) > SWITCH_DX && !nearCut(t - 0.3, t + step + 0.3)) snaps++;
  }
  const onTalker = labelled ? on / labelled : 0;
  const perMin = (switches * 60) / dur;
  return {
    id: c.id,
    pass: onTalker >= c.minOnTalker && perMin <= c.maxSwitchesPerMin && snaps <= c.maxSnaps,
    metrics: { onTalker: Number(onTalker.toFixed(2)), switchesPerMin: Number(perMin.toFixed(1)), snaps, ms },
    notes: segs
      .map(
        (sg) =>
          `${sg.start.toFixed(1)}-${sg.end.toFixed(1)} ${sg.decision.layout}${sg.decision.layout === "face" ? `@${(cropAt([sg], sg.start) ?? 0).toFixed(2)}` : ""}`,
      )
      .join(", "),
  };
}
