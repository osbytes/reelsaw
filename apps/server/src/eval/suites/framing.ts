/**
 * framing: reframing geometry on real face tracks.
 *  - split cases: face samples from a wide two-person shot (speakers at the far left and right).
 *    The layout must be "split" and each speaker crop (`speakerCrop` + `cropX`, shared with the
 *    preview) must centre its speaker within `maxOffset` of the crop width and keep burned-in
 *    caption bands out of the crop. With `maxDrift`, neither speaker's crop may wander more than
 *    that (normalized x) from where that speaker sits: no pan over to the other person and back.
 *  - content cases: a speaker beside an app screen or title card. Samples carry text boxes and the
 *    divider probe too (generated with the text model on first run). The layout must be "stack" with
 *    the content region on the expected side and at least `minWidth` wide, and the auto segmentation of the
 *    range (`segments`) must show the region as its own piece when it appears and goes away.
 *  - track cases: the tripod camera (`tripodTrack`) on one face (the primary box, or per-shot `subject` labels
 *    when others share the shot) must keep the face box inside the 9:16 window (`minInView`) and its 10% margin
 *    (`minInMargin`), move at most `maxMovesPerMin` times and slide at most `maxPanPerMin` window widths a
 *    minute (`cropMotion`), and never pan faster than `maxPanFracPerSec` (source widths per second).
 *    `walks` marks a subject who crosses the frame: the crop has to move there, so those cases are summarised apart.
 *    With `maxErrFrac` it must also sit within that (of the source width) of the face centre after `settleSec`.
 *    Source-size independent; the legacy `maxErrPx` / `maxPanPxPerSec` keys (1920 px source) are still
 *    accepted and converted.
 *  - shots cases: any source shape (multi-camera, screencast + webcam, hands-only POV, 4:3, 9:16). The
 *    range is segmented the way a render does it (faces that are not people dropped, the source aspect passed, the
 *    detected scene cuts) and compared with hand-labelled `windows`: the share of labelled time whose
 *    layout is one of the window's allowed layouts must reach `minAgreement`; where a window gives
 *    `faces` (x of each person a human would frame), the matching segment's crop track(s) must sit
 *    within `faceTol` of them. `uncertain` windows (a human editor could go either way) are reported
 *    but never scored. `maxFaceFrames` caps the share of sampled frames with any face box (a source
 *    with no face must not grow one), and `minCropWidth` the face crop's share of the source width
 *    (a vertical source should come out near the identity).
 *    A window labelled "inset" wants a fit showing just the picture inset between bars (a phone
 *    video in a 16:9 edit); its `inset` gives the bounds that picture must be cropped to. A window
 *    labelled "subject" wants the crop that follows the moving subject of a shot without a face
 *    (`center` with `focus: "subject"`; a plain centre crop is "center"); its `subject` gives the x the
 *    crop must sit on (median of the window's track, within `faceTol`). `printed` lists faces that are not people
 *    (printed on a shirt, a painting): no pane may sit on one. `maxSegmentsPerMin` / `minSegmentSec` bound layout
 *    churn (pieces a minute, the shortest inner piece). `minCutSteps`: at least this many cuts
 *    inside a face crop move it, each on the first frame of the new shot (`cutSteps` below).
 *  - tile cases: a webcam tile (picture-in-picture box) over a screen share or in a meeting layout.
 *    The range must segment as a stack whose decision carries the tile at the labelled bounds
 *    (+-`tol`), a forced "Screen + speaker" must find the same tile, the detected faces must lie
 *    inside it, and the top pane must be the labelled `content` region (the frame without the
 *    tile's flat band) or the whole frame. Samples carry the per-frame tile probe. A shots case may
 *    give `tile` too: every stack piece must then frame it.
 *  - hook cases: the clip opens on the range with `hook` over it, framed automatically (or with `reframe: "face"`). The hook
 *    is placed as a render does (`hookYAt`) and checked against the face boxes the detector saw in each sampled frame, not
 *    the medians it was placed with: it may cover the eyes or anything below them in at most 10% of the frames. With
 *    `stays` it must also be left at the default spot. `samplesFrom` reads another case's samples.
 * Face samples are committed (samples.json, derived from the video); when missing they are
 * regenerated from the materialised media with the face detector (delete them after changing it).
 */
import fs from "node:fs/promises";
import { existsSync } from "node:fs";
import path from "node:path";
import {
  speakerCrop,
  cropX,
  isFullFrame,
  contentSide,
  verticalCrop,
  defaultStyle,
  drawnFaces,
  hookHalfHeight,
  hookYAt,
  layoutSeamY,
  mergeSeamRuns,
  outputSize,
} from "@reelsaw/shared";
import {
  decideLayout,
  dropRepeatedPanes,
  segmentLayouts,
  sampleFaces,
  tripodTrack,
  trackCenter,
  trackAt,
  localTrack,
  cropView,
  cropMotion,
  liveFaces,
  forcedDecision,
  textHeavyRuns,
  fitTextHeavy,
  type FaceSample,
  type LayoutSegment,
} from "../../pipeline/layout.js";
import { attachText } from "../../pipeline/content-region.js";
import { sampleClipText, textFillsFrame } from "../../pipeline/overlays.js";
import { CLIP_FPS } from "../../media.js";
import { loadFaceDetector, type FaceBox } from "../../vision/faces.js";
import { loadTextDetector } from "../../vision/text.js";
import { materialize, type CaseResult, type MediaSource, type Suite, type EvalContext } from "../framework.js";

