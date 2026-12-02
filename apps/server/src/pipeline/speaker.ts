/**
 * Active speaker detection: who of the people in a shot is talking, when. A split has two seats (speaker A and
 * B); a forced face crop ("Follow speaker") has everyone in the shot (`shotSeats`, up to four).
 *
 * Primary signal: LR-ASD (vision/asd.ts), a learned audio-visual model that scores, per 25 fps frame,
 * whether a face's mouth is producing the speech heard (it was trained on AVA-ActiveSpeaker, where
 * listeners laugh, nod and drink). Each seat's face is cropped from its smoothed box, scored against the
 * segment's MFCCs, and during speech the seat whose face clearly speaks leads. A visible face that clearly
 * is not speaking while someone talks hands the turn to the other seat, which is how an off-camera
 * interviewer (a seat with no face) gets attributed.
 *
 * Fallback when the model is not loaded or fails: audio-visual synchrony. A talking mouth moves in time
 * with the syllables (the loudness envelope rises and falls ~4-6×/s with the jaw); a mouth that is drinking,
 * chewing or smiling moves without that rhythm. Per frame (10 fps) mouth-region motion is correlated with
 * the audio envelope over a sliding ±1.5 s window and the clearly better correlated face leads. (A first
 * version compared raw mouth motion during speech and followed a speaker who was drinking.)
 *
 * Both share the rest: the leader must lead for 0.6 s to take the turn (a nod or a laugh isn't a turn),
 * otherwise the previous speaker holds, and runs shorter than `minShot` fold into their neighbours.
 *
 * What the render makes of the result is `speakerPlan`: one talker's face crop for the whole section when one
 * seat does nearly all the clearly led talking (a second face that never talks is a bystander, not a reason
 * to split), a crop per turn when the turns are clear, else the split.
 *
 * A forced face crop goes shot by shot (`followTalker`): the talker, else the talker of a neighbouring shot
 * found again by their looks (`lookSimilarity`), else the lead seat when it dominates, else the whole shot. Its
 * turns need FACE_SWITCH_SEC to switch and the crop eases between people (`talkerTrack`).
 *
 * Contract: the seats are where the caller found people. When another face of comparable size persists
 * unmatched to any seat (posters and photos excluded), who is talking is ambiguous, so the result is
 * "unsure" (no runs, confidence 0) and the caller keeps its default framing instead of guessing wrong.
 */
import { spawn } from "node:child_process";
import type { FaceDetector, FaceBox } from "../vision/faces.js";
import { ASD_CROP, ASD_FPS, faceCrop, type AsdModel } from "../vision/asd.js";
import { mfcc as mfccOf } from "../audio/mfcc.js";
import { decodeThreadArgs, rgbFramesToPipe, seekVideoArgs } from "../media.js";
import { VAD_FRAME_SEC, VAD_SR } from "../audio/vad.js";
import { cleanAdjust, dropStaticFaces, trackCenter, withoutPrints, type LayoutDecision, type ResolvedSegment, type Seat } from "./layout.js";

export interface SpeakerRun {
  start: number;
  end: number;
  /** the seat talking, an index into the seats passed in (a split's 0 = speaker A, `track`; 1 = speaker B, `track2`) */
  who: number;
}

/**
 * Where a seat sits: a fixed x (a split's speaker), or a face's path over the section's own clock (t = 0 at its
 * start), for a person who moves (a comic pacing the stage). Normalized x.
 */
type SeatPath = number | Array<{ t: number; x: number }>;

export interface SpeakerTimeline {
  runs: SpeakerRun[];
  /** fraction of speech frames where one speaker clearly led */
  confidence: number;
  /** per seat: fraction of speech frames that seat clearly led; all 0 when unsure (too short, another person) */
  talk: number[];
  frames: number;
  /** fraction of the frames with speech */
  speech?: number;
  /** per seat: what the person looks like below the face (`lookOf`), to find them again in another shot; null when not seen */
  looks?: Array<number[] | null>;
  /** which detector produced the runs: the learned model, or the synchrony heuristic */
  method: "model" | "heuristic";
  /** why the model was not used when one was loaded (it failed on this segment) */
  fallback?: string;
  /** the synchrony heuristic's reading of the same section, taken when the model's was ambiguous (`speakerPlan`) */
  check?: Pick<SpeakerTimeline, "talk" | "confidence" | "method">;
}

export interface SpeakerOptions {
  minShot?: number;
  /** source width / height, so face crops keep their proportions (default 16:9) */
  srcAspect?: number;
  /** heuristic: frames per second, correlation margin, correlation window (s) */
  fps?: number;
  margin?: number;
  window?: number;
  /** model: logit lead one face needs over the other when both are visible */
  scoreMargin?: number;
  /** how long a new leader must lead to take the turn (0.6 s; a forced face crop waits FACE_SWITCH_SEC) */
  switchSec?: number;
}

/** `threads`: the decoder's, from a CPU lease (SAMPLE_CPU) */
type Deps = { faces: FaceDetector; ffmpegPath: string; threads: number; signal?: AbortSignal; asd?: AsdModel | null };

export async function activeSpeakers(
  deps: Deps,
  source: string,
  /** absolute source seconds */
  start: number,
  duration: number,
  /** where each seat sits: a split's speaker A and B, or the people of one shot under a forced face crop */
  speakers: SeatPath[],
  /** speech probability per VAD frame, for the same range (clip audio sliced to this segment) */
  speechProb: (t: number) => number,
  /** the segment's audio: 16 kHz mono, starting at `start` */
  audio: Float32Array,
  opts: SpeakerOptions = {},
): Promise<SpeakerTimeline> {
  if (deps.asd) {
    let tl: SpeakerTimeline;
    try {
      tl = await modelSpeakers(deps, deps.asd, source, start, duration, speakers, speechProb, audio, opts);
    } catch (err) {
      if (deps.signal?.aborted) throw err;
      const tl = await heuristicSpeakers(deps, source, start, duration, speakers, speechProb, audio, opts);
      return { ...tl, fallback: (err as Error).message.slice(0, 200) };
    }
    // both seats led some speech but neither the turns nor one talker are clear: ask the synchrony heuristic,
    // an independent detector, whether one of them is a bystander (`speakerPlan` takes it only if it agrees)
    if (speakerPlan(tl).kind === "split" && tl.runs.length) {
      try {
        const h = await heuristicSpeakers(deps, source, start, duration, speakers, speechProb, audio, opts);
        tl = { ...tl, check: { talk: h.talk, confidence: h.confidence, method: h.method } };
      } catch (err) {
        if (deps.signal?.aborted) throw err;
      }
    }
    return tl;
  }
  return heuristicSpeakers(deps, source, start, duration, speakers, speechProb, audio, opts);
}

