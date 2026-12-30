import { spawn } from "node:child_process";
import type { Config } from "../config.js";
import { decodeThreadArgs, rgbFramesToPipe, samplerFps, seekVideoArgs, CLIP_FPS, CommandError } from "../media.js";
import { FULL_FRAME, isFullFrame, contentSide, verticalCrop, speakerCrop, cropX, type ContentRegion } from "@reelsaw/shared";
import { FACE_INPUT_W, FACE_INPUT_H, faceRaster, type FaceDetector, type FaceBox } from "../vision/faces.js";
import { createFaceTracker } from "../vision/tracker.js";
import { contentRunReport, type ContentRun, type RunCandidate } from "./content-runs.js";
import { probeDivider, detectContentRegion, contentReason, frameVote, type ContentSignals, type PBox, type DividerProbe } from "./content-region.js";
import { probeTiles, aggregateTile, tileContent, tileReason, TILE, type TileProbe } from "./webcam-tile.js";
import { probeInset, insetRuns, insetReason, type InsetProbe } from "./inset.js";
import { motionProber, subjectFraming, subjectReason, type MotionProbe } from "./saliency.js";
import { clamp, minBy } from "lodash-es";

/**
 * Layout thresholds config. Face sizes are normalized to the frame height, so their meaning shifts
 * with the source shape; `srcAspect` (width / height) lets them be read relative to the SHORTER
 * side instead (see `faceFloor`). Absent, a landscape 16:9 source is assumed.
 */
export type LayoutConfig = Pick<Config, "LAYOUT_MIN_FACE_RATIO" | "LAYOUT_MIN_FACE_SIZE"> & { srcAspect?: number };

/**
 * A face-height floor given as a fraction of min(srcW, srcH), converted to a fraction of frame
 * height. Identical for any landscape source (min side is the height); a vertical source needs a
 * proportionally smaller height fraction for the same pixel size.
 */
export function faceFloor(frac: number, config: { srcAspect?: number }): number {
  return frac * Math.min(1, config.srcAspect ?? 16 / 9);
}

/** Smallest second face (fraction of min(srcW, srcH)) that makes a shot a two-person shot. */
const MIN_SECOND_FACE = 0.08;

/**
 * A second face is a second person on camera (a two-shot worth a split) only when it is comparable to the
 * main face: at least PEER_FACE of its height, or EDGE_PEER_FACE when its centre sits in the outer EDGE_BAND
 * of the width (half cut off by the frame). A smaller face is a bystander: the audience, a band behind a
 * stand-up, a passer-by. In real two-shots the second face is at least 0.83 of the first in 90% of frames
 * (the framing fixtures) and no speaker's centre is within 0.13 of a side edge; a corner webcam's on-screen
 * second face is about half the size.
 */
const PEER_FACE = 0.6;
const EDGE_PEER_FACE = 0.8;
const EDGE_BAND = 0.08;

function isPeerFace(b: FaceBox, main: FaceBox): boolean {
  const r = (b.y2 - b.y1) / Math.max(1e-6, main.y2 - main.y1);
  const cx = (b.x1 + b.x2) / 2;
  return r >= (cx < EDGE_BAND || cx > 1 - EDGE_BAND ? EDGE_PEER_FACE : PEER_FACE);
}

/** The second person in a frame: a face other than the largest that clears the second-face floor and is a peer of the largest (`isPeerFace`). */
export function secondPerson(s: FaceSample, config: LayoutConfig): FaceBox | undefined {
  // the largest box (not `s.box` by reference: samples read back from JSON hold a copy of it)
  const main = s.boxes.reduce<FaceBox | undefined>((m, b) => (!m || b.y2 - b.y1 > m.y2 - m.y1 ? b : m), undefined);
  if (!main) return undefined;
  const floor = faceFloor(MIN_SECOND_FACE, config);
  return s.boxes.find((b) => b !== main && b.y2 - b.y1 >= floor && isPeerFace(b, main));
}

/**
 * Shortest piece a real shot change may bound. Detected cuts are reliable edges (unlike a flicker of
 * face presence, which needs `minSeg`), and television cuts every 3-4 s on average with plenty of 1-2 s
 * shots, so the layout must be free to change at every edit: a multi-camera talk show that alternates a
 * close-up with a wide shot every 2 s is otherwise framed as one shot (AutoFlip likewise decides per
 * scene and resets at each shot boundary). Half a second: the cut detector already merges cuts closer
 * than that, and a 0.7 s close-up before a two-shot framed as the two-shot is the reported defect.
 */
export const MIN_SHOT_SEC = 0.5;

/**
 * A frame with three or more people of comparable size: a 9:16 crop cannot hold them and a split shows
 * two of them (the wrong two, when the detector's largest boxes are not the talkers), so the shot is
 * shown whole over a blurred background (what AutoFlip does when the required regions do not fit).
 * Three people means three boxes that clear the second-face floor, are at least 60% of the second
 * face's height, and stand apart horizontally (no overlap, a gap of at least 0.02 of the width): a
 * distant onlooker, or the spurious box the detector puts beside a speaker, is not another person.
 */
export function isCrowd(s: FaceSample, config: LayoutConfig): boolean {
  if (s.boxes.length < 3) return false;
  const h = (b: FaceBox) => b.y2 - b.y1;
  const floor = Math.max(faceFloor(MIN_SECOND_FACE, config), 0.6 * h(s.boxes[1]!));
  const people: FaceBox[] = [];
  for (const b of s.boxes) {
    if (h(b) < floor) continue;
    if (people.some((p) => b.x1 < p.x2 + 0.02 && p.x1 < b.x2 + 0.02)) continue;
    people.push(b);
  }
  return people.length >= 3;
}

/** Resolved layout for one clip. */
export type Layout = "face" | "split" | "stack" | "fit" | "center" | "none";

export interface FaceSample {
  t: number; // seconds from clip start
  box: FaceBox | null; // largest face, normalized coords
  boxes: FaceBox[]; // every face this frame
  /** text boxes near this frame (all of them, paragraphs included); absent when text was not scanned */
  text?: PBox[];
  /** strongest straight vertical edge of the frame, for side-by-side composites */
  divider?: DividerProbe;
  /** rectangles that could be the webcam tile (picture-in-picture box) around the largest face, smallest first; `aggregateTile` picks one across frames */
  tiles?: TileProbe[];
  /** a narrower picture in the middle of the frame, between flat or blurred bars (pillarboxing); `insetRuns` keeps the steady ones */
  inset?: InsetProbe;
  /** what moved since the previous sample, the camera's own motion removed (`probeMotion`); for the subject crop of a shot without a face */
  motion?: MotionProbe;
}

export interface LayoutDecision {
  layout: Layout;
  reason: string;
  /** Fraction of sampled frames with a face. */
  faceRatio: number;
  /** Median face height as fraction of frame height. */
  faceSize: number;
  /** Smoothed face center per second (normalized x,y), for the following crop. */
  track: Array<{ t: number; x: number; y: number }>;
  /** Second speaker's track for the split layout; on a forced face crop over two people, the seat not shown (for active speaker detection, dropped after it). */
  track2?: Array<{ t: number; x: number; y: number }> | undefined;
  /** Per-speaker median face heights for split crops (first = track, second = track2). */
  speakerSizes?: [number, number] | undefined;
  faceCount: number;
  /** "stack" only: the part of the frame shown on top (FULL_FRAME for a corner webcam over a screen, a region for an app screen or title card beside the speaker) */
  content?: ContentRegion | undefined;
  /** content-region detector inputs and outcome, for the debug log */
  contentSignals?: ContentSignals | undefined;
  /** "stack" only: the speaker is a webcam tile at these bounds; the speaker pane shows just the tile */
  tile?: ContentRegion | undefined;
  /** "fit" only: the picture is an inset at these bounds (a phone video between blurred bars); the output shows just it */
  inset?: ContentRegion | undefined;
  /** "center" only: the crop follows the shot's moving subject (no face; `subjectFraming`), not the frame's centre */
  focus?: "subject" | undefined;
  /** a forced face crop's shot only: the people in it, lead seat first (`shotSeats`), for active speaker detection (`followTalker`); dropped after it */
  seats?: Seat[] | undefined;
}

/** One person in a shot (`shotSeats`). Clip clock. */
export interface Seat {
  /** the crop's path on them (`tripodTrack`) */
  track: LayoutDecision["track"];
  /** where their face is, per sample (lightly smoothed): for active speaker detection to find their face */
  path: Array<{ t: number; x: number }>;
  /** median face height */
  size: number;
  /** share of the shot's samples they are seen in */
  seen: number;
  /** `leadSeat` weight: size × nearness to the centre × not high in the frame, summed over the samples */
  weight: number;
}

export interface LayoutOptions {
  ffmpegPath: string;
  /** the decoder's threads, from a CPU lease (SAMPLE_CPU) */
  threads: number;
  source: string;
  startSec: number;
  durationSec: number;
  signal?: AbortSignal;
  sampleFps?: number;
  /** the source's width / height, for the shape of a webcam tile (the raster is not aspect-preserving); 16:9 when unknown */
  srcAspect?: number;
}

/**
 * Sample frames at `sampleFps` through ffmpeg and run the detector on each. One decode gives two rasters
 * per frame, stacked (each padded to the wider one): the 320×240 probe raster on top, the detector's
 * aspect-preserving `faceRaster` below.
 */
export async function sampleFaces(det: FaceDetector, opts: LayoutOptions): Promise<FaceSample[]> {
  const fps = opts.sampleFps ?? 2;
  const dr = faceRaster(opts.srcAspect);
  const stackW = Math.max(FACE_INPUT_W, dr.w);
  const frameBytes = stackW * (FACE_INPUT_H + dr.h) * 3;
  const cut = (frame: Buffer, y0: number, w: number, h: number) => {
    const out = new Uint8Array(w * h * 3);
    for (let y = 0; y < h; y++) out.set(frame.subarray((y0 + y) * stackW * 3, (y0 + y) * stackW * 3 + w * 3), y * w * 3);
    return out;
  };
  let lastBox: { box: FaceBox; t: number } | undefined;
  const tracker = createFaceTracker(); // every box gets the id of the face it belongs to across frames
  // frames with no face yet, kept until a face appears so they can be probed around it (bounded: `backSec`)
  const pending: Array<{ px: Uint8Array; index: number }> = [];
  const probe = (px: Uint8Array, box: FaceBox) => {
    const tiles = probeTiles(px, FACE_INPUT_W, FACE_INPUT_H, box, opts.srcAspect);
    return tiles.length ? { tiles } : {};
  };
  const ff = spawn(
    opts.ffmpegPath,
    [
      "-hide_banner",
      "-loglevel",
      "error",
      "-nostdin",
      ...decodeThreadArgs(opts.threads),
      ...seekVideoArgs(opts.startSec, opts.durationSec),
      "-i",
      opts.source,
      "-vf",
      `${samplerFps(fps)},split[p][d];[p]scale=${FACE_INPUT_W}:${FACE_INPUT_H},format=rgb24,pad=${stackW}:${FACE_INPUT_H}[pp];` +
        `[d]scale=${dr.w}:${dr.h},format=rgb24,pad=${stackW}:${dr.h}[dd];[pp][dd]vstack`,
      ...rgbFramesToPipe,
    ],
    { signal: opts.signal, stdio: ["ignore", "pipe", "pipe"] },
  );
  let stderr = "";
  ff.stderr.on("data", (d) => (stderr += d.toString()));
  const samples: FaceSample[] = [];
  const motion = motionProber(FACE_INPUT_W, FACE_INPUT_H);
  let buf = Buffer.alloc(0);
  let i = 0;
  for await (const chunk of ff.stdout) {
    buf = Buffer.concat([buf, chunk as Buffer]);
    while (buf.length >= frameBytes) {
      const frame = buf.subarray(0, frameBytes);
      buf = buf.subarray(frameBytes);
      const px = cut(frame, 0, FACE_INPUT_W, FACE_INPUT_H);
      const boxes = await det.detect(cut(frame, FACE_INPUT_H, dr.w, dr.h), dr);
      const sorted = boxes.sort((a, b) => (b.x2 - b.x1) * (b.y2 - b.y1) - (a.x2 - a.x1) * (a.y2 - a.y1));
      const t = i / fps;
      tracker.update(t, sorted);
      const inset = probeInset(px, FACE_INPUT_W, FACE_INPUT_H);
      const moved = motion(px);
      const sample: FaceSample = {
        t,
        box: sorted[0] ?? null,
        boxes: sorted,
        divider: probeDivider(px, FACE_INPUT_W, FACE_INPUT_H),
        ...(inset ? { inset } : {}),
        ...(moved ? { motion: moved } : {}),
      };
      // the webcam tile around the face; a frame where the detector blinked (a tiny webcam face is missed
      // more often than not) is probed around the last face seen, or the next one, since a tile does not move
      if (sorted[0]) {
        lastBox = { box: sorted[0], t };
        for (const p of pending) Object.assign(samples[p.index]!, probe(p.px, sorted[0]));
        pending.length = 0;
        Object.assign(sample, probe(px, sorted[0]));
      } else if (lastBox && t - lastBox.t <= TILE.holdSec) {
        Object.assign(sample, probe(px, lastBox.box));
      } else {
        pending.push({ px: new Uint8Array(px), index: i });
        while (pending.length > TILE.backSec * fps) pending.shift();
      }
      samples.push(sample);
      i++;
    }
  }
  const [code, sig] = await new Promise<[number | null, NodeJS.Signals | null]>((r) => ff.on("close", (c, s) => r([c, s])));
  if (code !== 0 && !samples.length) throw new CommandError("ffmpeg (frame sampling)", code, stderr, sig);
  return samples;
}

function median(xs: number[]) {
  if (!xs.length) return 0;
  const s = xs.slice().sort((a, b) => a - b);
  return s[Math.floor(s.length / 2)]!;
}

/**
 * Decide how to frame a clip from its face samples.
 *  - a big face most of the time → "face": 9:16 crop that follows the face
 *  - a face that is small or parked in a corner (webcam over a slide/screen) → "stack": full frame on top, zoomed face below
 *  - a big face beside an app screen or title card (side-by-side composite) → "stack" with a `content` region: just that region on top, the speaker below (see content-region.ts)
 *  - no face, one clearly moving subject that fits a 9:16 window → "center" with `focus: "subject"`: a crop that follows it (see saliency.ts)
 *  - no face otherwise → "fit": whole frame over a blurred background (graphics, b-roll, screencasts without a webcam)
 */