interface ShotWindow {
  /** seconds from the range start */
  from: number;
  to: number;
  /** the layout(s) a human editor would accept here */
  layout: string | string[];
  /** x (0..1 of the source width) of each person the crop should frame, left to right */
  faces?: number[];
  /** debatable: reported, never scored */
  uncertain?: boolean;
  /** layout "inset": the picture's bounds across the width the crop must show (+-0.02), as [x1, x2] */
  inset?: [number, number];
  /** layout "subject": x (0..1 of the source width) of the moving subject the crop should sit on */
  subject?: number;
}

interface FramingCase {
  kind: "split" | "track" | "content" | "shots" | "tile" | "hook";
  /** hook cases: the text, whose samples to read, and the project's reframe setting */
  hook?: string;
  samplesFrom?: string;
  reframe?: "face";
  note?: string;
  source: MediaSource;
  /** seconds inside the materialised media */
  start: number;
  end: number;
  srcW: number;
  srcH: number;
  avoid?: Array<{ y1: number; y2: number }>;
  /** content cases: scene cuts inside the range (seconds from its start), as the render passes them */
  sceneCuts?: number[];
  expect: {
    /** hook cases: nothing is in the way, so the hook is left where the style puts it */
    stays?: boolean;
    layout?: string;
    maxOffset?: number;
    maxDrift?: number;
    settleSec?: number;
    maxErrFrac?: number;
    maxPanFracPerSec?: number;
    /** legacy: pixels of a 1920 px wide source */
    maxErrPx?: number;
    maxPanPxPerSec?: number;
    /** content cases: the region shown on top: the side it hugs (or an explicit box, +-0.03), and at least this share of the frame width */
    content?: { side?: "left" | "right"; box?: [number, number, number, number]; minWidth: number };
    /** content cases: the auto segmentation of the range, in order (the region appears and goes away mid-range) */
    segments?: string[];
    /** track cases: after a shot change at `at` (seconds from the range start) the crop must be on the face within `within` seconds */
    recentre?: { at: number; within: number };
    /** content cases: where the segments change, in seconds from the range start (+-0.3 s) */
    edges?: number[];
    /** shots cases: hand-labelled windows, the share of labelled time that must agree, and the face tolerance (fraction of width) */
    windows?: ShotWindow[];
    minAgreement?: number;
    faceTol?: number;
    /** shots cases: at most this share of sampled frames may hold any face box */
    maxFaceFrames?: number;
    /** shots cases: a face crop must keep at least this share of the source width */
    minCropWidth?: number;
    /**
     * tile cases (and shots cases with a webcam tile): the tile's bounds (+-`tol`, default 0.03), and
     * the region shown on top when the tile sits in a flat band (absent = the whole frame on top)
     */
    tile?: { box: [number, number, number, number]; tol?: number; content?: [number, number, number, number] };
    /**
     * shots cases: (x, y) of faces that are not people (printed on a shirt, a painting on the wall). No pane of a
     * face crop, split or stack may sit on one (within 0.06 across and 0.08 down).
     */
    printed?: Array<[number, number]>;
    /** shots cases: the auto layout may change at most this often (segments per minute of the range) */
    maxSegmentsPerMin?: number;
    /** shots cases: at least this many cuts inside a face crop move it, every one on the first output frame of the new shot */
    minCutSteps?: number;
    /** shots cases: no segment but the first and the last may be shorter than this (seconds) */
    minSegmentSec?: number;
    /** track cases: the share of frames whose face box lies inside the 9:16 window (`cropMotion`), and inside its margin */
    minInView?: number;
    minInMargin?: number;
    /** track cases: separate crop moves a minute, and the distance it slides in window widths a minute */
    maxMovesPerMin?: number;
    maxPanPerMin?: number;
  };
  /** track cases: who the crop follows, per stretch (seconds from the range start, x of the person when it starts) */
  subject?: Array<{ from: number; to: number; x: number }>;
  /** track cases: the subject walks across the frame, so the crop has to move; summarised apart from the cases that ask for stillness */
  walks?: boolean;
}

const fmtBox = (b: { x1: number; y1: number; x2: number; y2: number }) => [b.x1, b.y1, b.x2, b.y2].map((v) => v.toFixed(2)).join(",");
const boxErr = (b: { x1: number; y1: number; x2: number; y2: number }, want: [number, number, number, number]) =>
  Math.max(...[b.x1, b.y1, b.x2, b.y2].map((v, i) => Math.abs(v - want[i]!)));

/**
 * A webcam tile over a screen share or in a meeting layout: the auto segmentation must stack the
 * range with the tile at the expected bounds, a forced "Screen + speaker" must find the same tile,
 * the faces the detector did see must lie inside it, and the top pane must be the expected region
 * (the frame without the tile's band) or the whole frame.
 */