// ---------- shared: decoding, seats, the third-face check, turn following ----------

/** Decode size keeping the source's proportions, 480 px tall: the detector and the face crops read the same frame (YuNet takes any size). */
function decodeSize(srcAspect = 16 / 9) {
  const h = 480;
  return { w: Math.max(2, 2 * Math.round((h * srcAspect) / 2)), h };
}

async function decodeFrames(
  deps: Deps,
  source: string,
  start: number,
  duration: number,
  fps: number,
  w: number,
  h: number,
  onFrame: (rgb: Uint8Array, f: number) => Promise<void>,
) {
  const ff = spawn(
    deps.ffmpegPath,
    [
      "-hide_banner",
      "-loglevel",
      "error",
      "-nostdin",
      ...decodeThreadArgs(deps.threads),
      ...seekVideoArgs(start, duration),
      "-i",
      source,
      "-vf",
      `fps=${fps},scale=${w}:${h}`,
      ...rgbFramesToPipe,
    ],
    { signal: deps.signal, stdio: ["ignore", "pipe", "ignore"] },
  );
  const frameBytes = w * h * 3;
  let buf = Buffer.alloc(0);
  let f = 0;
  for await (const chunk of ff.stdout) {
    buf = Buffer.concat([buf, chunk as Buffer]);
    while (buf.length >= frameBytes) {
      const rgb = new Uint8Array(buf.subarray(0, frameBytes));
      buf = buf.subarray(frameBytes);
      await onFrame(rgb, f++);
    }
  }
}

/** 16×16 grayscale thumbnail of a face box, to tell a printed face (never changes) from a still person (blinks, breathes, shifts). */
function boxThumb(rgb: Uint8Array, w: number, h: number, b: FaceBox): Uint8Array {
  const out = new Uint8Array(256);
  for (let y = 0; y < 16; y++)
    for (let x = 0; x < 16; x++) {
      const sx = Math.min(w - 1, Math.max(0, Math.floor((b.x1 + ((x + 0.5) / 16) * (b.x2 - b.x1)) * w)));
      const sy = Math.min(h - 1, Math.max(0, Math.floor((b.y1 + ((y + 0.5) / 16) * (b.y2 - b.y1)) * h)));
      const i = (sy * w + sx) * 3;
      out[y * 16 + x] = (rgb[i]! * 77 + rgb[i + 1]! * 150 + rgb[i + 2]! * 29) >> 8;
    }
  return out;
}

/** A seat's x at section time `t` (its path interpolated, held at the ends). */
function seatX(seat: SeatPath, t: number): number {
  if (typeof seat === "number") return seat;
  let prev: { t: number; x: number } | undefined;
  for (const b of seat) {
    if (t <= b.t) return !prev || b.t - prev.t < 1e-6 ? b.x : prev.x + ((b.x - prev.x) * (t - prev.t)) / (b.t - prev.t);
    prev = b;
  }
  return prev?.x ?? 0.5;
}

/** How far a box may sit from a seat and still be that seat: a third of the closest seats' separation, between 0.04 and 0.12. */
function seatTolerance(speakers: SeatPath[]): number {
  const xs = speakers.map((s) => (typeof s === "number" ? s : (s[Math.floor(s.length / 2)]?.x ?? 0.5))).sort((a, b) => a - b);
  const gap = Math.min(Number.POSITIVE_INFINITY, ...xs.slice(1).map((x, i) => x - (xs[i] ?? x)));
  return Math.min(0.12, Math.max(0.04, gap / 3));
}

/**
 * A box belongs to a seat when its centre is within `seatTolerance` of where the seat sits at that moment and it
 * is at least half the height of the frame's largest face: a passer-by far behind a speaker, or behind the empty
 * seat of an off-camera interviewer, is not that speaker (YuNet finds such small faces). Nearest pairs first, so
 * no box is two seats.
 */
function seatBoxes(boxes: FaceBox[], speakers: SeatPath[], t: number, tol = seatTolerance(speakers)): Array<FaceBox | null> {
  const largest = Math.max(0, ...boxes.map((b) => b.y2 - b.y1));
  const near = boxes.filter((b) => b.y2 - b.y1 >= 0.5 * largest);
  const pairs = speakers
    .flatMap((s, who) => near.map((bx) => ({ who, bx, d: Math.abs((bx.x1 + bx.x2) / 2 - seatX(s, t)) })))
    .filter((p) => p.d < tol)
    .sort((p, q) => p.d - q.d);
  const out: Array<FaceBox | null> = speakers.map(() => null);
  const used = new Set<FaceBox>();
  for (const p of pairs) {
    if (out[p.who] || used.has(p.bx)) continue;
    out[p.who] = p.bx;
    used.add(p.bx);
  }
  return out;
}

/**
 * What a person looks like below the face, to recognise them in another shot of the same show (the comic's
 * white shirt in the close-up and in the wide shot): a 4×4×4 RGB histogram of the torso (from just under the
 * chin to 1.6 face heights down, 1.6 face widths across), summed over the frames the seat is seen in.
 * Clothes keep their colours across the cameras of one show; faces are too small in a wide shot to compare.
 */