export function decideLayout(samples: FaceSample[], config: LayoutConfig, sceneCuts: number[] = [], opts: { content?: boolean } = {}): LayoutDecision {
  const withFace = samples.filter((s) => s.box);
  const faceRatio = samples.length ? withFace.length / samples.length : 0;
  const faceCount = Number((samples.reduce((n, s) => n + s.boxes.length, 0) / Math.max(1, samples.length)).toFixed(2));
  const sizes = withFace.map((s) => s.box!.y2 - s.box!.y1);
  const faceSize = median(sizes);
  const cxs = withFace.map((s) => (s.box!.x1 + s.box!.x2) / 2);
  const cys = withFace.map((s) => (s.box!.y1 + s.box!.y2) / 2);
  const cx = median(cxs);
  const cy = median(cys);
  const inCorner = withFace.length > 0 && (cx < 0.22 || cx > 0.78) && (cy < 0.3 || cy > 0.7);

  const srcAspect = config.srcAspect;
  const track = tripodTrack(samples, sceneCuts, { srcAspect });
  // a stack shows the face in a pane narrower than the face crop: its path is planned for that window
  const stackTrack = () => tripodTrack(samples, sceneCuts, { srcAspect, layout: "stack" });
  const base = { faceRatio: Number(faceRatio.toFixed(2)), faceSize: Number(faceSize.toFixed(3)), track, faceCount };

  if (faceRatio < config.LAYOUT_MIN_FACE_RATIO) {
    // a webcam too small for the detector most of the time is still a speaker when its tile stands
    // steady through the clip (probed around the last face seen): stack the tile, not the whole frame
    const { reasonSuffix, ...stack } = webcamStack(samples);
    if (stack.tile && withFace.length >= 2)
      return { ...base, track: stackTrack(), ...stack, reason: `face in only ${Math.round(faceRatio * 100)}% of frames${reasonSuffix}` };
    const noFace = withFace.length ? `face in only ${Math.round(faceRatio * 100)}% of frames` : "no face detected";
    // one thing clearly moving and nothing else (a ship, a car, a product in the hand): a crop that follows it
    const subject = subjectDecision(samples, config, sceneCuts);
    if (subject) return { ...base, ...subject, reason: `${noFace}; ${subject.reason}` };
    return { ...base, layout: "fit", reason: noFace };
  }
  // three or more people most of the time (a couch, a panel): the whole frame, not two of them
  const crowd = samples.filter((s) => isCrowd(s, config)).length / Math.max(1, samples.length);
  if (crowd >= 0.5)
    return { ...base, layout: "fit", reason: `${Math.round(faceCount)} people across the frame in ${Math.round(crowd * 100)}% of frames, shown whole` };
  // two people on screen most of the time (interview / podcast wide shot) → one crop per speaker
  const twoFaces = samples.filter((s) => secondPerson(s, config)).length / Math.max(1, samples.length);
  const pair = twoFaces >= 0.5 ? assignPair(samples) : undefined;
  // two faces that share one side of the frame leave the other pane empty: no split. People one above the other
  // are camera tiles in a column beside something else on screen, which only the whole frame shows
  if (pair && !seatsFilled(pair)) {
    if (inColumn(samples, config)) return { ...base, layout: "fit", reason: "camera tiles one above the other, shown whole" };
  } else if (pair) {
    const t1 = tripodTrack(pair.a, sceneCuts, { srcAspect, layout: "split" });
    const t2 = tripodTrack(pair.b, sceneCuts, { srcAspect, layout: "split" });
    return { ...base, track: t1, track2: t2, speakerSizes: pairSizes(pair), layout: "split", reason: `two faces in ${Math.round(twoFaces * 100)}% of frames` };
  }
  if (faceSize < faceFloor(config.LAYOUT_MIN_FACE_SIZE, config) || inCorner) {
    const { reasonSuffix, ...stack } = webcamStack(samples);
    return {
      ...base,
      track: stackTrack(),
      ...stack,
      reason: `${inCorner ? "small webcam in a corner over screen content" : `face too small (${Math.round(faceSize * 100)}% of frame height)`}${reasonSuffix}`,
    };
  }
  // a big speaker beside an app screen / title card (a side-by-side composite): stack that region on top
  if (opts.content === false)
    return { ...base, layout: "face", reason: `face in ${Math.round(faceRatio * 100)}% of frames, ${Math.round(faceSize * 100)}% tall` };
  const found = detectContentRegion(samples);
  if (found.content) {
    const { content, ...signals } = found;
    return { ...base, track: stackTrack(), layout: "stack", content, contentSignals: signals, reason: contentReason(content, signals) };
  }
  return { ...base, layout: "face", contentSignals: found, reason: `face in ${Math.round(faceRatio * 100)}% of frames, ${Math.round(faceSize * 100)}% tall` };
}

/**
 * The subject crop of a shot without a usable face (`subjectFraming`), or undefined when the evidence
 * is not clear. A stationary subject is one crop position; a moving one is followed by the tripod
 * camera of the face crop (dead zone, capped pan, a hard cut at a scene cut).
 */
function subjectDecision(
  samples: FaceSample[],
  config: LayoutConfig,
  sceneCuts: number[],
): Pick<LayoutDecision, "layout" | "focus" | "track" | "reason"> | undefined {
  const aspect = config.srcAspect ?? 16 / 9;
  const share = verticalCrop(aspect, 1).w / aspect;
  const f = subjectFraming(samples, sceneCuts, share);
  if (!f.ok) return undefined;
  let track: LayoutDecision["track"];
  if (f.mode === "stationary") track = [{ t: samples[0]!.t, x: Number(f.points[0]!.x.toFixed(4)), y: 0.5 }];
  else {
    const at = new Map(f.points.map((p) => [p.t, p.x]));
    const pseudo: FaceSample[] = samples.map((s) => {
      const x = at.get(s.t);
      return { t: s.t, box: x === undefined ? null : { x1: x - 0.01, x2: x + 0.01, y1: 0.49, y2: 0.51, score: 1 }, boxes: [] };
    });
    track = tripodTrack(pseudo, sceneCuts, { srcAspect: aspect });
  }
  return { layout: "center", focus: "subject", track, reason: subjectReason(f) };
}

/**
 * The stack decision for one stretch where the content region was on screen. The aggregate rule decides on
 * the whole stretch; when a bridged gap (OCR lost the title for a few seconds) pulls its share under
 * the threshold, the frames that did show the region decide, with the stretch's own face track. Only text
 * goes missing that way: an edge is measured in every frame, so a stretch where most frames do not see one
 * strong enough to stand on its own (the side of a flag or a shelf behind the speaker) is a room, not a panel.
 */
function contentDecision(inside: FaceSample[], config: LayoutConfig, cuts: number[]): LayoutDecision {
  const d = decideLayout(inside, config, cuts);
  if (d.content || d.layout !== "face") return d;
  const found = detectContentRegion(inside.filter((s) => frameVote(s)));
  if (!found.content || found.evidence === "divider") return d;
  const { content, ...signals } = found;
  return { ...d, layout: "stack", content, contentSignals: signals, reason: `${contentReason(content, signals)}; held through a gap in the evidence` };
}

/**
 * Split the two largest faces per frame into a consistent left/right pair by x position so each
 * speaker gets a stable track.
 */
function pairSizes(pair: { a: FaceSample[]; b: FaceSample[] }): [number, number] {
  const sz = (xs: FaceSample[]) => Number(median(xs.filter((s) => s.box).map((s) => s.box!.y2 - s.box!.y1)).toFixed(3));
  return [sz(pair.a), sz(pair.b)];
}

export function assignPair(samples: FaceSample[]): { a: FaceSample[]; b: FaceSample[] } {
  // Keep each speaker by continuity, not by "two largest boxes sorted left to right": a spurious box
  // (a second detection beside one face, a hand) would otherwise outrank the other speaker and swap
  // that crop onto the wrong person for a few frames, then back (a "lazy eye" pan). The tracker's id
  // comes first: a speaker keeps the box of the face it had last frame (a spurious box is a track of
  // its own); x continuity picks the box when that face is not seen.
  const cx = (bx: FaceBox) => (bx.x1 + bx.x2) / 2;
  const seeds = samples.flatMap((s) => {
    const xs = s.boxes
      .slice(0, 2)
      .map(cx)
      .sort((p, q) => p - q);
    return xs.length === 2 && xs[1]! - xs[0]! > 0.2 ? [xs as [number, number]] : [];
  });
  let la = seeds.length ? median(seeds.map((x) => x[0])) : 0.33;
  let lb = seeds.length ? median(seeds.map((x) => x[1])) : 0.67;
  const a: FaceSample[] = [];
  const b: FaceSample[] = [];
  let ta: number | undefined;
  let tb: number | undefined;
  let seenA = Number.NEGATIVE_INFINITY;
  let seenB = Number.NEGATIVE_INFINITY;
  // only a face seen for a second or more holds a speaker: a spurious box lives a frame or two
  const span = trackSpans(samples);
  const held = (bx: FaceBox) => (bx.track !== undefined && (span.get(bx.track) ?? 0) >= 1 ? bx.track : undefined);
  for (const s of samples) {
    // the face each speaker had last frame, by track id; else every box belongs to the speaker it's
    // nearer to, and each speaker keeps its nearest box
    let pa: FaceBox | null = ta === undefined ? null : (s.boxes.find((bx) => bx.track === ta) ?? null);
    let pb: FaceBox | null = tb === undefined ? null : (s.boxes.find((bx) => bx.track === tb) ?? null);
    const free = s.boxes.filter((bx) => bx !== pa && bx !== pb);
    const fa = !pa;
    const fb = !pb;
    for (const bx of free) {
      const x = cx(bx);
      if (Math.abs(x - la) <= Math.abs(x - lb)) {
        if (fa && (!pa || Math.abs(x - la) < Math.abs(cx(pa) - la))) pa = bx;
      } else if (fb && (!pb || Math.abs(x - lb) < Math.abs(cx(pb) - lb))) pb = bx;
    }
    // a box picked by x while the speaker's face blinks out fills that frame only; the speaker goes on
    // waiting for its own face until that track has been gone a second
    if (pa) {
      la = cx(pa);
      if (!fa) seenA = s.t;
      else if (ta === undefined || s.t - seenA > 1) [ta, seenA] = [held(pa), s.t];
    }
    if (pb) {
      lb = cx(pb);
      if (!fb) seenB = s.t;
      else if (tb === undefined || s.t - seenB > 1) [tb, seenB] = [held(pb), s.t];
    }
    a.push({ t: s.t, box: pa, boxes: [] });
    b.push({ t: s.t, box: pb, boxes: [] });
  }
  return { a, b };
}

/** Whether both speakers of a pair (`assignPair`) were seen in enough of the shot (SEAT_SEEN) to have a pane each. */
function seatsFilled(pair: { a: FaceSample[]; b: FaceSample[] }): boolean {
  return [pair.a, pair.b].every((seat) => seat.filter((s) => s.box).length >= SEAT_SEEN * seat.length);
}

/**
 * Two faces of similar size one above the other in most of the frames that hold two: camera tiles in a column. Their
 * centres are at least COLUMN_GAP face heights apart (2.0 and 2.9 in the framing fixtures) and within a face width
 * across. A face on a picture or prop right behind the speaker is beside their head, under half a height lower or higher.
 */
function inColumn(samples: FaceSample[], config: LayoutConfig): boolean {
  let two = 0;
  let column = 0;
  for (const s of samples) {
    const other = secondPerson(s, config);
    const main = s.boxes.find((b) => b !== other);
    if (!other || !main) continue;
    two++;
    const apart = Math.abs(main.y1 + main.y2 - other.y1 - other.y2) / 2;
    const across = Math.abs(main.x1 + main.x2 - other.x1 - other.x2) / 2;
    if (apart >= COLUMN_GAP * Math.max(main.y2 - main.y1, other.y2 - other.y1) && across <= Math.max(main.x2 - main.x1, other.x2 - other.x1)) column++;
  }
  return two > 0 && column >= two / 2;
}
const COLUMN_GAP = 1.5;

/** How long each face track lasts (seconds from its first to its last sighting), by track id. */
export function trackSpans(samples: FaceSample[]): Map<number, number> {
  const first = new Map<number, number>();
  const out = new Map<number, number>();
  for (const s of samples)
    for (const b of s.boxes) {
      if (b.track === undefined) continue;
      if (!first.has(b.track)) first.set(b.track, s.t);
      out.set(b.track, s.t - first.get(b.track)!);
    }
  return out;
}

/** A 9:16 frame's split pane (1080 x 960) and the speaker pane under a letterboxed 16:9 frame (1080 x ~1313). */
const SPLIT_PANE_ASPECT = 1080 / 960;
const STACK_PANE_ASPECT = 1080 / 1313;

/**
 * How wide the window the crop path moves is, as a fraction of the source width, in a 9:16 frame: the full-height
 * face crop (and the subject crop), or a split or stack pane sized to the face the way `speakerCrop` sizes it
 * (~3.2 face heights tall, at least 0.42 of the height). Wider frames (1:1, 4:5) show more, so this is the
 * narrowest window the path can end up in. `faceSize` is a fraction of the source height.
 */
export function cropView(layout: Layout, faceSize: number, srcAspect: number | undefined = 16 / 9): number {
  const face = verticalCrop(srcAspect, 1).w / srcAspect;
  if (layout !== "split" && layout !== "stack") return Math.min(1, face);
  const paneH = clamp((faceSize || 0.3) * 3.2, 0.42, 1);
  return Math.min(1, (paneH * (layout === "split" ? SPLIT_PANE_ASPECT : STACK_PANE_ASPECT)) / srcAspect);
}

/**
 * The tripod camera's plan (`tripodTrack`). Distances are fractions of the crop window's width (`cropView`).
 *  - margin: the band inside each edge of the window the face should stay out of; the camera holds still while the
 *    whole face box stays inside the window less this margin, however the person sways;
 *  - minRoom: the least the face centre may wander either way before the camera moves, for a face too wide for the
 *    margin to leave any room (a tight close-up);
 *  - lookahead: seconds of track the camera reads ahead when it has to move, so one move covers the whole excursion;
 *  - panSpeed: the average speed of a move (source widths a second); a move takes minMove..maxMove seconds, eased
 *    in and out, and starts half its length before the face would cross the margin;
 *  - chaseSpeed, chaseMove: the average speed and the shortest length of a move whose usual pace would lose the face
 *    from the window (someone walking across the stage): keeping the face in the picture comes before moving slowly;
 *  - jump: a face step between consecutive samples that is a cut, not a pan (`trackBreaks`).
 */