function judgeTile(id: string, c: FramingCase, raw: FaceSample[], config: Parameters<typeof segmentLayouts>[1]): CaseResult {
  const samples = liveFaces(raw).samples;
  const cuts = c.sceneCuts ?? [];
  const segs = segmentLayouts(samples, config, cuts, c.end - c.start);
  const fails: string[] = [];
  const checks: Record<string, number | string> = { segments: segs.map((sg) => `${sg.decision.layout}@${sg.start.toFixed(1)}`).join(",") };
  const stackSec = segs.filter((sg) => sg.decision.layout === "stack").reduce((n, sg) => n + sg.end - sg.start, 0);
  const share = stackSec / (c.end - c.start);
  checks["stackShare"] = Number(share.toFixed(3));
  const minAgree = c.expect.minAgreement ?? 0.9;
  if (share < minAgree) fails.push(`stack for ${(share * 100).toFixed(0)}% of the range, expected at least ${(minAgree * 100).toFixed(0)}%`);
  const auto = segs.filter((sg) => sg.decision.layout === "stack").sort((a, b) => b.end - b.start - (a.end - a.start))[0]?.decision;
  const forced = forcedDecision(samples, "stack", config, cuts);
  const want = c.expect.tile;
  const tol = want?.tol ?? 0.03;
  let worst = 0;
  for (const [label, d] of [
    ["auto", auto],
    ["forced", forced],
  ] as const) {
    if (!d) {
      fails.push(`${label}: no stack piece`);
      continue;
    }
    checks[`${label}.reason`] = d.reason;
    if (!d.tile) {
      fails.push(`${label}: no webcam tile found`);
      continue;
    }
    checks[`${label}.tile`] = fmtBox(d.tile);
    if (want) {
      const err = boxErr(d.tile, want.box);
      worst = Math.max(worst, err);
      if (err > tol) fails.push(`${label}: tile ${fmtBox(d.tile)}, expected ${want.box.join(",")} (+-${tol})`);
      if (want.content) {
        if (!d.content || isFullFrame(d.content)) fails.push(`${label}: the whole frame on top, expected the region ${want.content.join(",")}`);
        else if (boxErr(d.content, want.content) > tol)
          fails.push(`${label}: region ${fmtBox(d.content)} on top, expected ${want.content.join(",")} (+-${tol})`);
      } else if (d.content && !isFullFrame(d.content)) fails.push(`${label}: region ${fmtBox(d.content)} on top, expected the whole frame`);
    }
    // the faces the detector did see sit inside the tile
    const faces = samples.filter((s) => s.box);
    const inside = faces.filter(
      (s) => s.box!.x1 >= d.tile!.x1 - 0.02 && s.box!.x2 <= d.tile!.x2 + 0.02 && s.box!.y1 >= d.tile!.y1 - 0.02 && s.box!.y2 <= d.tile!.y2 + 0.02,
    ).length;
    const inTile = faces.length ? inside / faces.length : 1;
    checks[`${label}.facesInTile`] = Number(inTile.toFixed(2));
    if (inTile < 0.9) fails.push(`${label}: only ${(inTile * 100).toFixed(0)}% of the detected faces lie inside the tile`);
  }
  checks["tileErr"] = Number(worst.toFixed(3));
  checks["faceFrames"] = Number((samples.filter((s) => s.box).length / Math.max(1, samples.length)).toFixed(3));
  return { id, pass: !fails.length, metrics: checks, notes: fails.join("; ") || c.note || "" };
}

/**
 * The face a track case follows in each sample: the primary box, or with `subject` labels the box nearest the labelled
 * x, tracked from there (within 0.15 of where it was last seen), so a panel behind a comic cannot pull the case onto
 * another person: these cases score the crop path on one person, not who to frame.
 */
function subjectFaces(c: FramingCase, samples: FaceSample[]): FaceSample[] {
  const labels = c.subject;
  if (!labels?.length) return samples;
  const cx = (b: FaceBox) => (b.x1 + b.x2) / 2;
  let label: (typeof labels)[number] | undefined;
  let at = 0;
  return samples.map((s) => {
    const want = labels.find((w) => s.t >= w.from && s.t < w.to);
    if (!want) return { ...s, box: null };
    if (want !== label) [label, at] = [want, want.x];
    const near = s.boxes.filter((b) => Math.abs(cx(b) - at) <= 0.15).sort((p, q) => Math.abs(cx(p) - at) - Math.abs(cx(q) - at))[0];
    if (near) at = cx(near);
    return { ...s, box: near ?? null };
  });
}

/**
 * A track case: the tripod camera's path on one face (`tripodTrack`), scored on how much it moves (`cropMotion`:
 * window widths a minute, moves a minute, top speed) and whether the face stays in the 9:16 window and inside its
 * margin. `maxErrFrac` / `recentre` additionally ask for the crop to sit on the face (after `settleSec`, or right after
 * a shot change).
 */
function judgeTrack(id: string, c: FramingCase, raw: FaceSample[]): CaseResult {
  const samples = subjectFaces(c, raw);
  const srcAspect = c.srcW / c.srcH;
  const track = tripodTrack(samples, c.sceneCuts ?? [], { srcAspect });
  const faceH = samples.flatMap((s) => (s.box ? [s.box.y2 - s.box.y1] : []));
  const view = cropView("face", faceH.sort((a, b) => a - b)[faceH.length >> 1] ?? 0.3, srcAspect);
  const motion = cropMotion(track, samples, view);
  // tolerances are fractions of the source width; legacy px keys are 1920 px source pixels
  const maxErrFrac = c.expect.maxErrFrac ?? (c.expect.maxErrPx !== undefined ? c.expect.maxErrPx / 1920 : undefined);
  const maxPan = c.expect.maxPanFracPerSec ?? (c.expect.maxPanPxPerSec ?? 1200) / 1920;
  const settle = c.expect.settleSec ?? 2;
  const t0 = samples[0]?.t ?? 0;
  const off = (s: FaceSample) => (s.box ? [Math.abs(trackAt(track, s.t).x - (s.box.x1 + s.box.x2) / 2)] : []);
  const errs = samples
    .filter((s) => s.t - t0 >= settle)
    .flatMap(off)
    .sort((a, b) => a - b);
  const median = errs[Math.floor(errs.length / 2)] ?? NaN;
  const fails: string[] = [];
  if (maxErrFrac !== undefined && !(median <= maxErrFrac)) fails.push(`median error ${(median * c.srcW).toFixed(0)}px after ${settle}s`);
  const rc = c.expect.recentre;
  let recentreErr = 0;
  if (rc) {
    // the face must be framed by `within` seconds after the shot change, and stay framed for the next second and a half
    const late = samples.filter((s) => s.t - t0 >= rc.at + rc.within && s.t - t0 <= rc.at + rc.within + 1.5).flatMap(off);
    recentreErr = late.length ? Math.max(...late) : NaN;
    const tol = 2 * (maxErrFrac ?? 30 / 1920);
    if (!(recentreErr <= tol)) fails.push(`${(recentreErr * c.srcW).toFixed(0)}px off the face ${rc.within}s after the shot change`);
  }
  if (motion.maxSpeed > maxPan) fails.push(`pans at ${(motion.maxSpeed * c.srcW).toFixed(0)}px/s`);
  const e = c.expect;
  if (e.minInView !== undefined && motion.inView < e.minInView) fails.push(`face inside the window in ${(motion.inView * 100).toFixed(0)}% of frames`);
  if (e.minInMargin !== undefined && motion.inMargin < e.minInMargin)
    fails.push(`face inside the window's margin in ${(motion.inMargin * 100).toFixed(0)}% of frames`);
  if (e.maxMovesPerMin !== undefined && motion.movesPerMin > e.maxMovesPerMin) fails.push(`${motion.movesPerMin} moves a minute`);
  if (e.maxPanPerMin !== undefined && motion.panPerMin > e.maxPanPerMin) fails.push(`slides ${motion.panPerMin} window widths a minute`);
  return {
    id,
    pass: !fails.length,
    metrics: {
      // how far off the face centre the crop sits: judged (and summarised) only for a case that asks for a centred crop
      [maxErrFrac !== undefined ? "medianErrPx" : "offCentrePx"]: Number((median * c.srcW).toFixed(1)),
      maxPanPxPerSec: Math.round(motion.maxSpeed * c.srcW),
      panPerMin: motion.panPerMin,
      movesPerMin: motion.movesPerMin,
      inView: motion.inView,
      inMargin: motion.inMargin,
      points: errs.length,
      ...(c.walks ? { walks: 1 } : {}),
      ...(rc ? { recentreErrPx: Math.round(recentreErr * c.srcW) } : {}),
    },
    notes: fails.join("; ") || c.note || "",
  };
}