function addLook(hist: Float64Array, rgb: Uint8Array, w: number, h: number, b: FaceBox) {
  const fw = b.x2 - b.x1;
  const fh = b.y2 - b.y1;
  const cx = (b.x1 + b.x2) / 2;
  const x1 = Math.max(0, Math.floor((cx - 0.8 * fw) * w));
  const x2 = Math.min(w, Math.ceil((cx + 0.8 * fw) * w));
  const y1 = Math.max(0, Math.floor((b.y2 + 0.1 * fh) * h));
  const y2 = Math.min(h, Math.ceil((b.y2 + 1.6 * fh) * h));
  if (y2 - y1 < 0.3 * fh * h || x2 <= x1) return; // the face sits at the bottom edge: no torso in the frame
  const step = Math.max(1, Math.floor(Math.min(x2 - x1, y2 - y1) / 24));
  for (let y = y1; y < y2; y += step)
    for (let x = x1; x < x2; x += step) {
      const i = (y * w + x) * 3;
      const bin = (((rgb[i] ?? 0) >> 6) << 4) | (((rgb[i + 1] ?? 0) >> 6) << 2) | ((rgb[i + 2] ?? 0) >> 6);
      hist[bin] = (hist[bin] ?? 0) + 1;
    }
}

function finishLook(hist: Float64Array): number[] | null {
  const sum = hist.reduce((a, b) => a + b, 0);
  return sum >= 200 ? Array.from(hist, (v) => Number((v / sum).toFixed(4))) : null;
}

/** How alike two looks are: histogram intersection, 1 for the same colours in the same shares, 0 for none in common. */
function lookSimilarity(a: number[], b: number[]): number {
  return a.reduce((s, v, i) => s + Math.min(v, b[i] ?? 0), 0);
}

type Detections = { t: number; boxes: FaceBox[]; thumbs: Uint8Array[] };

/**
 * Of the boxes `dropStaticFaces` called static, the ones whose 16×16 thumbnail still changes: over 1 s a
 * still person's face changes by a median of ~9 grey levels per pixel (blinks, breathing, small shifts), a
 * printed face by ~2 (compression noise). Measured on the speakers eval: a still, silent co-host vs a sign
 * on the wall. Clusters are the static boxes grouped by centre (within 0.05, as dropStaticFaces groups them).
 */
function liveStaticFaces(samples: Detections[], isStatic: Set<FaceBox>): Set<FaceBox> {
  type Cluster = { x: number; y: number; seen: Array<{ t: number; b: FaceBox; th: Uint8Array }> };
  const clusters: Cluster[] = [];
  for (const s of samples)
    s.boxes.forEach((b, k) => {
      if (!isStatic.has(b)) return;
      const cx = (b.x1 + b.x2) / 2;
      const cy = (b.y1 + b.y2) / 2;
      let c = clusters.find((q) => Math.abs(q.x - cx) < 0.05 && Math.abs(q.y - cy) < 0.05);
      if (!c) clusters.push((c = { x: cx, y: cy, seen: [] }));
      c.seen.push({ t: s.t, b, th: s.thumbs[k]! });
    });
  const alive = new Set<FaceBox>();
  for (const c of clusters) {
    const diffs: number[] = [];
    for (let i = 0, j = 0; i < c.seen.length; i++) {
      while (j < c.seen.length && c.seen[j]!.t < c.seen[i]!.t + 1) j++;
      if (j >= c.seen.length) break;
      let d = 0;
      for (let p = 0; p < 256; p++) d += Math.abs(c.seen[i]!.th[p]! - c.seen[j]!.th[p]!);
      diffs.push(d / 256);
    }
    diffs.sort((a, b) => a - b);
    if (diffs.length && diffs[Math.floor(diffs.length / 2)]! >= LIVE_CHANGE) for (const x of c.seen) alive.add(x.b);
  }
  return alive;
}

const LIVE_CHANGE = 5; // grey levels per pixel over 1 s; between a printed face (~2) and a still person (~9)

/**
 * True when a face about as big as the seats' own, unmatched to any seat, is in at least 30% of the frames
 * (a third person beside a split's two). Printed faces (posters, photos, a sign the detector takes for a face)
 * do not count: they never move and never change; a person sitting still does change.
 */
function thirdPersonPresent(samples: Detections[], speakers: SeatPath[]): boolean {
  if (!samples.length) return false;
  const moving = dropStaticFaces(samples.map((s) => ({ t: s.t, boxes: s.boxes, box: s.boxes[0] ?? null }))).samples;
  // a still person looks static to the box test; keep the "static" faces whose appearance still changes
  const isStatic = new Set(samples.flatMap((s, i) => s.boxes.filter((b) => !moving[i]!.boxes.includes(b))));
  const alive = liveStaticFaces(samples, isStatic);
  const tol = seatTolerance(speakers);
  let third = 0;
  for (const [i, m] of moving.entries()) {
    const s = { boxes: [...m.boxes, ...samples[i]!.boxes.filter((b) => alive.has(b))] };
    const matched = seatBoxes(s.boxes, speakers, samples[i]?.t ?? 0, tol).filter((b): b is FaceBox => !!b);
    const seatH = matched.length ? Math.min(...matched.map((m) => m.y2 - m.y1)) : 0;
    if (seatH > 0 && s.boxes.some((bx) => !matched.includes(bx) && bx.y2 - bx.y1 >= 0.6 * seatH)) third++;
  }
  return third >= 0.3 * samples.length;
}

/**
 * Turn following shared by both detectors: during speech, a leader (a seat, or -1 for no clear leader) per
 * frame; the leader takes the turn after leading for `switchSec` (0.6 s by default); runs shorter than
 * `minShot` fold into a neighbour.
 */