export const TRIPOD = {
  margin: 0.1,
  minRoom: 0.12,
  lookahead: 2,
  panSpeed: 0.25,
  minMove: 0.8,
  maxMove: 1.6,
  chaseSpeed: 0.4,
  chaseMove: 0.4,
  jump: 0.15,
};

/**
 * How much a crop path moves, and how well it keeps the face, over `faces` (the face it frames per sample, null
 * when unseen). The window is `view` wide (`cropView`) and clamped to the frame, as the render clamps it.
 *  - `panPerMin`: the distance it slides, in window widths a minute (a hard cut, two points < 10 ms apart, is
 *    not a slide);
 *  - `movesPerMin`: separate moves a minute, a move being a run of motion (> 0.5 px of a 1920 px source between
 *    points) that 0.3 s of stillness ends;
 *  - `inView` / `inMargin`: the share of frames with a face whose box lies inside the window (0.002 tolerance) /
 *    inside it less `margin` of its width on each side.
 */
export function cropMotion(
  track: LayoutDecision["track"],
  faces: Array<{ t: number; box: FaceBox | null }>,
  view: number,
  margin = TRIPOD.margin,
): { panPerMin: number; movesPerMin: number; inView: number; inMargin: number; maxSpeed: number } {
  const lo = Math.min(0.5, view / 2);
  const cam = (x: number) => clamp(x, lo, 1 - lo);
  const span = Math.max(1e-6, (track.at(-1)?.t ?? 0) - (track[0]?.t ?? 0), (faces.at(-1)?.t ?? 0) - (faces[0]?.t ?? 0));
  let dist = 0;
  let moves = 0;
  let maxSpeed = 0;
  let moving = false;
  let still = 0;
  for (const [i, b] of track.entries()) {
    const a = track[i - 1];
    if (!a) continue;
    const dt = b.t - a.t;
    if (dt < 0.01) continue;
    const dx = Math.abs(cam(b.x) - cam(a.x));
    maxSpeed = Math.max(maxSpeed, dx / dt);
    if (dx > 0.5 / 1920) {
      dist += dx;
      if (!moving) moves++;
      moving = true;
      still = 0;
    } else if ((still += dt) >= 0.3) moving = false;
  }
  let seen = 0;
  let inView = 0;
  let inMargin = 0;
  for (const f of faces) {
    if (!f.box) continue;
    seen++;
    const c = cam(trackAt(track, f.t).x);
    const m = margin * view;
    if (f.box.x1 >= c - view / 2 - 0.002 && f.box.x2 <= c + view / 2 + 0.002) inView++;
    if (f.box.x1 >= c - view / 2 + m - 0.002 && f.box.x2 <= c + view / 2 - m + 0.002) inMargin++;
  }
  const r = (v: number, d = 3) => Number(v.toFixed(d));
  return {
    panPerMin: r((dist / view / span) * 60),
    movesPerMin: r((moves / span) * 60, 2),
    inView: seen ? r(inView / seen) : 1,
    inMargin: seen ? r(inMargin / seen) : 1,
    maxSpeed: r(maxSpeed),
  };
}

/** Where a track is at time `t`: linear between its points, held before the first and after the last. */
export function trackAt(track: LayoutDecision["track"], t: number): { x: number; y: number } {
  let a: { t: number; x: number; y: number } | undefined;
  for (const b of track) {
    if (t <= b.t) {
      if (!a) return b;
      const u = b.t - a.t < 1e-9 ? 1 : (t - a.t) / (b.t - a.t);
      return { x: a.x + (b.x - a.x) * u, y: a.y + (b.y - a.y) * u };
    }
    a = b;
  }
  return a ?? { x: 0.5, y: 0.5 };
}

/**
 * "Heavy tripod" camera with a lookahead dead zone. The crop window (`view` of the source width, `cropView`) holds
 * still while the face box stays inside it less a safe margin (`TRIPOD.margin`), so a head or body sway does not
 * move it. When the face is about to leave that zone the camera reads the next `TRIPOD.lookahead` seconds and makes
 * one eased move (smoothstep) to a position that keeps the face inside the zone for as long as it can, centred on
 * where the face spends that time: one move per excursion, not a series of small corrections. The move starts half
 * its length before the face would cross the margin. When that move would let the face out of the window (a walk faster
 * than the usual pace), it starts earlier, moves faster (`TRIPOD.chaseSpeed`) or aims further along the walk, whichever
 * loses the face for the fewest samples (`chaseMove`). At a scene cut, or a face that jumps further than
 * `TRIPOD.jump` between two samples (a cut the scene detector missed), the camera cuts instead of panning: each
 * stretch between breaks is planned on its own, starts where its face sits, and takes over at the cut
 * (`joinAtCut`).
 * Points are normalized; one per sample, plus the in-between points of each move.
 */
export function tripodTrack(
  samples: FaceSample[],
  sceneCuts: number[] = [],
  opts: { srcAspect?: number | undefined; layout?: Layout | undefined; view?: number | undefined } = {},
): Array<{ t: number; x: number; y: number }> {
  if (!samples.length) return [];
  const sizes = samples.flatMap((s) => (s.box ? [s.box.y2 - s.box.y1] : []));
  const view = opts.view ?? cropView(opts.layout ?? "face", sizes.length ? median(sizes) : 0.3, opts.srcAspect);
  const breaks = trackBreaks(samples, sceneCuts, TRIPOD.jump);
  const stretches: Array<{ cut: number; samples: FaceSample[] }> = [];
  let bi = 0;
  for (const s of samples) {
    let cut: number | undefined;
    // several breaks between two samples: the last one starts the shot this sample is in
    for (let b = breaks[bi]; b && s.t >= b.from - 1e-9; b = breaks[++bi]) cut = b.cut;
    const stretch = stretches.at(-1);
    if (!stretch || cut !== undefined) stretches.push({ cut: cut ?? s.t, samples: [s] });
    else stretch.samples.push(s);
  }
  return stretches.reduce<LayoutDecision["track"]>((track, part) => joinAtCut(track, planStretch(part.samples, view), part.cut), []);
}

/** Two crop paths either side of a cut as one: the first holds its place until the cut, the second takes over there. */
function joinAtCut(before: LayoutDecision["track"], after: LayoutDecision["track"], cut: number): LayoutDecision["track"] {
  if (!before.length || !after.length) return before.length ? before : after;
  const point = (track: LayoutDecision["track"], t: number) => ({ ...trackAt(track, t), t: Number(t.toFixed(4)) });
  const hold = cut - STEP_SEC;
  return [...before.filter((p) => p.t < hold), point(before, hold), point(after, cut), ...after.filter((p) => p.t > cut)];
}

/**
 * A path with every step (`joinAtCut`) put between two output frames, right before the one that first shows the new
 * shot, so no frame is drawn with the other shot's crop: a source frame goes to the nearest output frame (`fps`), which
 * may be up to half a frame before the cut.
 */
function stepsBetweenFrames(track: LayoutDecision["track"]): LayoutDecision["track"] {
  const out: LayoutDecision["track"] = [];
  for (const [i, p] of track.entries()) {
    const next = track[i + 1];
    const prev = track[i - 1];
    if (next && next.t - p.t < STEP_MAX_SEC) {
      const at = (Math.round(next.t * CLIP_FPS) - 0.5) / CLIP_FPS;
      while ((out.at(-1)?.t ?? Number.NEGATIVE_INFINITY) >= at - STEP_SEC) out.pop();
      out.push({ ...p, t: at - STEP_SEC }, { ...next, t: at });
    } else if (!prev || p.t - prev.t >= STEP_MAX_SEC) out.push(p);
  }
  return out;
}
/** How far apart the two points of a step in a crop path are; anything under 10 ms reads as a hard cut (`piecewiseExpr`, `cropMotion`). */
const STEP_SEC = 0.003;
const STEP_MAX_SEC = 0.01;
const isStep = (points: ReadonlyArray<{ t: number }>, i: number) => {
  const t = points[i]?.t ?? Number.NaN;
  return [points[i - 1], points[i + 1]].some((q) => q && Math.abs(q.t - t) < STEP_MAX_SEC);
};

type Move = { start: number; end: number; x0: number; x1: number; y0: number; y1: number };

/** How far along a move is at time `t`, 0 to 1, eased in and out (smoothstep). */
function eased(m: Move, t: number): number {
  const u = clamp((t - m.start) / (m.end - m.start), 0, 1);
  return u * u * (3 - 2 * u);
}

/**
 * The usual move, unless the face would leave the window during it or right after it. Then the move, among those that
 * start between `free` and `need` (when the face crosses the margin), take at least `TRIPOD.chaseMove` seconds, average
 * at most `TRIPOD.chaseSpeed` and end at one of `aims`, that loses the face for the fewest samples; between equals the
 * slowest one, so the camera only hurries as much as the face makes it.
 */
function chaseMove(
  usual: Move,
  aims: Array<{ x: number; y: number }>,
  pts: Array<{ t: number; face?: { x: number; room: number } | undefined }>,
  free: number,
  need: number,
): Move {
  const lost = (m: Move, until: number) =>
    pts.filter((p) => p.face && p.t >= free && p.t <= until && Math.abs(p.face.x - (m.x0 + (m.x1 - m.x0) * eased(m, p.t))) > p.face.room).length;
  // the next move cannot start before this one ends, nor reach its pace at once
  const after = (m: Move) => m.end + TRIPOD.chaseMove / 2;
  if (!lost(usual, after(usual))) return usual;
  const until = (m: Move) => Math.max(need + TRIPOD.minMove, after(m));
  const speed = (m: Move) => Math.abs(m.x1 - m.x0) / (m.end - m.start);
  let best = usual;
  let fewest = lost(usual, until(usual));
  for (const aim of aims)
    for (let start = free; start <= need + 1e-9; start += TRIPOD.chaseMove / 4) {
      const shortest = Math.max(TRIPOD.chaseMove, Math.abs(aim.x - usual.x0) / TRIPOD.chaseSpeed);
      for (let len = shortest; len <= TRIPOD.maxMove; len += TRIPOD.chaseMove / 4) {
        const m: Move = { ...usual, start, end: start + len, x1: aim.x, y1: aim.y };
        const n = lost(m, until(m));
        if (n < fewest || (n === fewest && best !== usual && speed(m) < speed(best))) [best, fewest] = [m, n];
      }
    }
  return best;
}

/** One stretch of `tripodTrack` (no break inside): holds and eased moves, as points. */
function planStretch(stretch: FaceSample[], view: number): Array<{ t: number; x: number; y: number }> {
  const halves = stretch.flatMap((s) => (s.box ? [(s.box.x2 - s.box.x1) / 2] : []));
  const typical = halves.length ? median(halves) : 0.04;
  const lo = Math.min(0.5, view / 2);
  const hi = 1 - lo;
  // each point (3-sample average) with how far the face centre may sit from the window's centre and keep its box
  // inside the margin
  const pts = smoothTrack(stretch, 3).map((p, i) => {
    const box = stretch[i]?.box;
    const half = box ? (box.x2 - box.x1) / 2 : typical;
    return {
      ...p,
      room: Math.max(TRIPOD.minRoom * view, view / 2 - TRIPOD.margin * view - half),
      face: box ? { x: (box.x1 + box.x2) / 2, room: Math.max(0, view / 2 - half) } : undefined,
    };
  });
  const head = pts[0];
  const tail = pts.at(-1);
  if (!head || !tail) return [];
  // where to put the camera from point j: inside every allowed range of the lookahead for as long as one position
  // can satisfy them all, at the median of where the face is over that time
  const target = (j: number, from: (typeof pts)[number]) => {
    let a = lo;
    let b = hi;
    const xs: number[] = [];
    const ys: number[] = [];
    for (const p of pts.slice(j)) {
      if (p.t > from.t + TRIPOD.lookahead) break;
      const na = Math.max(a, p.x - p.room);
      const nb = Math.min(b, p.x + p.room);
      if (na > nb) break;
      [a, b] = [na, nb];
      xs.push(p.x);
      ys.push(p.y);
    }
    // the face is beyond where the window can go (at the frame's edge): as far as it goes
    if (!xs.length) return { x: clamp(from.x, lo, hi), y: from.y };
    return { x: clamp(median(xs), a, b), y: median(ys) };
  };
  const moves: Move[] = [];
  const first = target(0, head);
  let c = first.x;
  let cy = first.y;
  let free = head.t; // when the camera may start its next move
  for (const [j, p] of pts.entries()) {
    if (p.t < free || Math.abs(p.x - c) <= p.room + 1e-6) continue;
    const to = target(j, p);
    const d = Math.abs(to.x - c);
    if (d < 0.002) continue; // already as close as the frame allows
    const len = clamp(d / TRIPOD.panSpeed, TRIPOD.minMove, TRIPOD.maxMove);
    const start = Math.max(free, p.t - len / 2);
    const usual: Move = { start, end: start + len, x0: c, x1: to.x, y0: cy, y1: to.y };
    // where the walk leads, and the positions that only just hold each face on the way
    const aims = pts.slice(j).flatMap((q, k) => {
      if (q.t > p.t + TRIPOD.lookahead) return [];
      const just = q.face ? [q.face.x - q.face.room, q.face.x + q.face.room].map((x) => ({ x: clamp(x, lo, hi), y: q.y })) : [];
      return [target(j + k, q), ...just];
    });
    const move = chaseMove(usual, aims, pts, free, p.t);
    moves.push(move);
    [c, cy, free] = [move.x1, move.y1, move.end];
  }
  const times = new Set(pts.map((p) => p.t));
  // the in-between points of each move, up to the stretch's last sample: what comes after it is the next stretch's
  for (const m of moves)
    for (let k = 0; k <= 6; k++) {
      const t = Number((m.start + ((m.end - m.start) * k) / 6).toFixed(3));
      if (t <= tail.t) times.add(t);
    }
  const out: Array<{ t: number; x: number; y: number }> = [];
  const pending = [...moves];
  let x = first.x;
  let y = first.y;
  for (const t of [...times].sort((p, q) => p - q)) {
    for (let m = pending[0]; m && t >= m.end - 1e-9; m = pending[0]) {
      [x, y] = [m.x1, m.y1];
      pending.shift();
    }
    const m = pending[0];
    if (m && t > m.start) {
      const u = eased(m, t);
      out.push({ t, x: Number((m.x0 + (m.x1 - m.x0) * u).toFixed(4)), y: Number((m.y0 + (m.y1 - m.y0) * u).toFixed(4)) });
    } else out.push({ t, x: Number(x.toFixed(4)), y: Number(y.toFixed(4)) });
  }
  return out;
}