async function samplesFor(ctx: EvalContext, dir: string, c: FramingCase): Promise<FaceSample[]> {
  const file = path.join(dir, "samples.json");
  if (existsSync(file)) return JSON.parse(await fs.readFile(file, "utf8")) as FaceSample[];
  const media = await materialize(ctx, c.source);
  const det = await loadFaceDetector(ctx.config().FACE_MODEL_PATH);
  try {
    let samples = await sampleFaces(det, {
      ffmpegPath: ctx.config().FFMPEG_PATH,
      threads: 2,
      source: media,
      startSec: c.start,
      durationSec: c.end - c.start,
      sampleFps: 4,
      srcAspect: c.srcW / c.srcH,
    });
    if (c.kind === "content" || c.kind === "shots") {
      // content cases read text beside the speaker: scan it the way a render does (2 fps), keep boxes only
      const text = await loadTextDetector(ctx.config().TEXT_MODEL_PATH);
      try {
        const frames = await sampleClipText({ detector: text, ffmpegPath: ctx.config().FFMPEG_PATH, threads: 2 }, media, c.start, c.end - c.start, 2);
        const r3 = (v: number) => Number(v.toFixed(3));
        samples = attachText(
          samples,
          frames.map((f) => ({ t: f.t, all: f.all.map((b) => ({ x1: r3(b.x1), y1: r3(b.y1), x2: r3(b.x2), y2: r3(b.y2) })) })),
        );
      } finally {
        await text.release();
      }
    }
    await fs.writeFile(file, JSON.stringify(samples));
    ctx.log.warn({ file }, "generated face samples; commit them so the case runs offline");
    return samples;
  } finally {
    await det.release();
  }
}

/** What a shots window compares: the layout, or "inset" / "subject" for the automatic variants of fit / center. */
const shotKind = (d: { layout: string; inset?: unknown; focus?: string | undefined }) =>
  d.layout === "fit" && d.inset ? "inset" : d.layout === "center" && d.focus === "subject" ? "subject" : d.layout;

/** The render's last layout step: spans where text fills the frame are shown whole (`fitTextHeavy`). */
function showTextWhole(segs: LayoutSegment[], c: FramingCase, samples: FaceSample[]): LayoutSegment[] {
  const frames = samples.flatMap((s) => (s.text ? [{ t: s.t, textHeavy: textFillsFrame(s.text) }] : []));
  const runs = textHeavyRuns(frames, 4, c.end - c.start, c.sceneCuts ?? []);
  return runs.length
    ? fitTextHeavy(
        segs.map((sg) => ({ ...sg, manual: false })),
        runs,
      )
    : segs;
}