export function followTurns(
  leader: number[],
  speech: boolean[],
  fps: number,
  duration: number,
  minShot: number,
  initial: number,
  seats: number,
  switchSec = 0.6,
): { runs: SpeakerRun[]; confidence: number; talk: number[]; speech: number } {
  const n = leader.length;
  const who: number[] = [];
  let cur = initial;
  let speechFrames = 0;
  let clear = 0;
  const led = Array.from({ length: seats }, () => 0);
  let lead = 0;
  let leading = -1;
  const switchFrames = Math.round(switchSec * fps);
  for (let i = 0; i < n; i++) {
    if (speech[i]) {
      speechFrames++;
      const l = leader[i]!;
      if (l !== -1) {
        clear++;
        led[l] = (led[l] ?? 0) + 1;
      }
      if (l !== -1 && l !== cur) {
        // with three seats the challenger must be the same one all along
        lead = l === leading ? lead + 1 : 1;
        leading = l;
        if (lead >= switchFrames) {
          cur = l;
          lead = 0;
        }
      } else lead = 0;
    }
    who.push(cur);
  }
  let runs: SpeakerRun[] = [];
  for (let i = 0; i < n; i++) {
    const t = i / fps;
    const last = runs[runs.length - 1];
    if (last && last.who === who[i]) last.end = t + 1 / fps;
    else runs.push({ start: t, end: t + 1 / fps, who: who[i]! });
  }
  for (let changed = true; changed; ) {
    changed = false;
    for (let i = 0; i < runs.length; i++) {
      if (runs.length > 1 && runs[i]!.end - runs[i]!.start < minShot) {
        const into = i > 0 ? i - 1 : i + 1;
        runs[into]!.start = Math.min(runs[into]!.start, runs[i]!.start);
        runs[into]!.end = Math.max(runs[into]!.end, runs[i]!.end);
        runs.splice(i, 1);
        changed = true;
        break;
      }
    }
    const merged: SpeakerRun[] = [];
    for (const r of runs) {
      const last = merged[merged.length - 1];
      if (last && last.who === r.who) last.end = r.end;
      else merged.push({ ...r });
    }
    runs = merged;
  }
  runs[0]!.start = 0;
  runs[runs.length - 1]!.end = duration;
  const share = (k: number) => Number((speechFrames ? k / speechFrames : 0).toFixed(2));
  return {
    runs: runs.map((r) => ({ ...r, start: Number(r.start.toFixed(2)), end: Number(r.end.toFixed(2)) })),
    confidence: share(clear),
    talk: led.map(share),
    speech: Number((n ? speechFrames / n : 0).toFixed(2)),
  };
}

/** Evidence a single talker needs: this share of the section's speech frames clearly led by them... */
const SOLO_EVIDENCE = 0.2;
/**
 * ...and at least this many times the other seat's share: below a quarter of the talker's leads, the other
 * seat's are the detector's noise on someone who is not talking (a nod, a laugh, a dark face behind a drum
 * kit), not a second speaker. On the speakers eval the main speaker of a real conversation led at most 2.2×
 * the other (model 1.2-2.0×, the synchrony heuristic 2.2×); a bystander, 4.8× and more.
 */
const SOLO_LEAD = 4;
/** Turn following is trusted when this share of the speech frames had a clear leader. */
const TURN_CONFIDENCE = 0.5;

export type SpeakerPlan =
  /** one person does (nearly) all the talking: one steady face crop on them for the whole section */
  | { kind: "solo"; who: number; reason: string }
  /** both speak and the turns are clear: a face crop that follows whoever is talking */
  | { kind: "turns"; runs: SpeakerRun[]; reason: string }
  /** both speak but the turns are not clear, or the detector is unsure: keep the split */
  | { kind: "split"; reason: string };

/** The seat that does (nearly) all the clearly led talking by one detector's reading (`SOLO_LEAD` times the next seat's share), if any. */
function soloSeat(r: Pick<SpeakerTimeline, "talk">): number | undefined {
  const order = r.talk.map((v, k) => ({ v, k })).sort((p, q) => q.v - p.v);
  const top = order[0];
  const next = order[1]?.v ?? 0;
  return top && top.v >= SOLO_EVIDENCE && top.v >= SOLO_LEAD * next ? top.k : undefined;
}

/**
 * What a two-person section becomes once active speaker detection has run. A split is for two people who
 * both talk: a second face that never speaks (a band member behind a stand-up, a listener who only nods)
 * is a bystander, and the section follows the one talker for its whole length, even when the per-frame
 * leads are too sparse to follow turns (`confidence` under TURN_CONFIDENCE). When the model's reading is
 * ambiguous (both seats led some speech, turns unclear) the synchrony heuristic's reading (`check`) may call
 * one talker, but only the seat the model also favours. Unsure (no clear leads, a third person) keeps the
 * split, which shows both rather than guessing wrong.
 *
 * Measured on a Kill Tony stage shot (comic at the mic, holding it in front of the mouth; the drummer behind
 * them): the model gave the drummer 0.07-0.16 of the speech frames and the comic 0.23-0.30 (by encode and seat
 * position), the heuristic 0.03-0.13 and 0.48-0.62.
 */
export function speakerPlan(tl: Pick<SpeakerTimeline, "runs" | "confidence" | "talk" | "method" | "check">): SpeakerPlan {
  const side = (w: number) => (tl.talk.length !== 2 ? `#${w + 1}` : w === 0 ? "left" : "right");
  const talk = `talk ${tl.talk.join("/")}, ${tl.method}`;
  const solo = soloSeat(tl);
  if (solo !== undefined) return { kind: "solo", who: solo, reason: `only the ${side(solo)} speaker talks (${talk})` };
  if (tl.confidence >= TURN_CONFIDENCE && tl.runs.length) {
    // the clear turns agree on one person all along: one crop, no cut
    const first = tl.runs[0];
    const only = first && tl.runs.every((r) => r.who === first.who) ? first.who : undefined;
    if (only !== undefined) return { kind: "solo", who: only, reason: `active speaker ${side(only)} (${talk}, confidence ${tl.confidence})` };
    return { kind: "turns", runs: tl.runs, reason: `${talk}, confidence ${tl.confidence}` };
  }
  const check = tl.check;
  const checked = check ? soloSeat(check) : undefined;
  if (check && checked !== undefined && tl.talk.every((v, k) => k === checked || (tl.talk[checked] ?? 0) > v))
    return {
      kind: "solo",
      who: checked,
      reason: `only the ${side(checked)} speaker talks (${talk}; ${check.method} talk ${check.talk.join("/")})`,
    };
  return { kind: "split", reason: tl.talk.every((v) => v === 0) ? "active speaker unsure" : `turns unclear (${talk}, confidence ${tl.confidence})` };
}

/**
 * Whether active speaker detection decides what an automatic split shows. A split forced in the editor (manual)
 * is left alone: the user asked for both people. A forced face crop asks per shot instead (`readsTalker`).
 */
export function asksWhoTalks(sg: ResolvedSegment): boolean {
  return sg.decision.layout === "split" && !sg.manual && !!sg.decision.track2?.length && sg.end - sg.start >= 3;
}