/**
 * Where the tripod camera must cut instead of pan: `cut` is the time it does, `from` the first sample time of the new
 * shot. Scene cuts, and face jumps over `jump` of the width between consecutive samples: one beside a scene cut (up to
 * half a sample after it: the detector timed the cut a little late) is that cut, any other is a cut the detector
 * missed, somewhere between the two samples, so halfway. A step within one face track is the face moving, never a cut
 * (the tracker's gate does not link a jump a face cannot make between two samples).
 */
export function trackBreaks(samples: FaceSample[], sceneCuts: number[], jump = 0.15): Array<{ from: number; cut: number }> {
  const out = new Map<number, number>();
  const t0 = samples[0]?.t ?? 0;
  const t1 = samples.at(-1)?.t ?? 0;
  for (const c of sceneCuts) if (c > t0 && c <= t1) out.set(c, c);
  for (let i = 1; i < samples.length; i++) {
    const a = samples[i - 1]!;
    const b = samples[i]!;
    if (!a.box || !b.box || b.t - a.t > 1) continue;
    if (a.box.track !== undefined && a.box.track === b.box.track) continue;
    const cx = (f: FaceBox) => (f.x1 + f.x2) / 2;
    if (Math.abs(cx(a.box) - cx(b.box)) <= jump) continue;
    // a step counts when the face stays where it landed (a one-frame flip to another box is not a cut)
    const before = samples[i - 2]?.box;
    if (before && Math.abs(cx(before) - cx(b.box)) <= 0.08) continue; // coming back from a one-frame flip
    const after = samples.slice(i + 1, i + 3).flatMap((q) => (q.box ? [cx(q.box)] : []));
    if (!after.every((x) => Math.abs(x - cx(b.box!)) <= 0.08)) continue;
    const near = sceneCuts.find((c) => c > a.t && c <= b.t + (b.t - a.t) / 2);
    out.set(near ?? (a.t + b.t) / 2, Math.min(near ?? b.t, b.t));
  }
  return [...out].map(([cut, from]) => ({ from, cut })).sort((p, q) => p.from - q.from);
}

/** One (x, y) per sample, holes filled from neighbours, then a moving average so the crop glides instead of jittering. */
export function smoothTrack(samples: FaceSample[], window = 5): Array<{ t: number; x: number; y: number }> {
  const pts = samples.map((s) => (s.box ? { t: s.t, x: (s.box.x1 + s.box.x2) / 2, y: (s.box.y1 + s.box.y2) / 2 } : { t: s.t, x: NaN, y: NaN }));
  // fill gaps: carry last known, or next known at the start
  let last: { x: number; y: number } | undefined;
  for (const p of pts) {
    if (Number.isNaN(p.x)) {
      if (last) Object.assign(p, last);
    } else last = { x: p.x, y: p.y };
  }
  const firstKnown = pts.find((p) => !Number.isNaN(p.x));
  for (const p of pts) if (Number.isNaN(p.x)) Object.assign(p, firstKnown ?? { x: 0.5, y: 0.5 });
  const half = Math.floor(window / 2);
  return pts.map((p, i) => {
    const slice = pts.slice(Math.max(0, i - half), Math.min(pts.length, i + half + 1));
    return {
      t: p.t,
      x: Number((slice.reduce((a, q) => a + q.x, 0) / slice.length).toFixed(4)),
      y: Number((slice.reduce((a, q) => a + q.y, 0) / slice.length).toFixed(4)),
    };
  });
}

/**
 * ffmpeg expression for a value that moves piecewise-linearly through `points` over time `t`.
 * Keeps the expression short by keeping only every `step`th point.
 */
export function piecewiseExpr(points: Array<{ t: number; v: number }>, step = 1, maxPoints = 48): string {
  // points a few ms apart are a hard cut (see joinAtCut): both ends stay, whatever the stride
  let pts = points.filter((_, i) => i % step === 0 || i === points.length - 1 || isStep(points, i));
  // The tripod keeps the value constant most of the time: collapse runs of (nearly) equal values to
  // their endpoints so a 60 s clip becomes a handful of segments instead of hundreds of nested if()s,
  // which ffmpeg's expression parser rejects.
  const collapsed: typeof pts = [];
  for (let i = 0; i < pts.length; i++) {
    const p = pts[i]!;
    const prev = collapsed[collapsed.length - 1];
    const prev2 = collapsed[collapsed.length - 2];
    if (prev && prev2 && Math.abs(prev.v - p.v) < 0.5 && Math.abs(prev2.v - prev.v) < 0.5)
      collapsed[collapsed.length - 1] = p; // extend the run
    else collapsed.push(p);
  }
  pts = collapsed;
  // keep the filter graph short: thin the points of the moves, never the two ends of a hard cut (that would make it a slide)
  if (pts.length > maxPoints) {
    const all = pts;
    const steps = all.filter((_, i) => isStep(all, i)).length;
    const stride = Math.ceil((all.length - steps) / Math.max(1, maxPoints - steps));
    let k = 0;
    pts = all.filter((_, i) => isStep(all, i) || i === all.length - 1 || k++ % stride === 0);
  }
  if (pts.length === 0) return "0";
  // one leaf per stretch between two points, then the last value; picked by a balanced tree of if()s, since ffmpeg's
  // parser gives up at about a hundred nested ones and a fast-cut clip has two points per cut
  const leaf = (i: number): string => {
    const a = pts[i]!;
    const b = pts[i + 1];
    if (!b) return a.v.toFixed(2);
    return `(${a.v.toFixed(2)}+(${(b.v - a.v).toFixed(2)})*(t-${a.t.toFixed(4)})/${Math.max(0.001, b.t - a.t).toFixed(4)})`;
  };
  const tree = (lo: number, hi: number): string => {
    if (lo === hi) return leaf(lo);
    const mid = Math.ceil((lo + hi) / 2);
    return `if(lt(t\\,${pts[mid]!.t.toFixed(4)})\\,${tree(lo, mid - 1)}\\,${tree(mid, hi)})`;
  };
  return tree(0, pts.length - 1);
}

// ---------- per-segment layouts ----------

export interface LayoutSegment {
  /** clip-relative seconds */
  start: number;
  end: number;
  decision: LayoutDecision;
}

/**
 * A clip is rarely one shot: a picture-in-picture intro cuts to a talking head, b-roll interrupts a
 * speaker. Split the clip at scene cuts and at changes in face presence, decide the layout for each
 * piece, then merge neighbours that agree. Pieces shorter than `minSeg` fold into their neighbour.
 */
export function segmentLayouts(
  samples: FaceSample[],
  config: LayoutConfig,
  sceneCuts: number[],
  duration: number,
  minSeg = 2.5,
  diag?: LayoutDiag,
): LayoutSegment[] {
  if (!samples.length || duration <= 0) return [];
  const cuts = sceneCuts.filter((c) => c > 0 && c < duration).sort((a, b) => a - b);
  // which shot each sample is in: smoothing never reads across a cut, since the next shot is a
  // different picture (a close-up beside a wide shot is not a flicker of the wide shot)
  const shot = samples.map((s) => cuts.filter((c) => c <= s.t + 1e-9).length);
  // per-sample framing state, smoothed over ±2 samples of the same shot
  const raw = samples.map((s) => {
    const big = !!s.box && s.box.y2 - s.box.y1 >= faceFloor(config.LAYOUT_MIN_FACE_SIZE, config);
    const two = !!secondPerson(s, config);
    return isCrowd(s, config) ? "crowd" : two ? "split" : big ? "face" : "none";
  });
  type State = (typeof raw)[number];
  const window = (i: number, r: number): State[] => {
    const out: State[] = [];
    for (let j = Math.max(0, i - r); j <= Math.min(raw.length - 1, i + r); j++) if (shot[j] === shot[i]) out.push(raw[j]!);
    return out;
  };
  // a second speaker who briefly disappears (drinks, turns away, leans out) shouldn't flip the
  // layout: "split" holds while two faces were seen in ≥35% of the surrounding ±3 s of this shot
  const hold = Math.max(2, Math.round(3 * (samples.length > 1 ? (samples.length - 1) / Math.max(0.01, samples.at(-1)!.t - samples[0]!.t) : 4)));
  const state = raw.map((_, i) => {
    const wide = window(i, hold);
    if (wide.filter((w) => w === "split").length / wide.length >= 0.35 && !wide.some((w) => w === "crowd")) return "split" as const;
    const counts: Record<State, number> = { face: 0, split: 0, none: 0, crowd: 0 };
    for (const w of window(i, 2)) counts[w]++;
    return Object.entries(counts).sort((a, b) => b[1] - a[1])[0]![0] as State;
  });
  const bounds = new Set<number>([0, duration, ...cuts]);
  for (let i = 1; i < state.length; i++) {
    if (state[i] === state[i - 1]) continue;
    const t = samples[i]!.t;
    const near = cuts.find((c) => Math.abs(c - t) <= 1.0);
    bounds.add(near ?? t);
  }
  let edges = [...bounds].sort((a, b) => a - b);
  // drop boundaries that would create pieces shorter than minSeg; a detected cut is a real edge and
  // may bound a piece as short as MIN_SHOT_SEC (the layout follows the editor's cutting)
  const isCut = new Set(cuts);
  const minFor = (e: number) => (isCut.has(e) ? Math.min(minSeg, MIN_SHOT_SEC) : minSeg);
  const kept: number[] = [edges[0]!];
  for (let i = 1; i < edges.length; i++) {
    const e = edges[i]!;
    const isLast = i === edges.length - 1;
    if (e - kept[kept.length - 1]! < minFor(e) && !isLast) continue;
    if (isLast && e - kept[kept.length - 1]! < MIN_SHOT_SEC && kept.length > 1) kept.pop();
    kept.push(e);
  }
  edges = kept;
  const report = contentRunReport(samples, duration, cuts);
  const runs = report.runs;
  if (diag) {
    diag.candidates.push(...report.candidates);
    diag.voting += report.voting;
    diag.frames += samples.length;
  }
  const segs: LayoutSegment[] = [];
  for (let i = 0; i + 1 < edges.length; i++) {
    const start = edges[i]!;
    const end = edges[i + 1]!;
    // a region stack only exists inside the runs where the region was seen: cut the piece at the run's
    // edges, so a leading or trailing sliver stays the plain face crop (never half the room on top)
    const pieces: Array<{ a: number; b: number; run?: ContentRun }> = [];
    let t = start;
    for (const r of runs) {
      const a = Math.max(r.start, start);
      const b = Math.min(r.end, end);
      if (b - a <= 0.01) continue;
      if (a - t > 0.01) pieces.push({ a: t, b: a });
      pieces.push({ a, b, run: r });
      t = b;
    }
    if (end - t > 0.01) pieces.push({ a: t, b: end });
    for (const p of pieces) {
      const inside = samples.filter((s) => s.t >= p.a && s.t < p.b);
      const near = inside.length ? inside : [samples.reduce((best, s) => (Math.abs(s.t - p.a) < Math.abs(best.t - p.a) ? s : best))];
      const cutsIn = cuts.filter((c) => c > p.a && c <= p.b); // with the one it ends on: a last sample already past it is no jump of its own (`trackBreaks`)
      if (p.run) {
        const d = contentDecision(
          samples.filter((s) => s.t >= p.run!.start && s.t < p.run!.end),
          config,
          cuts.filter((c) => c > p.run!.start && c < p.run!.end),
        );
        if (diag)
          diag.decisions.push({ start: Number(p.run.start.toFixed(2)), end: Number(p.run.end.toFixed(2)), content: !!d.content, signals: d.contentSignals });
        if (d.content) {
          const track = d.track.filter((pt) => pt.t >= p.a - 1e-6 && pt.t < p.b);
          segs.push({ start: p.a, end: p.b, decision: { ...d, track: track.length ? track : d.track.slice(0, 1) } });
          continue;
        }
      }
      segs.push({ start: p.a, end: p.b, decision: decideLayout(near, config, cutsIn, { content: false }) });
    }
  }
  // a short one-face stretch beside a split, where the visible face IS one of the split's speakers
  // (same place, same size), is the same two-person shot with the other speaker momentarily
  // undetected (drinking, turned away): keep it split instead of flipping layouts for a few seconds
  for (let i = 0; i < segs.length; i++) {
    const sg = segs[i]!;
    if (sg.decision.layout !== "face" || sg.end - sg.start > 8 || !sg.decision.track.length) continue;
    // a neighbour across a scene cut is another shot, not the same shot with a face missing
    const nb = [segs[i - 1], segs[i + 1]].find(
      (n) => n?.decision.layout === "split" && n.decision.track2?.length && !isCut.has(n.start === sg.end ? sg.end : sg.start),
    );
    if (!nb) continue;
    const me = trackCenter(sg.decision.track);
    const a = trackCenter(nb.decision.track);
    const b = trackCenter(nb.decision.track2);
    const [sa, sb] = nb.decision.speakerSizes ?? [nb.decision.faceSize, nb.decision.faceSize];
    const same = (c: { x: number }, size: number) =>
      Math.abs(c.x - me.x) < 0.08 && Math.abs(size - sg.decision.faceSize) <= 0.4 * Math.max(size, sg.decision.faceSize);
    if (!same(a, sa) && !same(b, sb)) continue;
    segs[i] = {
      ...sg,
      decision: { ...nb.decision, reason: `${nb.decision.reason}; held through ${Math.round(sg.end - sg.start)}s with one speaker undetected` },
    };
  }
  // merge neighbours with the same layout, then give a shot too short for a layout of its own its neighbour's
  const merged = settleLayouts(mergeFramings(holdFaceThroughStacks(segs, cuts), cuts), samples, config, cuts);
  // a merged stack keeps its first piece's decision; when that piece alone had too few tile probes
  // (the detector lost the webcam face for a while) the webcam tile is looked for over the whole span
  for (const seg of merged) {
    if (seg.decision.layout !== "stack" || seg.decision.tile || !isFullFrame(seg.decision.content)) continue;
    const { reasonSuffix, ...stack } = webcamStack(samples.filter((s) => s.t >= seg.start && s.t < seg.end));
    if (stack.tile) seg.decision = { ...seg.decision, ...stack, reason: `${seg.decision.reason}${reasonSuffix}` };
  }
  // a picture inset between bars (a phone video in a 16:9 edit) is shown on its own, whatever the
  // faces inside it said: the bars are not part of the shot, and a face crop drifts onto them
  const aspect = config.srcAspect ?? 16 / 9;
  const insets = insetRuns(samples, duration, cuts, aspect);
  if (!insets.length) return merged;
  const out = overrideRuns(merged, insets, (r) => ({ ...staticDecision("fit", insetReason(r, aspect)), inset: r.region }));
  return out.reduce<LayoutSegment[]>((acc, seg) => {
    const last = acc[acc.length - 1];
    if (last && sameFraming(last.decision, seg.decision)) last.end = seg.end;
    else acc.push(seg);
    return acc;
  }, []);
}