/** Segment a shots case the way a render does and score it against its labelled windows. */
function judgeShots(id: string, c: FramingCase, raw: FaceSample[], config: Parameters<typeof segmentLayouts>[1]): CaseResult {
  const samples = liveFaces(raw).samples;
  const cuts = c.sceneCuts ?? [];
  const segs = showTextWhole(dropRepeatedPanes(segmentLayouts(samples, config, cuts, c.end - c.start), samples, config, cuts), c, samples);
  const fails: string[] = [];
  const faceFrames = samples.filter((s) => s.boxes.length > 0).length / Math.max(1, samples.length);
  const checks: Record<string, number | string> = {
    segments: segs.map((sg) => `${shotKind(sg.decision)}@${sg.start.toFixed(1)}`).join(","),
    faceFrames: Number(faceFrames.toFixed(3)),
  };
  if (c.expect.maxFaceFrames !== undefined && faceFrames > c.expect.maxFaceFrames)
    fails.push(`faces in ${(faceFrames * 100).toFixed(0)}% of frames, expected at most ${(c.expect.maxFaceFrames * 100).toFixed(0)}%`);
  const tol = c.expect.faceTol ?? 0.08;
  let scored = 0;
  let agreed = 0;
  let worstFace = 0;
  let worstInset = 0;
  let worstSubject = 0;
  for (const w of c.expect.windows ?? []) {
    const allowed = Array.isArray(w.layout) ? w.layout : [w.layout];
    let ok = 0;
    for (const sg of segs) {
      const a = Math.max(w.from, sg.start);
      const b = Math.min(w.to, sg.end);
      // "inset" is a fit showing just the picture between the bars, "subject" a crop following the moving subject
      const kind = shotKind(sg.decision);
      if (b <= a || !allowed.includes(kind)) continue;
      if (kind === "inset" && w.inset && !w.uncertain) {
        const err = Math.max(Math.abs(sg.decision.inset!.x1 - w.inset[0]), Math.abs(sg.decision.inset!.x2 - w.inset[1]));
        worstInset = Math.max(worstInset, err);
        if (err > 0.02) continue;
      }
      if (kind === "subject" && w.subject !== undefined && !w.uncertain) {
        const inWin = sg.decision.track.filter((p) => p.t >= a - 1e-6 && p.t <= b + 1e-6);
        const x = trackCenter(inWin.length ? inWin : sg.decision.track).x;
        worstSubject = Math.max(worstSubject, Math.abs(x - w.subject));
        if (Math.abs(x - w.subject) > tol) continue;
      }
      ok += b - a;
      if (w.uncertain || !w.faces?.length || sg.decision.layout === "fit" || sg.decision.layout === "center" || sg.decision.layout === "none") continue;
      // where the crop sits inside this window: one track per framed person, left to right
      const inWin = (tr: Array<{ t: number; x: number; y: number }> | undefined) => (tr ?? []).filter((p) => p.t >= a - 1e-6 && p.t <= b + 1e-6);
      const xs = [inWin(sg.decision.track), inWin(sg.decision.track2)]
        .filter((tr) => tr.length)
        .map((tr) => trackCenter(tr).x)
        .sort((p, q) => p - q);
      for (let i = 0; i < Math.min(xs.length, w.faces.length); i++) worstFace = Math.max(worstFace, Math.abs(xs[i]! - w.faces[i]!));
    }
    const span = w.to - w.from;
    checks[`w${w.from}-${w.to}`] = `${Number((ok / span).toFixed(2))}${w.uncertain ? "?" : ""}`;
    if (w.uncertain) continue;
    scored += span;
    agreed += ok;
  }
  const agreement = scored > 0 ? agreed / scored : 1;
  checks["agreement"] = Number(agreement.toFixed(3));
  checks["faceErr"] = Number(worstFace.toFixed(3));
  checks["insetErr"] = Number(worstInset.toFixed(3));
  checks["subjectErr"] = Number(worstSubject.toFixed(3));
  const minAgree = c.expect.minAgreement ?? 0.8;
  if (agreement < minAgree)
    fails.push(`layout agrees with the labels for ${(agreement * 100).toFixed(0)}% of the labelled time, expected at least ${(minAgree * 100).toFixed(0)}%`);
  if (worstFace > tol) fails.push(`crop ${worstFace.toFixed(2)} of the width off a labelled face (tolerance ${tol})`);
  if (c.expect.tile) {
    // every stack piece must frame the webcam tile, at the labelled bounds
    const tol = c.expect.tile.tol ?? 0.03;
    const stacks = segs.filter((sg) => sg.decision.layout === "stack");
    const tiles = stacks.flatMap((sg) => (sg.decision.tile ? [sg.decision.tile] : []));
    const worst = tiles.length ? Math.max(...tiles.map((t) => boxErr(t, c.expect.tile!.box))) : NaN;
    checks["tile"] = tiles.length ? fmtBox(tiles[0]!) : "none";
    checks["tileErr"] = Number.isFinite(worst) ? Number(worst.toFixed(3)) : "n/a";
    if (tiles.length < stacks.length) fails.push(`${stacks.length - tiles.length} of ${stacks.length} stack pieces found no webcam tile`);
    if (worst > tol) fails.push(`tile ${worst.toFixed(2)} off the labelled bounds ${c.expect.tile.box.join(",")} (tolerance ${tol})`);
  }
  // layout churn: how often the layout changes, and the shortest stretch it keeps (the first and last may be cut by the range)
  const perMin = (segs.length / Math.max(1e-6, c.end - c.start)) * 60;
  const inner = segs.slice(1, -1).map((sg) => sg.end - sg.start);
  const shortest = inner.length ? Math.min(...inner) : c.end - c.start;
  checks["segmentsPerMin"] = Number(perMin.toFixed(1));
  checks["shortestSegment"] = Number(shortest.toFixed(2));
  if (c.expect.maxSegmentsPerMin !== undefined && perMin > c.expect.maxSegmentsPerMin)
    fails.push(`${segs.length} layout segments (${perMin.toFixed(1)} a minute), expected at most ${c.expect.maxSegmentsPerMin} a minute`);
  if (c.expect.minSegmentSec !== undefined && shortest < c.expect.minSegmentSec)
    fails.push(`a ${shortest.toFixed(1)} s segment, expected none under ${c.expect.minSegmentSec} s`);
  if (c.expect.minCutSteps !== undefined) {
    const steps = cutSteps(segs, c.sceneCuts ?? []);
    const off = steps.filter((n) => n !== 0).length;
    const worst = Math.max(0, ...steps.map(Math.abs));
    checks["cutSteps"] = steps.join(",");
    checks["cutStepFrames"] = worst;
    if (off) fails.push(`the crop changes place away from the cut at ${off} of ${steps.length} cuts, by up to ${worst} frames`);
    if (steps.length < c.expect.minCutSteps) fails.push(`the crop moves at ${steps.length} cuts, expected at least ${c.expect.minCutSteps}`);
  }
  if (c.expect.printed?.length) {
    // every pane's crop point, against the faces that are not people
    let points = 0;
    let onPrint = 0;
    for (const sg of segs) {
      if (sg.decision.layout !== "face" && sg.decision.layout !== "split" && sg.decision.layout !== "stack") continue;
      for (const p of [...sg.decision.track, ...(sg.decision.layout === "split" ? (sg.decision.track2 ?? []) : [])]) {
        if (p.t < sg.start - 1e-6 || p.t > sg.end + 1e-6) continue;
        points++;
        if (c.expect.printed.some(([x, y]) => Math.abs(p.x - x) < 0.06 && Math.abs(p.y - y) < 0.08)) onPrint++;
      }
    }
    checks["printedTargets"] = Number((onPrint / Math.max(1, points)).toFixed(3));
    if (onPrint) fails.push(`${onPrint} of ${points} crop points on a printed face`);
  }
  if (c.expect.minCropWidth !== undefined) {
    const share = verticalCrop(c.srcW, c.srcH).w / c.srcW;
    checks["cropWidth"] = Number(share.toFixed(3));
    if (segs.some((sg) => sg.decision.layout === "face") && share < c.expect.minCropWidth)
      fails.push(`face crop keeps ${(share * 100).toFixed(0)}% of the width`);
    const wide = segs.filter((sg) => sg.decision.layout === "split" || sg.decision.layout === "stack");
    if (wide.length) fails.push(`${wide.map((sg) => sg.decision.layout).join(",")} on a source that already fits the output`);
  }
  return { id, pass: !fails.length, metrics: checks, notes: fails.join("; ") || c.note || "" };
}