/**
 * A split as the render shows it under `plan`: one face crop on the talker for the whole section ("solo"), a
 * face crop per turn ("turns"), or the split kept ("split", its reason noting why). The face pieces keep the
 * section's adjustments (the tracks already carry them), so the editor can take them back out.
 */
export function followSpeakers<S extends ResolvedSegment>(sg: S, plan: SpeakerPlan): S[] {
  if (plan.kind === "split") return [{ ...sg, decision: { ...sg.decision, reason: `${sg.decision.reason}; ${plan.reason}` } }];
  const runs = plan.kind === "solo" ? [{ start: 0, end: sg.end - sg.start, who: plan.who }] : plan.runs;
  return runs.map((r) => {
    const why = plan.kind === "solo" ? plan.reason : `active speaker ${r.who === 0 ? "left" : "right"} (${plan.reason})`;
    return {
      ...sg,
      start: sg.start + r.start,
      end: sg.start + r.end,
      manual: false,
      decision: {
        ...sg.decision,
        layout: "face" as const,
        track: r.who === 0 ? sg.decision.track : (sg.decision.track2 ?? sg.decision.track),
        track2: undefined,
        faceSize: sg.decision.speakerSizes?.[r.who] ?? sg.decision.faceSize,
        reason: why,
      },
    };
  });
}

// ---------- a forced face crop ("Follow speaker"), shot by shot ----------

/** Within a shot, the crop moves to another person only after they clearly led the talk this long (a laugh, a heckle or a one-word reply is not a turn). */
export const FACE_SWITCH_SEC = 1.5;
/** A move to another person within one shot eases over this long (smoothstep), instead of jumping. */
export const EASE_SEC = 0.6;
/** Cross-shot continuity: a person in this shot is the talker of a neighbouring shot when their looks are at least this alike... */
const LOOK_MATCH = 0.55;
/** ...and this much more alike than anyone else in the shot. */
const LOOK_MARGIN = 0.1;
/** With nobody clearly talking, the lead seat keeps the crop only when it outweighs everyone else this many times (one person at the mic, the rest small or behind). */
const LEAD_DOMINANT = 2;
/** A lone face that leads under this share of the speech while speech fills at least REACTION_SPEECH of the shot is listening: a reaction shot. */
const REACTION_TALK = 0.05;
const REACTION_SPEECH = 0.3;

/**
 * Whether a shot of a forced face crop asks active speaker detection who talks: it has people (`seats`,
 * `forcedDecision`) and the user did not point or nudge the crop (`adjust`: they chose the person).
 */
export function readsTalker(sg: ResolvedSegment): boolean {
  return sg.decision.layout === "face" && !!sg.decision.seats?.length && !cleanAdjust(sg.adjust) && sg.end - sg.start >= 1;
}

/** A shot's seat paths on its own clock, for `activeSpeakers`. */
export function shotSeatPaths(sg: ResolvedSegment): SeatPath[] {
  return (sg.decision.seats ?? []).map((s) => s.path.map((p) => ({ t: Number((p.t - sg.start).toFixed(3)), x: p.x })));
}

type Point = LayoutDecision["track"][number];
function pointAt(track: LayoutDecision["track"], t: number): Point {
  const x = seatX(
    track.map((p) => ({ t: p.t, x: p.x })),
    t,
  );
  const y = seatX(
    track.map((p) => ({ t: p.t, x: p.y })),
    t,
  );
  return { t, x, y };
}

/**
 * One crop path through a shot's turns: each turn on its talker's track, and at a change of talker a pan that
 * eases from the one to the other over EASE_SEC (smoothstep), both people tracked while it moves. `runs` are on
 * the shot's clock, the tracks on the clip's.
 */
export function talkerTrack(seats: Seat[], runs: SpeakerRun[], start: number, end: number): LayoutDecision["track"] {
  const times = new Set<number>();
  for (const s of seats) for (const p of s.track) if (p.t >= start - 1e-6 && p.t <= end + 1e-6) times.add(p.t);
  times.add(start);
  for (const [i, r] of runs.entries()) {
    if (i === 0) continue;
    for (let k = 0; k <= 6; k++) times.add(Number((start + r.start + (EASE_SEC * k) / 6).toFixed(3)));
  }
  const smooth = (u: number) => u * u * (3 - 2 * u);
  const out: LayoutDecision["track"] = [];
  const trackOf = (who: number | undefined) => (who === undefined ? undefined : seats[who]?.track);
  for (const t of [...times].filter((t) => t <= end + 1e-6).sort((a, b) => a - b)) {
    const local = t - start;
    const found = runs.findIndex((r) => local < r.end);
    const i = found < 0 ? runs.length - 1 : found;
    const r = runs[i];
    const mine = trackOf(r?.who);
    if (!r || !mine) continue;
    const at = pointAt(mine, t);
    const into = local - r.start;
    const prev = trackOf(runs[i - 1]?.who);
    if (prev && into < EASE_SEC) {
      const from = pointAt(prev, t);
      const u = smooth(Math.max(0, into) / EASE_SEC);
      out.push({ t, x: Number((from.x + (at.x - from.x) * u).toFixed(4)), y: Number((from.y + (at.y - from.y) * u).toFixed(4)) });
    } else out.push({ t, x: Number(at.x.toFixed(4)), y: Number(at.y.toFixed(4)) });
  }
  return out;
}

/** Where a seat sits, as a percentage of the width, for reasons. */
const seatAt = (s: Seat) => `${Math.round(trackCenter(s.track).x * 100)}%`;

/**
 * What each shot of a forced face crop shows, from active speaker detection on that shot (`reads`, keyed by
 * segment; a shot without a reading keeps the lead seat `forcedDecision` gave it). In order:
 *  1. the talker active speaker detection names (`speakerPlan`: one talker, or clear turns, each turn held at
 *     least FACE_SWITCH_SEC and eased into, `talkerTrack`);
 *  2. unsure: the person who talks in a neighbouring shot, recognised by their looks (`lookSimilarity`, at least
 *     LOOK_MATCH and LOOK_MARGIN above anyone else here): the comic in the wide shot after their close-up;
 *  3. still unsure: the lead seat when it dominates the shot (LEAD_DOMINANT: one person at the mic, the rest small
 *     or behind), else the whole shot, steady (`fit`), not a crop on a bystander nearest the centre. A lone face
 *     that is not talking while someone is (a reaction shot) is shown whole too.
 * Neighbours are the closest shots on each side, in the same run of forced shots, that step 1 decided.
 */