/** `b` appended to `a` as one decision, its tracks joined: with a step when `at` is a scene cut, as they come within one shot. */
function joinDecisions(a: LayoutDecision, b: LayoutDecision, at: number, cuts: number[]): LayoutDecision {
  const cut = cuts.find((c) => Math.abs(c - at) < 0.002);
  const join = (p: LayoutDecision["track"], q: LayoutDecision["track"]) => (cut === undefined ? [...p, ...q] : joinAtCut(p, q, cut));
  return { ...a, track: join(a.track, b.track), track2: a.track2 && b.track2 ? join(a.track2, b.track2) : a.track2 };
}

/** Neighbours with the same framing (`sameFraming`) as one segment, their tracks joined. */
function mergeFramings(segs: LayoutSegment[], cuts: number[]): LayoutSegment[] {
  const merged: LayoutSegment[] = [];
  for (const seg of segs) {
    const last = merged[merged.length - 1];
    if (last && sameFraming(last.decision, seg.decision)) {
      last.end = seg.end;
      last.decision = joinDecisions(last.decision, seg.decision, seg.start, cuts);
    } else merged.push({ ...seg, decision: { ...seg.decision } });
  }
  return merged;
}

/**
 * Shortest stretch an automatic layout keeps on its own. A multi-camera show cuts every 1-3 s between a host's
 * close-up, a two-shot of the guests and a wide shot; giving every shot its own layout flips the output between a
 * face crop, a split, a stack and the whole frame every second or two (13 layout changes in 30 s of a Bad Friends
 * episode). A shot under this takes a neighbour's layout when that layout can show it (`canShow`), framed on the
 * shot's own faces; a shot no neighbour can show keeps its layout (a close-up between two splits is not split).
 */
export const MIN_LAYOUT_SEC = 2;
/**
 * A layout between two stretches of one other layout (a two-shot between two close-ups of the same host) gives way
 * to it when it is shorter than this and that layout can show it: one switch out and one back for under 3 s.
 */
const BLIP_SEC = 3;

/**
 * Whether `target`'s layout can frame a shot decided as `d` without losing the shot: the whole frame (`fit`)
 * shows anything; a face crop shows the lead person of a two-shot or a speaker the small-face rule stacked; the
 * whole frame over the face (`stack`) shows a close-up or a two-shot. Never a split over a shot without two
 * people, a crop over a crowd, an app screen or a slide, nor an inset or a subject crop over anything else.
 */
function canShow(target: LayoutDecision, d: LayoutDecision): boolean {
  if (sameFraming(target, d)) return true;
  if (target.inset || target.focus || d.inset) return false;
  const plainStack = (x: LayoutDecision) => x.layout === "stack" && isFullFrame(x.content) && !x.tile;
  switch (target.layout) {
    case "fit":
      return true;
    case "face":
      return d.layout === "split" || plainStack(d);
    case "stack":
      return plainStack(target) && (d.layout === "face" || d.layout === "split");
    default:
      return false;
  }
}

/**
 * Hysteresis for automatic layouts across shots: segments shorter than MIN_LAYOUT_SEC (but the first and the last,
 * which may be longer shots cut by the clip's edges), and A-B-A blips shorter than BLIP_SEC between two face crops,
 * splits or stacks, take a neighbour's layout when it can show them (`canShow`), re-framed on their own samples
 * (`forcedDecision`: a face crop on the lead seat, the whole frame over the face). The shortest goes first;
 * where both neighbours can take it, the one that also matches the other side wins, then the longer one.
 * Layout still changes at a cut between shots that last; within a shot it changes only on a sustained change in
 * the faces (`segmentLayouts`' `minSeg`), and between talkers only on active speaker detection's turns.
 */
function settleLayouts(segs: LayoutSegment[], samples: FaceSample[], config: LayoutConfig, cuts: number[]): LayoutSegment[] {
  let out = segs;
  for (let guard = 0; guard < 64 && out.length > 1; guard++) {
    let best: { i: number; sg: LayoutSegment; into: LayoutSegment } | undefined;
    let bestDur = Number.POSITIVE_INFINITY;
    for (const [i, sg] of out.entries()) {
      const dur = sg.end - sg.start;
      if (dur >= bestDur) continue;
      const prev = out[i - 1];
      const next = out[i + 1];
      // the whole frame takes a blip only under MIN_LAYOUT_SEC: a 2.5 s close-up between two crowd shots stays a close-up
      const blip = !!prev && !!next && sameFraming(prev.decision, next.decision) && prev.decision.layout !== "fit" && dur < BLIP_SEC;
      // a piece at the clip's edge may be the end of a longer shot cut by the clip: only a blip moves it
      const edge = i === 0 || i === out.length - 1;
      if ((dur >= MIN_LAYOUT_SEC || edge) && !blip) continue;
      const fits = [prev, next].filter((n): n is LayoutSegment => !!n && canShow(n.decision, sg.decision));
      if (!fits.length) continue;
      const into = blip && prev && fits.includes(prev) ? prev : fits.sort((a, b) => b.end - b.start - (a.end - a.start))[0];
      if (!into) continue;
      best = { i, sg, into };
      bestDur = dur;
    }
    if (!best) break;
    const { i: at, sg, into } = best;
    const d = held(into.decision, sg, samples, config, cuts);
    out = mergeFramings(
      out.map((s, i) => (i === at ? { ...s, decision: d } : s)),
      cuts,
    );
  }
  return out;
}

/** `target`'s layout over the shot `sg`, framed on its own samples (`settleLayouts`). */
function held(target: LayoutDecision, sg: LayoutSegment, samples: FaceSample[], config: LayoutConfig, cuts: number[]): LayoutDecision {
  const dur = Math.round((sg.end - sg.start) * 10) / 10;
  const note = `${target.layout} held through a ${dur}s shot (${sg.decision.reason})`;
  if (target.layout === "fit") return { ...staticDecision("fit", note), faceCount: sg.decision.faceCount };
  const inside = samples.filter((s) => s.t >= sg.start && s.t < sg.end);
  const d = forcedDecision(
    inside,
    target.layout,
    config,
    cuts.filter((c) => c > sg.start && c <= sg.end),
  );
  // the seats are for a forced face crop's active speaker detection; an automatic face crop shows the lead seat
  return { ...d, seats: undefined, reason: note };
}

/**
 * A whole-frame stack (the small-face rule: the frame on top, the face below) right beside a face crop of the
 * same person, with no scene cut between them, is the same shot with the speaker a little farther from the
 * camera or the face detector measuring them a little smaller (a stand-up stepping back from the mic). Keep
 * the face crop through it instead of flipping layouts for a few seconds: the stack is folded into its face
 * neighbour. Same person = the crops sit within 0.1 of the width of each other at the shared edge and the
 * face sizes are within 40% (the rule that holds a split through a missed face). Runs in `segmentLayouts`
 * and again after active speaker detection, which turns a split with one talker into a face crop. A manual
 * or adjusted section, a webcam tile and a content region (an app screen, a title card) are left alone.
 */
export function holdFaceThroughStacks<S extends LayoutSegment & { manual?: boolean; adjust?: SectionAdjust | undefined }>(segments: S[], cuts: number[]): S[] {
  const out = segments.slice();
  const xAt = (track: LayoutDecision["track"], t: number) => minBy(track, (p) => Math.abs(p.t - t))?.x ?? 0.5;
  for (let i = 0; i < out.length; i++) {
    const sg = out[i];
    if (!sg) continue;
    const d = sg.decision;
    if (d.layout !== "stack" || sg.manual || d.tile || !isFullFrame(d.content) || !d.track.length) continue;
    for (const j of [i - 1, i + 1]) {
      const nb = out[j];
      if (!nb || nb.manual || nb.decision.layout !== "face" || !nb.decision.track.length || !sameAdjust(nb.adjust, sg.adjust)) continue;
      const edge = j < i ? sg.start : sg.end;
      if (cuts.some((c) => Math.abs(c - edge) < 0.05)) continue;
      const [ds, ns] = [d.faceSize, nb.decision.faceSize];
      if (Math.abs(xAt(d.track, edge) - xAt(nb.decision.track, edge)) >= 0.1 || Math.abs(ds - ns) > 0.4 * Math.max(ds, ns)) continue;
      const held: S = {
        ...nb,
        start: Math.min(nb.start, sg.start),
        end: Math.max(nb.end, sg.end),
        decision: {
          ...nb.decision,
          track: j < i ? [...nb.decision.track, ...d.track] : [...d.track, ...nb.decision.track],
          reason: `${nb.decision.reason}; held through ${Math.round(sg.end - sg.start)}s with the face smaller`,
        },
      };
      out.splice(Math.min(i, j), 2, held);
      i = Math.min(i, j) - 1;
      break;
    }
  }
  return out;
}

/**
 * Replace what `segments` decided inside each run with the run's own decision (`decide`). A sliver of
 * a segment under `minPiece` before a run folds into it, one after a run folds into the run before
 * it; a segment no run touches is kept whole, however short. `keep` leaves a segment alone.
 */
export function overrideRuns<S extends { start: number; end: number; decision: LayoutDecision }, R extends { start: number; end: number }>(
  segments: S[],
  runs: R[],
  decide: (run: R) => LayoutDecision,
  keep: (segment: S) => boolean = () => false,
  minPiece = 1.5,
): S[] {
  if (!runs.length) return segments;
  const out: S[] = [];
  for (const sg of segments) {
    if (keep(sg)) {
      out.push(sg);
      continue;
    }
    let t = sg.start;
    for (const run of runs) {
      const a = Math.max(run.start, sg.start);
      const b = Math.min(run.end, sg.end);
      if (b - a < minPiece) continue;
      if (a - t >= minPiece) out.push({ ...sg, start: t, end: a });
      const from = a - t < minPiece ? t : a;
      out.push({ ...sg, start: from, end: b, decision: decide(run) });
      t = b;
    }
    if (t === sg.start || sg.end - t >= minPiece) out.push({ ...sg, start: t, end: sg.end });
    else out[out.length - 1]!.end = sg.end;
  }
  return out;
}

/** What the content-region logic saw and decided in one `segmentLayouts` call (debug log). */
export interface LayoutDiag {
  frames: number;
  /** frames that voted for a region */
  voting: number;
  candidates: RunCandidate[];
  /** the decision made for each kept run */
  decisions: Array<{ start: number; end: number; content: boolean; signals?: ContentSignals | undefined }>;
}
export const newLayoutDiag = (): LayoutDiag => ({ frames: 0, voting: 0, candidates: [], decisions: [] });

/** Same layout, for a stack the same kind of region (content on the left and on the right are different framings), for a fit the same inset (or none). */
export function sameFraming(a: LayoutDecision, b: LayoutDecision): boolean {
  if (a.layout !== b.layout) return false;
  const kind = (d: LayoutDecision) => (isFullFrame(d.content) ? "full" : (contentSide(d.content!) ?? "inset"));
  if (kind(a) !== kind(b) || !!a.inset !== !!b.inset || a.focus !== b.focus) return false;
  // two insets are one framing when their bounds agree (the same phone video across a cut)
  return !a.inset || !b.inset || (["x1", "y1", "x2", "y2"] as const).every((k) => Math.abs(a.inset![k] - b.inset![k]) <= 0.02);
}

/**
 * A track as a render draws it over one piece: on the piece's own clock, t = 0 on its first frame (the output frame
 * nearest its start, as ffmpeg's `trim` takes it), with the steps between frames.
 */
export function localTrack(track: LayoutDecision["track"], start: number, end: number): LayoutDecision["track"] {
  const zero = Math.round(start * CLIP_FPS) / CLIP_FPS;
  const pts = stepsBetweenFrames(track)
    .filter((p) => p.t >= zero - 0.001 && p.t <= end + 0.01)
    .map((p) => ({ ...p, t: Math.max(0, p.t - zero) }));
  // the piece's own clock starts at 0: hold the first position back to it (no extrapolating before the first sample)
  if (pts.length && pts[0]!.t > 0.001) pts.unshift({ t: 0, x: pts[0]!.x, y: pts[0]!.y });
  if (!pts.length) {
    const nearest = track.reduce<LayoutDecision["track"][number] | undefined>(
      (best, p) => (!best || Math.abs(p.t - start) < Math.abs(best.t - start) ? p : best),
      undefined,
    );
    return nearest ? [{ t: 0, x: nearest.x, y: nearest.y }] : [];
  }
  return pts;
}

/** Make a layout chain's internal labels unique so several chains can live in one filtergraph. */
export function suffixLabels(chain: string, suffix: string, input: string): string {
  return chain.replace(/\[([a-z][a-z0-9]*)\]/g, (_m, name: string) => `[${name}_${suffix}]`).replace("[0:v]", input);
}

// ---------- user-forced sections ----------

export type TimelineMode = "auto" | Layout;

/**
 * The user's per-pane adjustments of a section: offsets are relative to the followed face, a subject
 * picks which face the pane follows (pane 1 = the only pane or the top of a split, pane 2 = the bottom).
 */