/**
 * How many output frames away from each scene cut inside a face crop the crop changes place (negative = early): the first
 * frame of a render (30 a second, a source frame goes to the nearest one) whose crop is nearer to where it sits 0.35 s
 * after the cut than to where it sat 0.35 s before, against the first frame that shows the new shot. Cuts the crop
 * does not move at (under 0.05 of the width) and cuts with another one that near are left out.
 */
function cutSteps(segs: LayoutSegment[], cuts: number[]): number[] {
  const around = 0.35;
  return cuts.flatMap((cut) => {
    const sg = segs.find((x) => x.decision.layout === "face" && cut - around > x.start && cut + around < x.end);
    if (!sg || cuts.some((c) => c !== cut && Math.abs(c - cut) < 2 * around)) return [];
    const drawn = localTrack(sg.decision.track, 0, sg.end);
    const x = (t: number) => trackAt(drawn, t).x;
    const [from, to] = [x(cut - around), x(cut + around)];
    if (Math.abs(to - from) < 0.05) return [];
    const shown = Math.round(cut * CLIP_FPS);
    for (let n = Math.ceil((cut - around) * CLIP_FPS); n <= (cut + around) * CLIP_FPS; n++)
      if ((x(n / CLIP_FPS) - from) / (to - from) >= 0.5) return [n - shown];
    return [];
  });
}

/** A hook case: where the hook lands over the clip's first seconds, against the faces each frame really had. */
function judgeHook(id: string, c: FramingCase, raw: FaceSample[], config: Parameters<typeof segmentLayouts>[1]): CaseResult {
  const samples = liveFaces(raw).samples;
  const cuts = c.sceneCuts ?? [];
  const dur = c.end - c.start;
  const auto = dropRepeatedPanes(segmentLayouts(samples, config, cuts, dur), samples, config, cuts);
  const segs = c.reframe ? [{ start: 0, end: dur, decision: forcedDecision(samples, c.reframe, config, cuts) }] : auto;
  const out = outputSize("9:16");
  const hook = c.hook ?? "";
  const panes = (d: LayoutSegment["decision"]) => ({
    layout: d.layout,
    content: d.content,
    tile: d.tile,
    cy: trackCenter(d.track).y,
    size: d.speakerSizes?.[0] ?? d.faceSize,
    ...(d.track2?.length ? { cy2: trackCenter(d.track2).y, size2: d.speakerSizes?.[1] } : {}),
  });
  const runs = segs.map((sg) => ({ start: sg.start, end: sg.end, faces: drawnFaces(panes(sg.decision), c.srcW, c.srcH, out) }));
  const seams = mergeSeamRuns(
    segs.map((sg) => ({ start: sg.start, end: sg.end, y: layoutSeamY(sg.decision.layout, sg.decision.content, c.srcW, c.srcH, out) })),
  );
  const y = hookYAt(defaultStyle, hook, runs, seams, out);
  const half = hookHalfHeight(hook, out);
  // the face each frame shows in the pane under the hook: the box nearest that pane's crop, through the same crop
  let frames = 0;
  let covered = 0;
  for (const s of samples.filter((x) => x.t < defaultStyle.hookSeconds)) {
    const sg = segs.find((x) => s.t >= x.start && s.t < x.end);
    if (!sg || (sg.decision.layout !== "face" && sg.decision.layout !== "split")) continue;
    const at = trackAt(sg.decision.track, s.t).x;
    const near = s.boxes.map((b) => ({ b, d: Math.abs((b.x1 + b.x2) / 2 - at) })).sort((p, q) => p.d - q.d)[0];
    if (!near || near.d > 0.1) continue;
    const p = panes(sg.decision);
    const crop = p.layout === "split" ? speakerCrop(c.srcW, c.srcH, (2 * out.w) / out.h, { cy: p.cy, size: p.size }) : { y: 0, h: c.srcH };
    const to = (v: number) => ((v * c.srcH - crop.y) / crop.h) * (p.layout === "split" ? 0.5 : 1);
    const [top, chin] = [to(near.b.y1), to(near.b.y2)];
    frames++;
    if (y + half > top + 0.4 * (chin - top) && y - half < chin) covered++;
  }
  const share = frames ? covered / frames : 1;
  const fails: string[] = [];
  if (!frames) fails.push("no frame with a face under the hook to judge");
  if (share > 0.1) fails.push(`the hook covers the speaker's eyes in ${(share * 100).toFixed(0)}% of the frames it is on`);
  if (c.expect.stays && y !== defaultStyle.hookY) fails.push(`the hook moved to ${y} with nothing in its way`);
  if (y > 0.5) fails.push(`the hook is at ${y}, in the lower half`);
  const metrics = { layout: segs.map((sg) => sg.decision.layout).join(","), hookY: y, hookOnFace: Number(share.toFixed(3)), frames };
  return { id, pass: !fails.length, metrics, notes: fails.join("; ") || c.note || "" };
}