export function followTalker<S extends ResolvedSegment>(segments: S[], reads: Map<S, SpeakerTimeline>): S[] {
  type Decided = { who: number; runs?: SpeakerRun[]; why: string };
  const decided = new Map<S, Decided>();
  for (const sg of segments) {
    const tl = reads.get(sg);
    if (!tl || !readsTalker(sg)) continue;
    const plan = speakerPlan(tl);
    const talker = plan.kind === "solo" ? sg.decision.seats?.[plan.who] : undefined;
    if (plan.kind === "solo" && talker) decided.set(sg, { who: plan.who, why: `${seatAt(talker)} talks (${plan.reason})` });
    else if (plan.kind === "turns" && plan.runs[0]) decided.set(sg, { who: plan.runs[0].who, runs: plan.runs, why: `turns (${plan.reason})` });
  }
  const talkerLook = (sg: S, side: "before" | "after") => {
    const d = decided.get(sg);
    const who = d?.runs ? (side === "before" ? d.runs.at(-1) : d.runs[0])?.who : d?.who;
    return who === undefined ? null : (reads.get(sg)?.looks?.[who] ?? null);
  };
  const neighbour = (i: number, dir: -1 | 1): S | undefined => {
    for (let j = i + dir, n = segments[j]; n; j += dir, n = segments[j]) {
      if (!readsTalker(n)) return undefined;
      if (decided.has(n)) return n;
    }
    return undefined;
  };
  const out: S[] = [];
  for (const [i, sg] of segments.entries()) {
    const seats = sg.decision.seats ?? [];
    const [lead, second] = seats;
    const tl = reads.get(sg);
    if (!lead || !tl || !readsTalker(sg)) {
      out.push(sg);
      continue;
    }
    const face = (who: number, why: string, track?: LayoutDecision["track"]): S => {
      const seat = seats[who] ?? lead;
      return { ...sg, decision: { ...sg.decision, layout: "face", track: track ?? seat.track, faceSize: seat.size, reason: `manual; ${why}` } };
    };
    const d = decided.get(sg);
    const runs = d?.runs;
    if (d && runs) {
      const time = seats.map((_, k) => runs.filter((r) => r.who === k).reduce((a, r) => a + r.end - r.start, 0));
      const main = time.indexOf(Math.max(...time));
      out.push(face(main, d.why, talkerTrack(seats, runs, sg.start, sg.end)));
      continue;
    }
    if (d) {
      out.push(face(d.who, d.why));
      continue;
    }
    // unsure: the talker of a neighbouring shot, by looks
    const unsure = speakerPlan(tl).reason;
    let best: { who: number; sim: number; margin: number; from: string } | undefined;
    for (const [dir, side, from] of [
      [-1, "before", "the shot before"],
      [1, "after", "the shot after"],
    ] as const) {
      const n = neighbour(i, dir);
      const look = n && talkerLook(n, side);
      if (!look) continue;
      const sims = seats.map((_, k) => {
        const mine = tl.looks?.[k];
        return mine ? lookSimilarity(mine, look) : 0;
      });
      const [top, next] = sims.map((v, k) => ({ v, k })).sort((p, q) => q.v - p.v);
      if (!top) continue;
      const margin = top.v - (next?.v ?? 0);
      if (top.v >= LOOK_MATCH && margin >= LOOK_MARGIN && (!best || top.v > best.sim)) best = { who: top.k, sim: top.v, margin, from };
    }
    if (best) {
      out.push(face(best.who, `${seatAt(seats[best.who] ?? lead)} is the person talking in ${best.from} (looks ${best.sim.toFixed(2)} alike; here ${unsure})`));
      continue;
    }
    const whole = (why: string): S => ({ ...sg, decision: { ...sg.decision, layout: "fit", reason: `manual; ${why}` } });
    if (!second) {
      const reaction = (tl.speech ?? 0) >= REACTION_SPEECH && (tl.talk[0] ?? 0) < REACTION_TALK && tl.frames > 0;
      out.push(reaction ? whole(`the one face here is not the one talking (${unsure}): the whole shot`) : face(0, `one face (${unsure})`));
      continue;
    }
    if (lead.weight >= LEAD_DOMINANT * second.weight) {
      out.push(face(0, `the face at ${seatAt(lead)} leads the stage (${unsure})`));
      continue;
    }
    out.push(whole(`no clear talker among ${seats.length} people (${unsure}): the whole shot`));
  }
  return out;
}

// ---------- the learned model ----------

const SMOOTH = 6; // ±frames of detections a crop's box is the median of (the reference median-filters its tracks)
/**
 * LR-ASD was trained on crops from S3FD boxes; YuNet's are tighter (5-15% shorter than UltraFace's on the same face,
 * and S3FD's run larger still). Scaling the half-size before cropping restores the framing the model knows. On the
 * speakers eval every factor from 1.2 to 1.5 passes all six cases and 1.0-1.1 loses the off-camera interviewer
 * (0.63-0.68); 1.35 is the middle.
 */
const BOX_TO_S3FD = 1.35;
const MIN_TRACK = 13; // shortest stretch of a face worth scoring (~0.5 s)