export interface SectionAdjust {
  offsetX?: number | undefined;
  offsetY?: number | undefined;
  offsetX2?: number | undefined;
  offsetY2?: number | undefined;
  subjectX?: number | undefined;
  subjectX2?: number | undefined;
  /** a fixed crop for pane 1 / pane 2: exactly this part of the source, instead of a face-sized crop around the followed face */
  crop?: ContentRegion | undefined;
  crop2?: ContentRegion | undefined;
  /** stack: the part of the frame shown on top, instead of the whole frame or the detected content region */
  contentCrop?: ContentRegion | undefined;
}
const ADJUST_NUMBERS = ["offsetX", "offsetY", "offsetX2", "offsetY2", "subjectX", "subjectX2"] as const;
const ADJUST_REGIONS = ["crop", "crop2", "contentCrop"] as const;
/** Only the adjustment fields that do something, or undefined when there are none. */
export function cleanAdjust(a: SectionAdjust | undefined): SectionAdjust | undefined {
  if (!a) return undefined;
  const out: SectionAdjust = {};
  for (const k of ADJUST_NUMBERS) {
    const v = a[k];
    if (v === undefined) continue;
    if (k.startsWith("subject") ? Number.isFinite(v) : Math.abs(v) >= 1e-4) out[k] = v;
  }
  for (const k of ADJUST_REGIONS) {
    const r = a[k];
    if (r && r.x2 > r.x1 && r.y2 > r.y1) out[k] = r;
  }
  return Object.keys(out).length ? out : undefined;
}
const sameAdjust = (a: SectionAdjust | undefined, b: SectionAdjust | undefined) =>
  JSON.stringify(cleanAdjust(a) ?? null) === JSON.stringify(cleanAdjust(b) ?? null);

/** A clip-relative stretch of time with the framing mode that applies to it. */
export interface TimelinePiece {
  start: number;
  end: number;
  mode: TimelineMode;
  manual: boolean;
  adjust?: SectionAdjust;
}

/**
 * Cover [0, duration] with the user's sections (clip-relative) and the default mode in the gaps.
 * Later sections win where they overlap; slivers under 0.1 s are dropped.
 */
export function coverTimeline(
  duration: number,
  sections: Array<{ start: number; end: number; mode: TimelineMode } & SectionAdjust>,
  defaultMode: TimelineMode,
  defaultAdjust?: SectionAdjust,
): TimelinePiece[] {
  const clean = sections
    .map((s) => ({ start: Math.max(0, s.start), end: Math.min(duration, s.end), mode: s.mode, adjust: cleanAdjust(s) }))
    .filter((s) => s.end - s.start >= 0.1);
  // the project's framing (mode and adjustment) covers the time no section claims
  const fallbackAdjust = cleanAdjust(defaultAdjust);
  const edges = [...new Set([0, duration, ...clean.flatMap((s) => [s.start, s.end])])].sort((a, b) => a - b);
  const out: TimelinePiece[] = [];
  for (let i = 0; i + 1 < edges.length; i++) {
    const a = edges[i]!;
    const b = edges[i + 1]!;
    if (b - a < 0.1) continue;
    const mid = (a + b) / 2;
    const hit = [...clean].reverse().find((s) => s.start <= mid && s.end >= mid);
    const mode = hit?.mode ?? defaultMode;
    const manual = !!hit && hit.mode !== "auto";
    const adjust = hit ? hit.adjust : fallbackAdjust;
    const last = out[out.length - 1];
    if (last && last.mode === mode && last.manual === manual && sameAdjust(last.adjust, adjust)) last.end = b;
    else out.push({ start: a, end: b, mode, manual, ...(adjust ? { adjust } : {}) });
  }
  return out.length ? out : [{ start: 0, end: duration, mode: defaultMode, manual: false, ...(fallbackAdjust ? { adjust: fallbackAdjust } : {}) }];
}

/**
 * The track of the person at `subjectX`: every sample's nearest box, kept by continuity like
 * `assignPair`, smoothed by the tripod. When the face is missing in most samples (nobody there,
 * or the detector cannot see them) the pane becomes a fixed crop at `subjectX` instead of drifting
 * to whoever the detector found elsewhere.
 */
export function subjectTrack(
  samples: FaceSample[],
  subjectX: number,
  sceneCuts: number[],
  start: number,
  opts = { reach: 0.15, minSeen: 0.3 },
  view: { layout?: Layout | undefined; srcAspect?: number | undefined } = {},
): { track: LayoutDecision["track"]; size: number; fixed: boolean } {
  const cx = (b: FaceBox) => (b.x1 + b.x2) / 2;
  let at = subjectX;
  const picked: FaceSample[] = [];
  let seen = 0;
  for (const s of samples) {
    let best: FaceBox | null = null;
    for (const b of s.boxes) if (Math.abs(cx(b) - at) <= opts.reach && (!best || Math.abs(cx(b) - at) < Math.abs(cx(best) - at))) best = b;
    if (best) {
      at = cx(best);
      seen++;
    }
    picked.push({ t: s.t, box: best, boxes: [] });
  }
  if (!samples.length || seen / samples.length < opts.minSeen) return { track: [{ t: start, x: subjectX, y: 0.45 }], size: 0, fixed: true };
  const size = median(picked.filter((s) => s.box).map((s) => s.box!.y2 - s.box!.y1));
  return { track: tripodTrack(picked, sceneCuts, view), size: Number(size.toFixed(3)), fixed: false };
}

export function staticDecision(layout: Layout, reason: string): LayoutDecision {
  return { layout, reason, faceRatio: 0, faceSize: 0, track: [], faceCount: 0 };
}

/**
 * The stack for a small or corner speaker: the whole frame on top and the speaker below, unless the
 * speaker is a webcam tile whose edges were found in enough frames (`aggregateTile`). Then the
 * bottom pane is the tile alone, and when the tile sits in a flat band along a frame edge (a black
 * column beside the slides) the top pane is the frame without that band, so the speaker is not
 * shown twice. `reason` is a suffix for the caller's reason.
 */
function webcamStack(samples: FaceSample[]): Pick<LayoutDecision, "layout" | "content" | "tile"> & { reasonSuffix: string } {
  const found = aggregateTile(samples);
  if (!found) return { layout: "stack", content: FULL_FRAME, reasonSuffix: "" };
  return { layout: "stack", content: found.band ? tileContent(found.tile, found.band) : FULL_FRAME, tile: found.tile, reasonSuffix: `; ${tileReason(found)}` };
}

/** A face centred above this height (fraction of the frame from the top) is weighed down by `leadSeat`: a drummer on a riser, the back row. */
const HIGH_FACE = 0.2;

/**
 * Which of two seats (`assignPair`) one crop shows when the shot has two people and the user asked for one
 * crop (a forced "Follow speaker" or "Screen + speaker") before anything says who talks. Each frame scores a
 * seat by its face's height times how near the centre it sits (1 at the middle, 0 at a side edge), times
 * up to half off for a face centred high in the frame (above HIGH_FACE); summed over the frames, so screen
 * time counts too. On a stage show the person at the mic stands in the middle and the band sits behind and
 * to the side: in two Kill Tony shots whose drummer's face was 0.85-0.97 of the comic's height, the drummer's
 * seat scored under half the comic's. A seated two-shot with both people at the same distance from the
 * centre is decided by size and screen time. Active speaker detection may still move the crop (`speakerPlan`).
 */
export function leadSeat(pair: { a: FaceSample[]; b: FaceSample[] }): 0 | 1 {
  return seatWeight(pair.b) > seatWeight(pair.a) ? 1 : 0;
}

/** `leadSeat`'s score of one seat's samples. */
function seatWeight(xs: FaceSample[]): number {
  return xs.reduce((sum, s) => {
    if (!s.box) return sum;
    const cx = (s.box.x1 + s.box.x2) / 2;
    const cy = (s.box.y1 + s.box.y2) / 2;
    const centre = 1 - Math.min(1, Math.abs(cx - 0.5) / 0.5);
    return sum + (s.box.y2 - s.box.y1) * centre * clamp(cy / HIGH_FACE, 0.5, 1);
  }, 0);
}

/** A face seen in less of a shot than this is passing through, not a seat. */
const SEAT_SEEN = 0.25;
/** A face under this share of the biggest seat's height is in the background (an audience, a crowd), not a seat. */
const SEAT_SIZE = 0.5;
/** At most this many seats per shot: active speaker detection scores each. */
const MAX_SEATS = 4;

/**
 * The people of one shot, for a forced face crop: each face track (`createFaceTracker` ids; a track that ends
 * and one that starts where it was, without overlapping it, are the same person after a missed detection) seen
 * in at least SEAT_SEEN of the shot's samples and at least SEAT_SIZE of the biggest one's height, lead seat
 * first (`seatWeight`), at most MAX_SEATS. Unlike `assignPair` this is not limited to two people, so a panel of
 * three is three seats rather than whichever face is the largest in each frame.
 */
export function shotSeats(samples: FaceSample[], sceneCuts: number[] = [], srcAspect?: number): Seat[] {
  if (!samples.length) return [];
  const cx = (b: FaceBox) => (b.x1 + b.x2) / 2;
  const cy = (b: FaceBox) => (b.y1 + b.y2) / 2;
  type Group = { hits: Map<number, FaceBox>; last: number; lastBox: FaceBox };
  const groups: Group[] = [];
  const byId = new Map<number | string, Group>();
  for (const [i, s] of samples.entries()) {
    for (const b of s.boxes) {
      // a box without a tracker id joins the group nearest to it in the previous sample, else starts one
      let id: number | string | undefined = b.track;
      if (id === undefined) {
        const near = groups.find((g) => g.last === i - 1 && Math.abs(cx(g.lastBox) - cx(b)) < 0.08 && Math.abs(cy(g.lastBox) - cy(b)) < 0.1);
        id = [...byId.entries()].find(([, g]) => g === near)?.[0] ?? `u${i}:${cx(b).toFixed(3)}`;
      }
      let g = byId.get(id);
      if (!g) {
        // a new track where an ended one was (and not alongside it) is that person again
        g = groups.find((q) => q.last < i && Math.abs(cx(q.lastBox) - cx(b)) < 0.1 && Math.abs(cy(q.lastBox) - cy(b)) < 0.1);
        if (!g) groups.push((g = { hits: new Map(), last: i, lastBox: b }));
        byId.set(id, g);
      }
      if (g.hits.has(i)) continue;
      g.hits.set(i, b);
      g.last = i;
      g.lastBox = b;
    }
  }
  const height = (g: Group) => median([...g.hits.values()].map((b) => b.y2 - b.y1));
  const kept = groups.filter((g) => g.hits.size >= SEAT_SEEN * samples.length);
  const biggest = Math.max(0, ...kept.map(height));
  return kept
    .filter((g) => height(g) >= SEAT_SIZE * biggest)
    .map((g) => {
      const own: FaceSample[] = samples.map((s, i) => ({ t: s.t, box: g.hits.get(i) ?? null, boxes: [] }));
      return {
        track: tripodTrack(own, sceneCuts, { srcAspect }),
        path: smoothTrack(own, 3).map((p) => ({ t: p.t, x: p.x })),
        size: Number(height(g).toFixed(3)),
        seen: Number((g.hits.size / samples.length).toFixed(2)),
        weight: Number(seatWeight(own).toFixed(3)),
      };
    })
    .sort((a, b) => b.weight - a.weight)
    .slice(0, MAX_SEATS);
}

/** Use the detector's tracks but force the layout the user asked for. */
export function forcedDecision(samples: FaceSample[], layout: Layout, config: LayoutConfig, sceneCuts: number[]): LayoutDecision {
  if (!samples.length || !samples.some((s) => s.box))
    return staticDecision(layout === "face" || layout === "split" || layout === "stack" ? "center" : layout, "manual (no face found, centre crop)");
  const decided = decideLayout(samples, config, sceneCuts);
  // "Follow speaker": the people of the shot as seats (two, or a panel of three), the crop on the lead seat until
  // active speaker detection says who talks (`followTalker`, which drops the seats). Never the largest face of
  // each frame, which hops between people of about the same size.
  if (layout === "face") {
    const seats = shotSeats(samples, sceneCuts, config.srcAspect);
    const lead = seats[0];
    if (lead) {
      const at = (s: Seat) => `${Math.round(trackCenter(s.track).x * 100)}%`;
      const others = seats.slice(1).map(at);
      return {
        ...decided,
        layout,
        track: lead.track,
        track2: undefined,
        speakerSizes: undefined,
        faceSize: lead.size,
        seats,
        reason: others.length
          ? `manual; the face at ${at(lead)} of ${seats.length} (nearer the centre or larger than the ones at ${others.join(", ")})`
          : "manual",
        content: undefined,
        contentSignals: undefined,
        tile: undefined,
      };
    }
  }
  // two people in the shot but one crop asked for: the crop shows the lead seat, not whichever sits on the left
  const base = layout === "stack" ? oneSeat(decided, samples) : decided;
  if (layout === "split" && !base.track2) {
    const pair = assignPair(samples);
    const split = { srcAspect: config.srcAspect, layout: "split" as const };
    return {
      ...base,
      layout,
      reason: "manual",
      track: tripodTrack(pair.a, sceneCuts, split),
      track2: tripodTrack(pair.b, sceneCuts, split),
      speakerSizes: pairSizes(pair),
    };
  }
  // a forced Stack is the whole frame on top: the detected content region only applies to the automatic choice.
  // A webcam tile is not a content region but the speaker's own bounds, so it applies to a forced stack too.
  if (layout === "stack") {
    const { reasonSuffix, ...stack } = webcamStack(samples);
    return { ...base, ...stack, reason: `manual${reasonSuffix}`, contentSignals: undefined };
  }
  return { ...base, layout, reason: base.reason.startsWith("manual") ? base.reason : "manual", content: undefined, contentSignals: undefined, tile: undefined };
}

/** A two-seat decision (`track2`) narrowed to the `leadSeat` for one crop. */
function oneSeat(d: LayoutDecision, samples: FaceSample[]): LayoutDecision {
  if (!d.track2?.length) return d;
  const pair = assignPair(samples);
  const seat = leadSeat(pair);
  const [sa, sb] = d.speakerSizes ?? pairSizes(pair);
  const [track, track2, sizes] = seat === 0 ? [d.track, d.track2, [sa, sb] as [number, number]] : [d.track2, d.track, [sb, sa] as [number, number]];
  const at = (tr: LayoutDecision["track"]) => Math.round(trackCenter(tr).x * 100);
  return {
    ...d,
    track,
    track2: undefined,
    speakerSizes: undefined,
    faceSize: sizes[0],
    reason: `manual; the face at ${at(track)}% of two (nearer the centre or larger than the one at ${at(track2)}%)`,
  };
}

function shiftDecision(d: LayoutDecision, by: number): LayoutDecision {
  const sh = (tr: LayoutDecision["track"]) => tr.map((p) => ({ ...p, t: p.t + by }));
  return { ...d, track: sh(d.track), track2: d.track2 ? sh(d.track2) : undefined };
}

export interface ResolvedSegment extends LayoutSegment {
  manual: boolean;
  adjust?: SectionAdjust | undefined;
  /** what a subject request came to, per pane */
  subject?: "followed" | "fixed";
  subject2?: "followed" | "fixed";
}