export const framingSuite: Suite = {
  name: "framing",
  description: "speaker crops centre faces and avoid burned-in text; the crop holds still through sways and keeps the face in the 9:16 window",
  needs: [],
  async run(ctx) {
    const root = ctx.fixtures("framing");
    const cfg = ctx.config();
    const out: CaseResult[] = [];
    for (const name of (await fs.readdir(root)).sort()) {
      const dir = path.join(root, name);
      if (!(await fs.stat(dir)).isDirectory()) continue;
      const c = JSON.parse(await fs.readFile(path.join(dir, "case.json"), "utf8")) as FramingCase;
      // face-size floors are relative to the shorter source side, as in a render (identical for 16:9)
      const lcfg = { ...cfg, srcAspect: c.srcW / c.srcH };
      let samples: FaceSample[];
      try {
        samples = await samplesFor(ctx, c.samplesFrom ? path.join(root, c.samplesFrom) : dir, c);
      } catch (err) {
        out.push({ id: name, pass: false, skipped: `no samples and cannot generate: ${(err as Error).message.slice(0, 120)}` });
        continue;
      }
      if (c.kind === "split") {
        // as in a render: a printed face on the wall is not a third person
        const d = decideLayout(liveFaces(samples).samples, lcfg, []);
        const halfAspect = 1080 / 960;
        const checks: Record<string, number | string> = { layout: d.layout };
        const fails: string[] = [];
        if (c.expect.layout && d.layout !== c.expect.layout) fails.push(`layout ${d.layout}, expected ${c.expect.layout}`);
        const speakers = [
          { label: "A", track: d.track, size: d.speakerSizes?.[0] ?? d.faceSize },
          { label: "B", track: d.track2 ?? [], size: d.speakerSizes?.[1] ?? d.faceSize },
        ];
        for (const s of speakers) {
          if (!s.track.length) continue;
          const ctr = trackCenter(s.track);
          const crop = speakerCrop(c.srcW, c.srcH, halfAspect, { cy: ctr.y, size: s.size }, c.avoid ?? []);
          const x = cropX(c.srcW, crop.w, ctr.x);
          const offset = Math.abs(ctr.x * c.srcW - (x + crop.w / 2)) / crop.w;
          checks[`${s.label}.face`] = `${ctr.x.toFixed(2)},${ctr.y.toFixed(2)}`;
          checks[`${s.label}.offset`] = Number(offset.toFixed(3));
          checks[`${s.label}.cropW`] = Number((crop.w / c.srcW).toFixed(2));
          const drift = Math.max(...s.track.map((p) => Math.abs(p.x - ctr.x)));
          checks[`${s.label}.drift`] = Number(drift.toFixed(3));
          if (c.expect.maxDrift !== undefined && drift > c.expect.maxDrift) fails.push(`speaker ${s.label} crop drifts ${drift.toFixed(2)} from its speaker`);
          if (offset > (c.expect.maxOffset ?? 0.2)) fails.push(`speaker ${s.label} off-centre by ${(offset * 100).toFixed(0)}% of the crop`);
          const faceY = ctr.y * c.srcH;
          for (const b of c.avoid ?? []) {
            const overlaps = crop.y < b.y2 * c.srcH && crop.y + crop.h > b.y1 * c.srcH;
            if (overlaps && faceY < b.y1 * c.srcH) fails.push(`speaker ${s.label} crop includes text band ${b.y1}-${b.y2}`);
          }
          if (faceY < crop.y || faceY > crop.y + crop.h) fails.push(`speaker ${s.label} face outside crop vertically`);
        }
        out.push({ id: name, pass: !fails.length, metrics: checks, notes: fails.join("; ") || c.note || "" });
      } else if (c.kind === "content") {
        // the way a render does it: segment the clip (with its scene cuts), judge the stack piece
        const segs = segmentLayouts(samples, lcfg, c.sceneCuts ?? [], c.end - c.start);
        const d =
          segs.find((sg) => sg.decision.layout === "stack" && sg.decision.content && !isFullFrame(sg.decision.content))?.decision ??
          decideLayout(samples, lcfg, c.sceneCuts ?? []);
        const fails: string[] = [];
        const checks: Record<string, number | string> = { layout: d.layout, share: d.contentSignals?.share ?? 0 };
        if (c.expect.layout && d.layout !== c.expect.layout)
          fails.push(`layout ${d.layout}, expected ${c.expect.layout}${d.contentSignals?.rejected ? ` (${d.contentSignals.rejected})` : ""}`);
        const want = c.expect.content;
        if (want) {
          const r = d.content;
          if (!r || isFullFrame(r)) fails.push("no content region found");
          else {
            const side = contentSide(r);
            checks["side"] = side ?? "inset";
            checks["contentX"] = `${r.x1}-${r.x2}`;
            checks["reason"] = d.reason;
            if (want.side && side !== want.side) fails.push(`content on the ${side}, expected ${want.side}`);
            if (want.box && [r.x1, r.y1, r.x2, r.y2].some((v, i) => Math.abs(v - want.box![i]!) > 0.03))
              fails.push(`content ${r.x1},${r.y1},${r.x2},${r.y2}, expected ${want.box.join(",")}`);
            if (r.x2 - r.x1 < want.minWidth) fails.push(`content ${(r.x2 - r.x1).toFixed(2)} wide, expected at least ${want.minWidth}`);
          }
        }
        if (c.expect.segments) {
          const got = segs.map((sg) => sg.decision.layout);
          checks["segments"] = got.join(",");
          if (got.join(",") !== c.expect.segments.join(",")) fails.push(`segments ${got.join(",")}, expected ${c.expect.segments.join(",")}`);
        }
        if (c.expect.edges) {
          const got = segs.slice(0, -1).map((sg) => Number(sg.end.toFixed(1)));
          checks["edges"] = got.join(",");
          const off = c.expect.edges.some((e, i) => got[i] === undefined || Math.abs(got[i]! - e) > 0.3);
          if (off || got.length !== c.expect.edges.length) fails.push(`boundaries at ${got.join(",")} s, expected ${c.expect.edges.join(",")} (+-0.3)`);
        }
        out.push({ id: name, pass: !fails.length, metrics: checks, notes: fails.join("; ") || c.note || "" });
      } else if (c.kind === "shots") {
        out.push(judgeShots(name, c, samples, lcfg));
      } else if (c.kind === "hook") {
        out.push(judgeHook(name, c, samples, lcfg));
      } else if (c.kind === "tile") {
        out.push(judgeTile(name, c, samples, lcfg));
      } else {
        out.push(judgeTrack(name, c, samples));
      }
    }
    return out;
  },
  summarize(results) {
    const offs = results.flatMap((r) => ["A.offset", "B.offset"].map((k) => r.metrics?.[k]).filter((v): v is number => typeof v === "number"));
    const errs = results.map((r) => r.metrics?.["medianErrPx"]).filter((v): v is number => typeof v === "number");
    const agree = results
      .filter((r) => !r.skipped)
      .map((r) => r.metrics?.["agreement"])
      .filter((v): v is number => typeof v === "number");
    const tileErrs = results
      .filter((r) => !r.skipped)
      .map((r) => r.metrics?.["tileErr"])
      .filter((v): v is number => typeof v === "number");
    const churn = results
      .filter((r) => !r.skipped)
      .map((r) => r.metrics?.["segmentsPerMin"])
      .filter((v): v is number => typeof v === "number");
    const printed = results
      .filter((r) => !r.skipped)
      .map((r) => r.metrics?.["printedTargets"])
      .filter((v): v is number => typeof v === "number");
    const hooks = results
      .filter((r) => !r.skipped)
      .map((r) => r.metrics?.["hookOnFace"])
      .filter((v): v is number => typeof v === "number");
    const steps = results
      .filter((r) => !r.skipped)
      .map((r) => r.metrics?.["cutStepFrames"])
      .filter((v): v is number => typeof v === "number");
    const allTracks = results.filter((r) => !r.skipped && typeof r.metrics?.["movesPerMin"] === "number");
    // someone walking across the frame needs the crop to move: how much it moves is only a fault in the other cases
    const tracks = allTracks.filter((r) => !r.metrics?.["walks"]);
    const walks = allTracks.filter((r) => r.metrics?.["walks"]);
    const trackMetric = (k: string) => tracks.map((r) => r.metrics![k] as number);
    const walkMetric = (k: string) => walks.map((r) => r.metrics?.[k] as number);
    return {
      worstMovesPerMin: { value: tracks.length ? Math.max(...trackMetric("movesPerMin")) : 0, better: "lower", tolerance: 0.5 },
      worstPanPerMin: { value: tracks.length ? Math.max(...trackMetric("panPerMin")) : 0, better: "lower", tolerance: 0.1 },
      worstFaceInView: { value: tracks.length ? Math.min(...trackMetric("inView")) : 1, better: "higher", tolerance: 0.01 },
      worstFaceInMargin: { value: tracks.length ? Math.min(...trackMetric("inMargin")) : 1, better: "higher", tolerance: 0.02 },
      worstWalkInView: { value: walks.length ? Math.min(...walkMetric("inView")) : 1, better: "higher", tolerance: 0.01 },
      worstWalkPanPerMin: { value: walks.length ? Math.max(...walkMetric("panPerMin")) : 0, better: "lower", tolerance: 1 },
      worstSegmentsPerMin: { value: churn.length ? Math.max(...churn) : 0, better: "lower", tolerance: 1 },
      worstHookOnFace: { value: hooks.length ? Math.max(...hooks) : 0, better: "lower", tolerance: 0.05 },
      worstPrintedTargets: { value: printed.length ? Math.max(...printed) : 0, better: "lower", tolerance: 0 },
      worstCutStepFrames: { value: steps.length ? Math.max(...steps) : 0, better: "lower", tolerance: 0 },
      worstShotAgreement: { value: agree.length ? Math.min(...agree) : 1, better: "higher", tolerance: 0.05 },
      worstTileErr: { value: tileErrs.length ? Math.max(...tileErrs) : 0, better: "lower", tolerance: 0.01 },
      worstSpeakerOffset: { value: offs.length ? Math.max(...offs) : 0, better: "lower", tolerance: 0.03 },
      worstTrackErrPx: { value: errs.length ? Math.max(...errs) : 0, better: "lower", tolerance: 6 },
      passRate: { value: Number((results.filter((r) => r.pass).length / (results.length || 1)).toFixed(2)), better: "higher" },
    };
  },
};