async function modelSpeakers(
  deps: Deps,
  asd: AsdModel,
  source: string,
  start: number,
  duration: number,
  speakers: SeatPath[],
  speechProb: (t: number) => number,
  audio: Float32Array,
  opts: SpeakerOptions,
): Promise<SpeakerTimeline> {
  const fps = ASD_FPS;
  const N = speakers.length;
  const tol = seatTolerance(speakers);
  // per seat: its box per frame (detection frames only), its face crop per frame, its look
  const seats = speakers.map(() => ({ box: [] as Array<FaceBox | null>, crop: [] as Array<Uint8Array | null>, hist: new Float64Array(64) }));
  const minShot = opts.minShot ?? 2.5; // editors rarely cut to someone for less; folds brief false turns
  const scoreMargin = opts.scoreMargin ?? 1;
  const { w, h } = decodeSize(opts.srcAspect);
  const px = ASD_CROP * ASD_CROP;
  // detections every other frame (the boxes are smoothed over ±SMOOTH frames anyway)
  const det: Array<FaceBox[] | null> = [];
  const thumbs: Array<Uint8Array[] | null> = [];
  const pending = new Map<number, Uint8Array>(); // frames waiting for the detections after them
  const tmp = new Float32Array(px);
  const cropFrame = (i: number) => {
    const rgb = pending.get(i)!;
    pending.delete(i);
    for (const st of seats) {
      const near: FaceBox[] = [];
      for (let j = Math.max(0, i - SMOOTH); j <= Math.min(det.length - 1, i + SMOOTH); j++) {
        const b = st.box[j];
        if (b) near.push(b);
      }
      if (!near.length) {
        st.crop[i] = null;
        continue;
      }
      const med = (xs: number[]) => xs.sort((a, b) => a - b)[Math.floor(xs.length / 2)]!;
      const cx = med(near.map((b) => ((b.x1 + b.x2) / 2) * w));
      const cy = med(near.map((b) => ((b.y1 + b.y2) / 2) * h));
      const bs = BOX_TO_S3FD * med(near.map((b) => Math.max((b.x2 - b.x1) * w, (b.y2 - b.y1) * h) / 2));
      faceCrop(rgb, w, h, cx, cy, bs, tmp);
      st.crop[i] = Uint8Array.from(tmp);
    }
  };
  await decodeFrames(deps, source, start, duration, fps, w, h, async (rgb, f) => {
    if (f % 2 === 0) {
      const boxes = withoutPrints(await deps.faces.detect(rgb, { w, h }));
      det[f] = boxes;
      thumbs[f] = boxes.map((b) => boxThumb(rgb, w, h, b));
      const seated = seatBoxes(boxes, speakers, f / fps, tol);
      for (const [who, st] of seats.entries()) {
        const b = seated[who] ?? null;
        st.box[f] = b;
        if (f % 4 === 0 && b) addLook(st.hist, rgb, w, h, b);
      }
    } else {
      det[f] = null;
      thumbs[f] = null;
      for (const st of seats) st.box[f] = null;
    }
    pending.set(f, rgb);
    const ready = f - SMOOTH;
    if (ready >= 0 && pending.has(ready)) cropFrame(ready);
  });
  for (const i of [...pending.keys()].sort((a, b) => a - b)) cropFrame(i);
  const n = det.length;
  const looks = seats.map((st) => finishLook(st.hist));
  const speech = Array.from({ length: n }, (_, i) => speechProb(i / fps) >= 0.5);
  const unsure = (): SpeakerTimeline => ({
    runs: [],
    confidence: 0,
    talk: speakers.map(() => 0),
    frames: n,
    method: "model",
    speech: speechShare(speech),
    looks,
  });
  if (n < fps) return unsure();
  const samples: Detections[] = det.flatMap((boxes, f) => (boxes ? [{ t: f / fps, boxes, thumbs: thumbs[f]! }] : []));
  if (thirdPersonPresent(samples, speakers)) return unsure(); // unsure, not wrong

  const feats = mfccOf(audio, VAD_SR).data;
  const scores: Float32Array[] = [];
  for (const st of seats) {
    const sc = new Float32Array(n).fill(Number.NaN);
    scores.push(sc);
    // score each unbroken stretch of this seat's face
    for (let i = 0; i < n; ) {
      const run: Uint8Array[] = [];
      for (let c = st.crop[i]; c; c = st.crop[i + run.length]) run.push(c);
      if (run.length >= MIN_TRACK) {
        const v = new Float32Array(run.length * px);
        run.forEach((c, k) => v.set(c, k * px));
        sc.set(await asd.score(v, feats.subarray(i * 4 * 13), run.length), i);
      }
      i += Math.max(1, run.length);
    }
  }
  const leader: number[] = [];
  for (let i = 0; i < n; i++) {
    const seen = scores.flatMap((sc, who) => (Number.isFinite(sc[i]) ? [{ who, v: sc[i] ?? 0 }] : [])).sort((p, q) => q.v - p.v);
    const [top, next] = seen;
    let l = -1;
    if (top && next) {
      // the face that clearly speaks: above the model's boundary and `scoreMargin` above every other visible face
      if (top.v > 0 && top.v - next.v >= scoreMargin) l = top.who;
    } else if (top) {
      // one face visible: on the model's own boundary it speaks (> 0), or it doesn't and, with two seats, the
      // voice is the other seat's (off camera, turned away); with more seats it is nobody's in particular.
      // Offset thresholds were tried on the eval and did no better.
      l = top.v > 0 ? top.who : N === 2 ? 1 - top.who : -1;
    }
    leader.push(l);
  }
  const firstClear = leader.find((l, i) => speech[i] && l !== -1);
  const turns = followTurns(leader, speech, fps, duration, minShot, firstClear ?? 0, N, opts.switchSec);
  return { ...turns, frames: n, method: "model", looks };
}

const speechShare = (speech: boolean[]) => Number((speech.length ? speech.filter(Boolean).length / speech.length : 0).toFixed(2));

// ---------- the synchrony heuristic (fallback) ----------

function regionDiff(cur: Uint8Array, prev: Uint8Array, w: number, h: number, x1n: number, x2n: number, y1n: number, y2n: number): number {
  const x1 = Math.max(0, Math.floor(x1n * w));
  const x2 = Math.min(w, Math.ceil(x2n * w));
  const y1 = Math.max(0, Math.floor(y1n * h));
  const y2 = Math.min(h, Math.ceil(y2n * h));
  let sum = 0;
  let n = 0;
  for (let y = y1; y < y2; y++)
    for (let x = x1; x < x2; x++) {
      sum += Math.abs(cur[y * w + x]! - prev[y * w + x]!);
      n++;
    }
  return n ? sum / n : 0;
}

/**
 * Mouth motion with head motion removed: lower face (mouth, jaw, a little below the chin) minus the
 * upper face (eyes, forehead). Nodding or turning moves both; talking moves the mouth far more.
 */