/**
 * Apply the user's adjustments to a decision: a subject re-assigns the pane's track to the person
 * at that x (or fixes the crop there), then the pane's offset shifts the crop relative to what it
 * follows. Pane 1 moves `track`, pane 2 moves `track2`. A fixed crop on a pane makes its subject and
 * offset moot (the renderer shows the crop itself, `FrameGeometry.crop`); a stack's `contentCrop`
 * replaces the content region. Whole-frame layouts take only a crop.
 */
export function adjustDecision(
  d: LayoutDecision,
  adjust: SectionAdjust | undefined,
  samples: FaceSample[],
  sceneCuts: number[],
  start: number,
  srcAspect?: number,
): { decision: LayoutDecision; subject?: "followed" | "fixed"; subject2?: "followed" | "fixed" } {
  const a = cleanAdjust(adjust);
  if (!a || d.layout === "none" || (d.layout === "fit" && !a.crop)) return { decision: d };
  let out: LayoutDecision = { ...d };
  let subject: "followed" | "fixed" | undefined;
  let subject2: "followed" | "fixed" | undefined;
  const notes: string[] = [];
  if (a.crop) {
    // the pane is this part of the source, not a window around a face: nothing to follow, no tile to show
    notes.push("fixed crop");
    out = { ...out, tile: undefined };
  }
  if (a.crop2 && d.layout === "split") notes.push("bottom: fixed crop");
  if (a.contentCrop && d.layout === "stack") {
    out = { ...out, content: a.contentCrop };
    notes.push("top: fixed crop");
  }
  if (d.layout === "fit") {
    if (notes.length) out = { ...out, reason: `${out.reason}; ${notes.join("; ")}` };
    return { decision: out };
  }
  if (a.subjectX !== undefined && !a.crop) {
    const s = subjectTrack(samples, a.subjectX, sceneCuts, start, undefined, { layout: d.layout, srcAspect });
    subject = s.fixed ? "fixed" : "followed";
    out = {
      ...out,
      track: s.track,
      ...(s.size ? { faceSize: s.size, ...(out.speakerSizes ? { speakerSizes: [s.size, out.speakerSizes[1]] as [number, number] } : {}) } : {}),
    };
    notes.push(s.fixed ? `no face at ${Math.round(a.subjectX * 100)}%, fixed crop` : `following the person at ${Math.round(a.subjectX * 100)}%`);
  }
  if (a.subjectX2 !== undefined && d.layout === "split" && !a.crop2) {
    const s = subjectTrack(samples, a.subjectX2, sceneCuts, start, undefined, { layout: d.layout, srcAspect });
    subject2 = s.fixed ? "fixed" : "followed";
    out = { ...out, track2: s.track, ...(s.size ? { speakerSizes: [out.speakerSizes?.[0] ?? out.faceSize, s.size] as [number, number] } : {}) };
    notes.push(
      s.fixed ? `bottom: no face at ${Math.round(a.subjectX2 * 100)}%, fixed crop` : `bottom: following the person at ${Math.round(a.subjectX2 * 100)}%`,
    );
  }
  const shift = (tr: LayoutDecision["track"], dx = 0, dy = 0) =>
    dx || dy ? tr.map((p) => ({ ...p, x: clamp(p.x + dx, 0, 1), y: clamp(p.y + dy, 0, 1) })) : tr;
  if ((a.offsetX || a.offsetY) && !a.crop) {
    out = {
      ...out,
      track: out.track.length
        ? shift(out.track, a.offsetX, a.offsetY)
        : [{ t: start, x: clamp(0.5 + (a.offsetX ?? 0), 0, 1), y: clamp(0.45 + (a.offsetY ?? 0), 0, 1) }],
    };
    // a webcam tile stays as detected: the renderer and the preview move its window by the pane's offset (`shiftRegion`)
  }
  if ((a.offsetX2 || a.offsetY2) && d.layout === "split" && !a.crop2) {
    const base = out.track2?.length ? out.track2 : out.track;
    out = {
      ...out,
      track2: base.length
        ? shift(base, a.offsetX2, a.offsetY2)
        : [{ t: start, x: clamp(0.5 + (a.offsetX2 ?? 0), 0, 1), y: clamp(0.45 + (a.offsetY2 ?? 0), 0, 1) }],
    };
  }
  if (notes.length) out = { ...out, reason: `${out.reason}; ${notes.join("; ")}` };
  return { decision: out, ...(subject ? { subject } : {}), ...(subject2 ? { subject2 } : {}) };
}

/**
 * Turn the timeline (auto + forced pieces) into concrete layout segments. Auto pieces are split
 * further by `segmentLayouts`; neighbours with the same layout and origin are merged.
 */
export function resolveSegments(
  pieces: TimelinePiece[],
  samples: FaceSample[],
  config: LayoutConfig,
  sceneCuts: number[],
  hasDetector: boolean,
  diag?: LayoutDiag,
): ResolvedSegment[] {
  const out: ResolvedSegment[] = [];
  for (const pc of pieces) {
    const inside = samples.filter((s) => s.t >= pc.start && s.t < pc.end);
    const cutsIn = sceneCuts.filter((c) => c > pc.start && c < pc.end);
    if (pc.mode === "auto") {
      if (!hasDetector) {
        out.push({ start: pc.start, end: pc.end, decision: staticDecision("center", "no face detector"), manual: false });
        continue;
      }
      const local = inside.map((s) => ({ ...s, t: s.t - pc.start }));
      const segs = segmentLayouts(
        local,
        config,
        cutsIn.map((c) => c - pc.start),
        pc.end - pc.start,
        undefined,
        diag,
      );
      const push = (start: number, end: number, decision: LayoutDecision) => {
        const within = samples.filter((s) => s.t >= start && s.t < end);
        const adj = adjustDecision(
          decision,
          pc.adjust,
          within,
          sceneCuts.filter((c) => c > start && c < end),
          start,
          config.srcAspect,
        );
        out.push({
          start,
          end,
          decision: adj.decision,
          manual: false,
          adjust: pc.adjust,
          ...(adj.subject ? { subject: adj.subject } : {}),
          ...(adj.subject2 ? { subject2: adj.subject2 } : {}),
        });
      };
      if (!segs.length) push(pc.start, pc.end, inside.length ? decideLayout(inside, config, cutsIn) : staticDecision("fit", "no frames sampled"));
      for (const sg of segs) push(sg.start + pc.start, sg.end + pc.start, shiftDecision(sg.decision, pc.start));
      continue;
    }
    const layout = pc.mode;
    // "Follow speaker" is decided shot by shot: who is on screen changes at every cut (the comic's close-up, then
    // the panel), so seats from one shot are never paired with faces from another. A crop the user pointed or
    // nudged follows that person across the cuts instead (`adjustDecision`).
    if (layout === "face" && hasDetector && !cleanAdjust(pc.adjust)) {
      for (const [a, b] of shotSpans(pc.start, pc.end, cutsIn)) {
        const within = samples.filter((s) => s.t >= a && s.t < b);
        out.push({ start: a, end: b, decision: forcedDecision(within, layout, config, []), manual: pc.manual, adjust: pc.adjust });
      }
      continue;
    }
    const needsTrack = layout === "face" || layout === "split" || layout === "stack";
    const decision = needsTrack
      ? hasDetector
        ? forcedDecision(inside, layout, config, cutsIn)
        : staticDecision("center", "manual (no face detector)")
      : staticDecision(layout, "manual");
    const adj = adjustDecision(decision, pc.adjust, inside, cutsIn, pc.start, config.srcAspect);
    out.push({
      start: pc.start,
      end: pc.end,
      decision: adj.decision,
      manual: pc.manual,
      adjust: pc.adjust,
      ...(adj.subject ? { subject: adj.subject } : {}),
      ...(adj.subject2 ? { subject2: adj.subject2 } : {}),
    });
  }
  const merged: ResolvedSegment[] = [];
  for (const seg of out) {
    const last = merged[merged.length - 1];
    if (
      last &&
      // the shots of a forced face crop stay apart: active speaker detection reads each one on its own
      !last.decision.seats &&
      !seg.decision.seats &&
      sameFraming(last.decision, seg.decision) &&
      last.manual === seg.manual &&
      sameAdjust(last.adjust, seg.adjust) &&
      last.subject === seg.subject &&
      last.subject2 === seg.subject2
    ) {
      last.end = seg.end;
      last.decision = joinDecisions(last.decision, seg.decision, seg.start, sceneCuts);
    } else merged.push({ ...seg, decision: { ...seg.decision } });
  }
  return merged;
}

/** A forced face crop shorter than this between two cuts is folded into the shot before it (a flash cut is not a shot to reframe for). */
const MIN_FACE_SHOT = 1.5;

/** [start, end] split at the scene cuts inside it, shots under MIN_FACE_SHOT folded into a neighbour. */
export function shotSpans(start: number, end: number, cuts: number[]): Array<[number, number]> {
  const edges = [start, ...cuts.filter((c) => c > start && c < end).sort((a, b) => a - b), end];
  const out: Array<[number, number]> = [];
  for (const [i, e] of edges.slice(1).entries()) {
    const span: [number, number] = [edges[i] ?? start, e];
    const last = out.at(-1);
    if (last && (span[1] - span[0] < MIN_FACE_SHOT || last[1] - last[0] < MIN_FACE_SHOT)) last[1] = span[1];
    else out.push(span);
  }
  return out;
}

/** Median of a track's x/y for the browser preview. */
export function trackCenter(track: LayoutDecision["track"] | undefined): { x: number; y: number } {
  if (!track?.length) return { x: 0.5, y: 0.45 };
  const xs = track.map((p) => p.x).sort((a, b) => a - b);
  const ys = track.map((p) => p.y).sort((a, b) => a - b);
  return { x: xs[Math.floor(xs.length / 2)]!, y: ys[Math.floor(ys.length / 2)]! };
}

/** ~1 point per second of a track, and both ends of each hard cut, for the editor preview: [t, x]. */
export function sparseTrack(track: LayoutDecision["track"], start: number, end: number, base: number): Array<[number, number]> {
  const out: Array<[number, number]> = [];
  let last = -Infinity;
  for (const [i, p] of track.entries()) {
    if (p.t < start - 0.01 || p.t > end + 0.01 || (p.t - last < 1 && !isStep(track, i))) continue;
    out.push([Number((p.t + base).toFixed(3)), Number(p.x.toFixed(3))]);
    last = p.t;
  }
  return out.slice(0, 400);
}

/**
 * Drop "faces" that never move: posters, photos, logos on the wall. The detector returns the same box,
 * frame after frame, for a printed face, while a real person drifts and the detector jitters on them.
 * Face tracks (boxes without a track id each count alone) are clustered by centre across the clip; a
 * cluster seen in enough frames whose centre and size barely vary is treated as static and removed
 * from every sample. A track that moves is a person and joins no cluster, so someone walking past a
 * poster neither keeps the poster in nor gets dropped with it. The exception is a track whose
 * features do not move inside its box for seconds (`rigidBoxes`): a picture under a moving camera, or two
 * pictures at nearly the same spot in two cameras that the tracker joined into one track across the cuts.
 */
export function dropStaticFaces(
  samples: FaceSample[],
  opts: { radius?: number; minSeconds?: number; maxStd?: number } = {},
): { samples: FaceSample[]; dropped: Array<{ x: number; y: number; frames: number }> } {
  const radius = opts.radius ?? 0.05;
  const maxStd = opts.maxStd ?? 0.0025;
  // a static cluster must persist for `minSeconds` of footage whatever the sampling rate (8 frames at 4 fps)
  const dts = samples
    .slice(1)
    .map((s, i) => s.t - samples[i]!.t)
    .filter((d) => d > 0);
  const fps = dts.length ? 1 / median(dts) : 4;
  const minFrames = Math.max(2, Math.round((opts.minSeconds ?? 2) * fps));
  const std = (xs: number[]) => {
    const m = xs.reduce((a, b) => a + b, 0) / xs.length;
    return Math.sqrt(xs.reduce((a, b) => a + (b - m) ** 2, 0) / xs.length);
  };
  const centred = (bs: FaceBox[]) => std(bs.map((b) => (b.x1 + b.x2) / 2)) < maxStd && std(bs.map((b) => (b.y1 + b.y2) / 2)) < maxStd;
  const still = (bs: FaceBox[]) => centred(bs) && std(bs.map((b) => b.y2 - b.y1)) < maxStd;
  // A picture re-detected where it was after a cut (two or more face tracks at one spot) whose eyes and mouth hold still
  // in its box (`landmarkSpread`) is static though its box height wobbles a little: a painting at a low detector score
  // wobbles by ~1.5% of its height (std 0.003 of the frame on a 0.21 face) with a landmark spread of 0.004. One track
  // alone is never enough: a speaker holding still for a second measured 0.006.
  const pictured = (bs: FaceBox[]) =>
    centred(bs) && std(bs.map((b) => b.y2 - b.y1)) < STILL_SIZE_REL * median(bs.map((b) => b.y2 - b.y1)) && landmarkSpread(bs) < STILL_LANDMARKS;
  const units = new Map<number | FaceBox, FaceBox[]>();
  for (const s of samples)
    for (const b of s.boxes) {
      const key = b.track ?? b;
      const u = units.get(key);
      if (u) u.push(b);
      else units.set(key, [b]);
    }
  type Cluster = { x: number; y: number; members: FaceBox[]; units: number };
  const clusters: Cluster[] = [];
  for (const members of units.values()) {
    if (members.length >= 3 && !still(members) && !pictured(members)) continue;
    const cx = members.reduce((a, b) => a + (b.x1 + b.x2) / 2, 0) / members.length;
    const cy = members.reduce((a, b) => a + (b.y1 + b.y2) / 2, 0) / members.length;
    const c = clusters.find((k) => Math.abs(k.x - cx) < radius && Math.abs(k.y - cy) < radius);
    if (c) {
      const n = c.members.length;
      c.members.push(...members);
      c.units++;
      c.x += ((cx - c.x) * members.length) / (n + members.length);
      c.y += ((cy - c.y) * members.length) / (n + members.length);
    } else clusters.push({ x: cx, y: cy, members: [...members], units: 1 });
  }
  const isStatic = new Set<FaceBox>();
  const dropped: Array<{ x: number; y: number; frames: number }> = [];
  // a picture whose centre moves (a camera move, or a track joined across a cut) and features do not (`rigidBoxes`)
  for (const [key, members] of units) {
    if (typeof key !== "number") continue;
    const rigid = rigidBoxes(members, Math.round(RIGID_SEC * fps) + 1);
    if (rigid.size < members.length / 2) continue;
    for (const b of members) isStatic.add(b);
    const mean = (f: (b: FaceBox) => number) => Number((members.reduce((a, b) => a + f(b), 0) / members.length).toFixed(3));
    dropped.push({ x: mean((b) => (b.x1 + b.x2) / 2), y: mean((b) => (b.y1 + b.y2) / 2), frames: members.length });
  }
  for (const c of clusters) {
    // a picture seen again after a cut needs half the footage (a painting in two 1 s cutaways)
    const isStill =
      (c.members.length >= minFrames && still(c.members)) || (c.units >= 2 && c.members.length >= Math.ceil(minFrames / 2) && pictured(c.members));
    if (isStill) {
      for (const b of c.members) isStatic.add(b);
      dropped.push({ x: Number(c.x.toFixed(3)), y: Number(c.y.toFixed(3)), frames: c.members.length });
    }
  }
  if (!isStatic.size) return { samples, dropped };
  const out = samples.map((s) => {
    const boxes = s.boxes.filter((b) => !isStatic.has(b));
    return { ...s, boxes, box: boxes[0] ?? null };
  });
  return { samples: out, dropped };
}