function mouthMotion(cur: Uint8Array, prev: Uint8Array, w: number, h: number, b: FaceBox): number {
  const fw = b.x2 - b.x1;
  const fh = b.y2 - b.y1;
  const mouth = regionDiff(cur, prev, w, h, b.x1 + fw * 0.15, b.x2 - fw * 0.15, b.y1 + fh * 0.55, b.y2 + fh * 0.1);
  const upper = regionDiff(cur, prev, w, h, b.x1 + fw * 0.15, b.x2 - fw * 0.15, b.y1 + fh * 0.1, b.y1 + fh * 0.45);
  return Math.max(0, mouth - upper);
}

async function heuristicSpeakers(
  deps: Deps,
  source: string,
  start: number,
  duration: number,
  speakers: SeatPath[],
  speechProb: (t: number) => number,
  audio: Float32Array,
  opts: SpeakerOptions,
): Promise<SpeakerTimeline> {
  const fps = opts.fps ?? 10;
  const N = speakers.length;
  const tol = seatTolerance(speakers);
  // per seat: mouth motion per frame, its look
  const seats = speakers.map(() => ({ act: [] as number[], hist: new Float64Array(64) }));
  const minShot = opts.minShot ?? 2.5;
  const margin = opts.margin ?? 0.12;
  const window = opts.window ?? 1.5;
  const { w, h } = decodeSize(opts.srcAspect);
  const samples: Detections[] = [];
  let prevGray: Uint8Array | null = null;
  await decodeFrames(deps, source, start, duration, fps, w, h, async (rgb, f) => {
    const g = new Uint8Array(w * h);
    for (let i = 0; i < w * h; i++) g[i] = (rgb[i * 3]! * 77 + rgb[i * 3 + 1]! * 150 + rgb[i * 3 + 2]! * 29) >> 8;
    const boxes = withoutPrints(await deps.faces.detect(rgb, { w, h }));
    samples.push({ t: f / fps, boxes, thumbs: boxes.map((b) => boxThumb(rgb, w, h, b)) });
    const seated = seatBoxes(boxes, speakers, f / fps, tol);
    for (const [who, st] of seats.entries()) {
      const b = seated[who];
      st.act.push(b && prevGray ? mouthMotion(g, prevGray, w, h, b) : Number.NaN);
      if (b && f % 2 === 0) addLook(st.hist, rgb, w, h, b);
    }
    prevGray = g;
  });
  const n = samples.length;
  const looks = seats.map((st) => finishLook(st.hist));
  const speech = samples.map((s) => speechProb(s.t) >= 0.5);
  const unsure = (): SpeakerTimeline => ({
    runs: [],
    confidence: 0,
    talk: speakers.map(() => 0),
    frames: n,
    method: "heuristic",
    speech: speechShare(speech),
    looks,
  });
  if (n < fps) return unsure();
  if (thirdPersonPresent(samples, speakers)) return unsure();
  const envelope = envelopeAt(audio, 0);
  const env = samples.map((s) => envelope(s.t));
  // motion change rate is what tracks syllables; use frame-to-frame motion as is (already a difference)
  const maxLag = Math.round(0.2 * fps); // jaw and sound are not perfectly simultaneous
  const corrLag = (series: number[], i: number, lag: number) => {
    const half = Math.round(window * fps);
    const xs: number[] = [];
    const ys: number[] = [];
    for (let j = Math.max(0, i - half); j <= Math.min(n - 1, i + half); j++) {
      const k = j + lag;
      if (k < 0 || k >= n || !Number.isFinite(series[j]!)) continue;
      xs.push(series[j]!);
      ys.push(env[k]!);
    }
    if (xs.length < fps) return Number.NaN;
    const mx = xs.reduce((p, q) => p + q, 0) / xs.length;
    const my = ys.reduce((p, q) => p + q, 0) / ys.length;
    let sxy = 0;
    let sxx = 0;
    let syy = 0;
    for (let k = 0; k < xs.length; k++) {
      sxy += (xs[k]! - mx) * (ys[k]! - my);
      sxx += (xs[k]! - mx) ** 2;
      syy += (ys[k]! - my) ** 2;
    }
    return sxx > 0 && syy > 0 ? sxy / Math.sqrt(sxx * syy) : Number.NaN;
  };
  const corrAt = (series: number[], i: number) => {
    let best = Number.NaN;
    for (let lag = -maxLag; lag <= maxLag; lag++) {
      const c = corrLag(series, i, lag);
      if (Number.isFinite(c) && !(c <= best)) best = c;
    }
    return best;
  };
  const corr = seats.map(({ act }) => act.map((_, i) => corrAt(act, i)));
  // start with whoever correlates better over the first seconds
  const early = corr.map((c) =>
    c
      .slice(0, fps * 3)
      .filter(Number.isFinite)
      .reduce((p, q) => p + q, 0),
  );
  const leader: number[] = [];
  for (let i = 0; i < n; i++) {
    // the clearly best correlated face: `margin` above every other (a face not seen counts as -1)
    const order = corr.map((c, who) => ({ who, v: Number.isFinite(c[i]) ? (c[i] ?? -1) : -1 })).sort((p, q) => q.v - p.v);
    const [top, next] = order;
    leader.push(top && top.v > 0.1 && top.v - (next?.v ?? -1) >= margin ? top.who : -1);
  }
  const turns = followTurns(leader, speech, fps, duration, minShot, early.indexOf(Math.max(...early)), N, opts.switchSec);
  return { ...turns, frames: n, method: "heuristic", looks };
}

/** speech probability lookup over a VAD probability array starting at `offset` seconds */
export function speechAt(probs: Float32Array, offset: number) {
  return (t: number) => {
    const i = Math.floor((t + offset) / VAD_FRAME_SEC);
    return i >= 0 && i < probs.length ? probs[i]! : 0;
  };
}

/** RMS loudness of 16 kHz PCM in a 100 ms window around (t + offset) seconds */
function envelopeAt(pcm: Float32Array, offset: number) {
  const SR = 16000;
  const half = Math.round(0.05 * SR);
  return (t: number) => {
    const c = Math.round((t + offset) * SR);
    let s = 0;
    let n = 0;
    for (let i = Math.max(0, c - half); i < Math.min(pcm.length, c + half); i++) {
      s += pcm[i]! * pcm[i]!;
      n++;
    }
    return n ? Math.sqrt(s / n) : 0;
  };
}