/** `dropStaticFaces`: a box height may wobble by this share of the face and still be static, when its landmarks hold still. */
const STILL_SIZE_REL = 0.03;
/** `dropStaticFaces`: landmark spread under which a face's features do not move inside its box (a picture). */
const STILL_LANDMARKS = 0.007;

/**
 * How long a face's features must hold still inside its box, at a steady size, to be a picture on one track alone, and
 * the landmark spread they must stay under. In the framing fixtures the stillest 5 s of any live face, listeners
 * included, measure 0.0076; paintings and murals 0.0014-0.0064. Over 3 s the two overlap (a listener at 0.0049).
 */
const RIGID_SEC = 5;
const RIGID_LANDMARKS = 0.005;

/** The boxes of one face track that lie in some window of `n` consecutive boxes whose landmarks and size hold still. */
function rigidBoxes(members: FaceBox[], n: number): Set<FaceBox> {
  const out = new Set<FaceBox>();
  for (let i = 0; i + n <= members.length; i++) {
    const w = members.slice(i, i + n);
    const h = w.map((b) => b.y2 - b.y1);
    const m = h.reduce((a, b) => a + b, 0) / n;
    const wobble = Math.sqrt(h.reduce((a, b) => a + (b - m) ** 2, 0) / n) / m;
    if (wobble < STILL_SIZE_REL && landmarkSpread(w) < RIGID_LANDMARKS) for (const b of w) out.add(b);
  }
  return out;
}

/**
 * How much a face's five landmarks move inside its box over a set of boxes: the mean standard deviation of
 * each landmark coordinate measured as a share of the box's width or height. Infinity without landmarks
 * (UltraFace samples, synthetic tests), so the test never fires on them.
 */
function landmarkSpread(bs: FaceBox[]): number {
  const rel = bs.flatMap((b) => {
    const lm = b.landmarks;
    if (!lm || lm.length < 10) return [];
    const w = Math.max(1e-6, b.x2 - b.x1);
    const h = Math.max(1e-6, b.y2 - b.y1);
    return [lm.slice(0, 10).map((v, i) => (i % 2 === 0 ? (v - b.x1) / w : (v - b.y1) / h))];
  });
  if (rel.length < 3) return Number.POSITIVE_INFINITY;
  let sum = 0;
  for (let k = 0; k < 10; k++) {
    const xs = rel.map((r) => r[k] ?? 0);
    const m = xs.reduce((a, b) => a + b, 0) / xs.length;
    sum += Math.sqrt(xs.reduce((a, b) => a + (b - m) ** 2, 0) / xs.length);
  }
  return sum / 10;
}

/**
 * A printed face on someone's clothes (a t-shirt with the hosts' faces on it, a band shirt, a badge photo) sits on
 * the torso right under a real face: its centre 1-3 of that face's heights below the face's centre, within 1.25
 * face widths of it across, and smaller than it (at most 0.85 of its height). On the Bad Friends merch shirts the
 * prints are 0.35-0.7 of the wearer's face height, 1.9-2.2 heights below it and within 0.8 widths across. A real
 * person that close under someone else's face is in front of them, so nearer the camera and bigger, never smaller.
 */
export function onTorso(b: FaceBox, boxes: FaceBox[]): boolean {
  const h = b.y2 - b.y1;
  const cx = (b.x1 + b.x2) / 2;
  const cy = (b.y1 + b.y2) / 2;
  return boxes.some((a) => {
    if (a === b) return false;
    const ah = a.y2 - a.y1;
    const aw = a.x2 - a.x1;
    if (h > TORSO.maxSize * ah) return false;
    const below = (cy - (a.y1 + a.y2) / 2) / ah;
    return below >= TORSO.below[0] && below <= TORSO.below[1] && Math.abs(cx - (a.x1 + a.x2) / 2) <= TORSO.across * aw;
  });
}
const TORSO = { below: [1, 3] as const, across: 1.25, maxSize: 0.85 };

/** The boxes of one frame without the faces printed on someone's clothes (`onTorso`). */
export function withoutPrints(boxes: FaceBox[]): FaceBox[] {
  const printed = boxes.filter((b) => onTorso(b, boxes));
  return printed.length ? boxes.filter((b) => !printed.includes(b)) : boxes;
}

/**
 * Drop faces printed on clothes (`onTorso`). A face track that is on a torso in at least half of the frames it
 * shares with a bigger face is a print in every frame: it moves with the wearer, so it stays a print in the frames
 * where the wearer's own face was missed (turned away, behind the mic). A box without a track is judged alone.
 */
function dropPrintedFaces(samples: FaceSample[]): { samples: FaceSample[]; dropped: Array<{ x: number; y: number; frames: number }> } {
  const hits = new Map<number, { on: number; with: number; boxes: FaceBox[] }>();
  const printed = new Set<FaceBox>();
  for (const s of samples)
    for (const b of s.boxes) {
      const on = onTorso(b, s.boxes);
      if (b.track === undefined) {
        if (on) printed.add(b);
        continue;
      }
      const h = hits.get(b.track) ?? { on: 0, with: 0, boxes: [] };
      h.boxes.push(b);
      if (s.boxes.some((a) => a !== b && a.y2 - a.y1 > b.y2 - b.y1)) h.with++;
      if (on) h.on++;
      hits.set(b.track, h);
    }
  const dropped: Array<{ x: number; y: number; frames: number }> = [];
  for (const h of hits.values()) {
    if (!h.on || h.on < 0.5 * h.with) continue;
    for (const b of h.boxes) printed.add(b);
    const mean = (f: (b: FaceBox) => number) => Number((h.boxes.reduce((a, b) => a + f(b), 0) / h.boxes.length).toFixed(3));
    dropped.push({ x: mean((b) => (b.x1 + b.x2) / 2), y: mean((b) => (b.y1 + b.y2) / 2), frames: h.boxes.length });
  }
  if (!printed.size) return { samples, dropped };
  return {
    samples: samples.map((s) => {
      const boxes = s.boxes.filter((b) => !printed.has(b));
      return boxes.length === s.boxes.length ? s : { ...s, boxes, box: boxes[0] ?? null };
    }),
    dropped,
  };
}

/**
 * The faces of live people only: static pictures (`dropStaticFaces`: posters, photos and paintings on the wall, a
 * logo) and faces printed on clothes (`dropPrintedFaces`) removed. Every caller that turns face samples into a
 * layout (the render, the evals, the CLI) goes through this, so a picture never gets a pane, a crop or a vote in
 * how many people are on screen.
 */
export function liveFaces(samples: FaceSample[]): {
  samples: FaceSample[];
  dropped: Array<{ x: number; y: number; frames: number }>;
  printed: Array<{ x: number; y: number; frames: number }>;
} {
  const still = dropStaticFaces(samples);
  const worn = dropPrintedFaces(still.samples);
  return { samples: worn.samples, dropped: still.dropped, printed: worn.dropped };
}

/**
 * Spans where text fills the frame (slides, documents, paragraphs): runs of text-heavy frames at
 * least `minRun` long, snapped to a nearby scene cut so the switch lands on the shot change.
 */
export function textHeavyRuns(
  frames: Array<{ t: number; textHeavy: boolean }>,
  fps: number,
  duration: number,
  sceneCuts: number[],
  minRun = 2,
): Array<[number, number]> {
  const runs: Array<[number, number]> = [];
  let start: number | null = null;
  for (const f of frames) {
    if (f.textHeavy && start === null) start = f.t;
    if (!f.textHeavy && start !== null) {
      runs.push([start, f.t]);
      start = null;
    }
  }
  if (start !== null) runs.push([start, duration]);
  const snap = (t: number) => {
    const c = sceneCuts.find((x) => Math.abs(x - t) <= 1 / fps + 0.25);
    return c ?? t;
  };
  return runs
    .map(([a, b]) => [a <= 1 / fps ? 0 : snap(a), b >= duration - 1 / fps ? duration : snap(b)] as [number, number])
    .filter(([a, b]) => b - a >= minRun);
}

/**
 * Whether one pane of a split over the shot `samples`, sized to that shot's faces, holds both people (the centres
 * of their faces) in at least half of the frames that show two.
 */
function onePaneHoldsBoth(d: LayoutDecision, samples: FaceSample[], config: LayoutConfig): boolean {
  const [srcW, srcH] = [(config.srcAspect ?? 16 / 9) * 1000, 1000];
  const pane = (track: LayoutDecision["track"], size: number) => {
    const c = speakerCrop(srcW, srcH, SPLIT_PANE_ASPECT, { cy: trackCenter(track).y, size });
    return (t: number, face: FaceBox) => {
      const left = cropX(srcW, c.w, trackAt(track, t).x);
      const x = ((face.x1 + face.x2) / 2) * srcW;
      const y = ((face.y1 + face.y2) / 2) * srcH;
      return x >= left && x <= left + c.w && y >= c.y && y <= c.y + c.h;
    };
  };
  const [first, second] = pairSizes(assignPair(samples));
  const panes = [pane(d.track, first), pane(d.track2 ?? d.track, second)];
  const frames = samples.flatMap((s) => {
    const other = secondPerson(s, config);
    const main = minBy(
      s.boxes.filter((b) => b !== other),
      (b) => b.y1 - b.y2,
    );
    return other && main ? [{ t: s.t, faces: [main, other] }] : [];
  });
  const held = frames.filter((f) => panes.some((shows) => f.faces.every((face) => shows(f.t, face))));
  return frames.length > 0 && held.length >= frames.length / 2;
}

/**
 * Automatic splits whose panes repeat each other become one face crop on the lead seat (`leadSeat`), shot by shot,
 * joined to an automatic face crop beside it. When two faces are so close that one pane holds both, the second pane
 * adds nobody: it is mostly the same picture again, often centred on a portrait behind the speaker or on a second
 * box on their own face. Runs after active speaker detection, which still picks between two people sitting close
 * when it can tell who talks. A split the user asked for stays.
 */
export function dropRepeatedPanes<S extends LayoutSegment & { manual?: boolean; adjust?: SectionAdjust | undefined }>(
  segments: S[],
  samples: FaceSample[],
  config: LayoutConfig,
  sceneCuts: number[],
): S[] {
  const out: S[] = [];
  let cropped = false; // the last piece in `out` is, or holds, a crop made here
  const add = (sg: S, crop: boolean) => {
    const last = out.at(-1);
    const joins = last && (crop || cropped) && !last.manual && !sg.manual && sameFraming(last.decision, sg.decision) && sameAdjust(last.adjust, sg.adjust);
    if (joins) out[out.length - 1] = { ...last, end: sg.end, decision: joinDecisions(last.decision, sg.decision, sg.start, sceneCuts) };
    else out.push(sg);
    cropped = crop || (!!joins && cropped);
  };
  for (const sg of segments) {
    const d = sg.decision;
    if (d.layout !== "split" || sg.manual || !d.track2?.length) {
      add(sg, false);
      continue;
    }
    let kept: S | undefined; // the split's shots that stay split, while they follow each other
    for (const [start, end] of shotSpans(sg.start, sg.end, sceneCuts)) {
      const inside = samples.filter((s) => s.t >= start && s.t < end);
      if (onePaneHoldsBoth(d, inside, config)) {
        if (kept) add(kept, false);
        kept = undefined;
        const cuts = sceneCuts.filter((c) => c > start && c <= end);
        add({ ...sg, start, end, decision: leadCrop(d, inside, cuts, config) }, true);
      } else kept = { ...sg, start: kept?.start ?? start, end };
    }
    if (kept) add(kept, false);
  }
  return out;
}

/** A split as one face crop on its lead seat. */
function leadCrop(d: LayoutDecision, samples: FaceSample[], cuts: number[], config: LayoutConfig): LayoutDecision {
  const pair = assignPair(samples);
  const seat = leadSeat(pair) === 0 ? pair.a : pair.b;
  return {
    ...d,
    layout: "face",
    track: tripodTrack(seat, cuts, { srcAspect: config.srcAspect }),
    track2: undefined,
    speakerSizes: undefined,
    faceSize: pairSizes({ a: seat, b: seat })[0],
    reason: `${d.reason}; one crop: one pane would hold both faces`,
  };
}

/** Auto segments show text-heavy spans whole (Whole frame) instead of cropping into the text. */
export function fitTextHeavy(segments: ResolvedSegment[], runs: Array<[number, number]>, minPiece = 1.5): ResolvedSegment[] {
  const text = staticDecision("fit", "text fills the frame (slide or document)");
  // a content region is already shown whole on top (the text in it is why the frame looks text-heavy), and so is
  // the screen above a webcam tile: the whole frame alone would only lose the speaker's pane
  const keep = (sg: ResolvedSegment) =>
    sg.manual ||
    sg.decision.layout === "fit" ||
    sg.decision.layout === "none" ||
    !!sg.decision.tile ||
    (!!sg.decision.content && !isFullFrame(sg.decision.content));
  return overrideRuns(
    segments,
    runs.map(([start, end]) => ({ start, end })),
    () => text,
    keep,
    minPiece,
  ).map((sg) => (sg.decision === text ? { start: sg.start, end: sg.end, manual: false, decision: { ...text } } : sg));
}
