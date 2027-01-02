import { languageForModel } from "../ai/spoken-languages.js";
import path from "node:path";
import { capDiagnostics } from "../transcript-limits.js";
import fs from "node:fs/promises";
import { eq, and } from "drizzle-orm";
import { schema } from "../db/index.js";
import type { Transcript } from "../db/schema.js";
import { keys } from "../storage/index.js";
import { removeScratchClip } from "../storage/sweep.js";
import type { Services } from "../services.js";
import { errorKind, failedRow, type StageContext } from "./common.js";
import { renderSource } from "./windows.js";
import { takeThumbnail } from "./thumbnail.js";
import { rangeTag } from "../projects/ranges.js";
import { finalizeProjectIfDone as finalizeInTx, requestPrepare } from "./lifecycle.js";
import { watermarkFor } from "../quota.js";
import { buildAss, renderedCaptions } from "./captions.js";
import { cutRanges, cutPlan } from "./disfluency.js";
import { needsPrepare } from "./manual.js";
import { attachText, voteTrace } from "./content-region.js";
import { createHash } from "node:crypto";
import { growOverlays, sampleClipText, overlayWindows, tightenOverlays, dropFaceOverlaps, mergeRegions } from "./overlays.js";
import { speechSegments, planPauseTrim, VAD_SR } from "../audio/vad.js";
import { measureLoudness, speechGainDb, PEAK_LIMITER, type Loudness } from "../audio/loudness.js";
import { clipPcm } from "../audio/pcm.js";
import { alignWordTimes } from "../audio/align.js";
import {
  activeSpeakers,
  speechAt,
  speakerPlan,
  followSpeakers,
  asksWhoTalks,
  readsTalker,
  shotSeatPaths,
  followTalker,
  FACE_SWITCH_SEC,
  type SpeakerTimeline,
} from "./speaker.js";
import { refineCuts, type CutRange, type RefineResult } from "./audiocuts.js";
import { normalizeToken, upperCase } from "@reelsaw/shared";
import { hasSplitPieces, toWords } from "./transcript.js";
import {
  textHeavyRuns,
  dropRepeatedPanes,
  fitTextHeavy,
  sampleFaces,
  liveFaces,
  piecewiseExpr,
  localTrack,
  suffixLabels,
  coverTimeline,
  resolveSegments,
  newLayoutDiag,
  trackCenter,
  holdFaceThroughStacks,
  sparseTrack,
  type Layout,
  type LayoutDecision,
  type FaceSample,
  type TimelineMode,
  type SectionAdjust,
} from "./layout.js";
import {
  OVERLAY_PAD_X,
  OVERLAY_PAD_Y,
  frameCrop,
  outputSize,
  drawnFaces,
  hookYAt,
  layoutForShape,
  resolveStyle,
  resolveFraming,
  speakerCrop,
  cropX,
  contentStackGeometry,
  isFullFrame,
  tileCrop,
  shiftRegion,
  overlayKind,
  TEXT_OVERLAY_DEFAULTS,
  ASSET_OVERLAY_DEFAULT_W,
  fitFades,
  CLIP_AUDIO_DEFAULTS,
  clipLayers,
  isStickerAsset,
  freezeWindows,
  MIN_FREEZE_SEC,
  type AssetLayer,
  type TextLayer,
  type AudioLayer,
  type ContentRegion,
  masksSourceText,
  planPunchIns,
  punchInAnchor,
  PUNCH_IN,
  type PunchIn,
  layoutSeamY,
  mergeSeamRuns,
  type DetectedSegment,
  type ClipDiagnostics,
  type SourceOverlay,
  type ClipOverlay,
  type ClipAudio,
} from "@reelsaw/shared";
import { WATERMARK_LOGO, watermarkPlacement, type TextOverlayEvent } from "./captions.js";
import { ensureFontsDir, loadFontState, mergeGlyphs, missingGlyphs, pickFont, systemGlyphs, uploadedGlyphs } from "../fonts.js";
import { languageCode } from "./language.js";
import type { Logger } from "../log.js";
import { filterThreadArgs, seekVideoArgs, type VideoEncoder } from "../media.js";
import { ENCODE_PASS_CPU, SAMPLE_CPU, sceneScanCpu } from "../resources.js";
import {
  bumperConcat,
  bumperFrames,
  planTransitions,
  hasTransitions,
  type TransitionPlan,
  resolveClipBumpers,
  ensureNormalised,
  ensureRaster,
  isSvgAsset,
  RASTER_WIDTH,
  BUMPER_FPS,
} from "./bumpers.js";

/** Soft edge of a burned-in text blur, as a fraction of the source height (`sourceVideo`). */
const BLUR_FEATHER = 0.01;
/** A clip's frame rate: the one its intro and outro are conformed to. */
const CLIP_FPS = BUMPER_FPS;
/** The source span a hold piece trims: one frame at the clip's rate, cloned for the rest of the hold (`tpad`). */
export const HOLD_SRC_SEC = 1 / CLIP_FPS;
/** How long a burned-in text blur takes to fade in before its text shows and out after it goes. */
const BLUR_FADE_SEC = 0.25;

export const FIT_CHAIN = (w: number, h: number) =>
  `[0:v]split=2[bg][fg];` +
  `[bg]scale=${w}:${h}:force_original_aspect_ratio=increase,crop=${w}:${h},boxblur=luma_radius=40:luma_power=2:chroma_radius=20:chroma_power=2[bgb];` +
  `[fg]scale=${w}:${h}:force_original_aspect_ratio=decrease[fgs];` +
  `[bgb][fgs]overlay=(W-w)/2:(H-h)/2`;

/**
 * Build the ffmpeg filter chain for a resolved layout.
 * `track` (normalized face centers over clip time) drives the moving crop for "face" and "stack".
 */
/** Extra framing inputs: face size per speaker and burned-in text bands to keep out of speaker crops. */
export interface FrameGeometry {
  size?: number;
  size2?: number | undefined;
  avoid?: Array<{ y1: number; y2: number }>;
  /** "stack": the region of the frame shown on top (absent or the whole frame = the classic stack) */
  content?: ContentRegion;
  /** "stack": the speaker is a webcam tile at these bounds; the bottom pane shows the tile alone (`tileCrop`) */
  tile?: ContentRegion;
  /** the user's fixed crop for the first pane (the only pane, the top of a split, the speaker of a stack): shown with `fitPane` */
  crop?: ContentRegion;
  /** the user's fixed crop for the bottom pane of a split */
  crop2?: ContentRegion;
  /** the output frame (`outputSize` of the style's shape); absent = 1080x1920 */
  out?: { w: number; h: number };
  /** punch-in zooms on this piece's clock (`planPunchIns`), and how far they zoom; only for a piece `punchInAnchor` allows */
  punchIn?: { zooms: PunchIn[]; scale: number };
}

/**
 * The punch-in curve as an ffmpeg expression of `t` (the piece's clock): `punchInLevel` in @reelsaw/shared, written
 * out per zoom (smoothstep up, smoothstep down, the lower of the two) so the render and the preview zoom alike.
 */
export function punchInExpr(zooms: PunchIn[], scale: number): string {
  const sm = (u: string) => `(${u})*(${u})*(3-2*(${u}))`;
  const terms = zooms.map((z) => `min(${sm(`clip((t-${z.start.toFixed(3)})/${PUNCH_IN.in},0,1)`)},${sm(`clip((${z.end.toFixed(3)}-t)/${PUNCH_IN.out},0,1)`)})`);
  return `(1+${(scale - 1).toFixed(4)}*(${terms.join("+")}))`;
}

/**
 * Zooms a framed piece (w x h) in place: a copy scaled up per frame is laid over it, about the zoom's anchor.
 * `scale` with eval=frame changes its output size, which `overlay` takes frame by frame (a crop after it would not).
 */
function punchInChain(chain: string, w: number, h: number, p: NonNullable<FrameGeometry["punchIn"]>): string {
  const z = punchInExpr(p.zooms, p.scale);
  const zw = `2*trunc(${w}*${z}/2)`;
  const zh = `2*trunc(${h}*${z}/2)`;
  const { ax, ay } = p.zooms[0]!;
  return (
    `${chain},split=2[pzb][pzf];[pzf]scale=w='${zw}':h='${zh}':eval=frame:flags=bicubic[pzs];` +
    `[pzb][pzs]overlay=x='-${ax}*(${zw}-${w})':y='-${ay}*(${zh}-${h})':eval=frame,setsar=1`
  );
}

/**
 * A part of the source shown in a pane at its own aspect over a blurred copy of itself (the way `fit`
 * shows a frame): a webcam tile in the speaker pane of a stack, or a crop the user fixed on any pane.
 * Reads `[in]`; with `outLabel` the chain ends in `[out];`, without it the overlay is left open for
 * the caller to finish (`,setsar=1`). Labels inside are prefixed with `tag` so two panes can coexist.
 */
export function fitPane(srcW: number, srcH: number, region: ContentRegion, paneW: number, paneH: number, inLabel: string, outLabel: string, tag = "t"): string {
  const c = tileCrop(srcW, srcH, region);
  const blur = "boxblur=luma_radius=40:luma_power=2:chroma_radius=20:chroma_power=2";
  return (
    `[${inLabel}]crop=${c.w}:${c.h}:${c.x}:${c.y},split=2[${tag}bg][${tag}fg];` +
    `[${tag}bg]scale=${paneW}:${paneH}:force_original_aspect_ratio=increase,crop=${paneW}:${paneH},${blur}[${tag}bgb];` +
    `[${tag}fg]scale=${paneW}:${paneH}:force_original_aspect_ratio=decrease:flags=lanczos[${tag}fgs];` +
    `[${tag}bgb][${tag}fgs]overlay=(W-w)/2:(H-h)/2${outLabel ? `[${outLabel}];` : ""}`
  );
}

export function layoutFilter(
  layout: Layout,
  srcW: number,
  srcH: number,
  track: LayoutDecision["track"] = [],
  track2: LayoutDecision["track"] = [],
  geo: FrameGeometry = {},
): { chain: string; width: number; height: number } {
  const out = framedChain(layout, srcW, srcH, track, track2, geo);
  return geo.punchIn?.zooms.length ? { ...out, chain: punchInChain(out.chain, out.width, out.height, geo.punchIn) } : out;
}

function framedChain(
  layout: Layout,
  srcW: number,
  srcH: number,
  track: LayoutDecision["track"],
  track2: LayoutDecision["track"],
  geo: FrameGeometry,
): { chain: string; width: number; height: number } {
  const OUT_W = geo.out?.w ?? 1080;
  const OUT_H = geo.out?.h ?? 1920;
  if (layout === "none") {
    const w = Math.round(srcW / 2) * 2;
    const h = Math.round(srcH / 2) * 2;
    return { chain: `[0:v]scale=${w}:${h},setsar=1`, width: w, height: h };
  }
  // every chain ends with setsar=1 so differently framed segments can be concatenated
  // a crop the user fixed on a whole-frame pane: that part of the source, fitted at its own shape over a blurred copy
  if (geo.crop && layout !== "split" && layout !== "stack")
    return { chain: `${fitPane(srcW, srcH, geo.crop, OUT_W, OUT_H, "0:v", "")},setsar=1`, width: OUT_W, height: OUT_H };
  if (layout === "fit") return { chain: `${FIT_CHAIN(OUT_W, OUT_H)},setsar=1`, width: OUT_W, height: OUT_H };

  // crop window: full height, the frame's shape (or full width if the source is narrower than the frame)
  const vc = frameCrop(srcW, srcH, OUT_W / OUT_H);
  const cropW = Math.round(vc.w);
  const cropH = Math.round(vc.h);
  const xs = track.map((p) => ({ t: p.t, v: Math.max(0, Math.min(srcW - cropW, p.x * srcW - cropW / 2)) }));
  const xExpr = !xs.length ? `(iw-${cropW})/2` : piecewiseExpr(xs, 2);
  const even = (v: number) => Math.max(2, Math.round(v / 2) * 2);

  if (layout === "split") {
    // two speakers stacked, each crop sized to its face (≈3 face-heights) so it can actually centre
    // the speaker; a full-height 9:8 crop of a wide shot is ~60% of the frame and pins edge faces
    const halfH = OUT_H / 2;
    const mk = (tr: LayoutDecision["track"], size: number | undefined, label: string, out: string) => {
      const c = speakerCrop(srcW, srcH, OUT_W / halfH, { cy: trackCenter(tr).y, size: size ?? 0.3 }, geo.avoid);
      const w = even(c.w);
      const h = even(c.h);
      const pts = tr.map((p) => ({ t: p.t, v: cropX(srcW, w, p.x) }));
      const x = pts.length ? piecewiseExpr(pts, 2) : `(iw-${w})/2`;
      return `[${label}]crop=${w}:${h}:x='${x}':y=${c.y},scale=${OUT_W}:${halfH}:flags=lanczos[${out}]`;
    };
    const t2 = track2.length ? track2 : track;
    // a pane the user fixed to a part of the source shows just that, at its own shape over a blurred copy
    const top = geo.crop ? fitPane(srcW, srcH, geo.crop, OUT_W, halfH, "a", "as", "ta") : `${mk(track, geo.size, "a", "as")};`;
    const bottom = geo.crop2 ? fitPane(srcW, srcH, geo.crop2, OUT_W, halfH, "b", "bs", "tb") : `${mk(t2, geo.size2 ?? geo.size, "b", "bs")};`;
    return {
      chain: `[0:v]split=2[a][b];` + top + bottom + `[as][bs]vstack,setsar=1`,
      width: OUT_W,
      height: OUT_H,
    };
  }
  if (layout === "stack" && geo.content && !isFullFrame(geo.content)) {
    // top half: just the content region (an app screen or title card), kept at its own aspect over a
    // blurred copy of itself; bottom half: the speaker, cropped from the part of the frame it is not on
    const halfH = OUT_H / 2;
    const g = contentStackGeometry(srcW, srcH, geo.content, { cy: trackCenter(track).y, size: geo.size ?? 0.3 }, OUT_W / halfH, geo.avoid);
    const px1 = Math.floor(g.content.x / 2) * 2;
    const py1 = Math.floor(g.content.y / 2) * 2;
    const pw = Math.floor(g.content.w / 2) * 2;
    const ph = Math.floor(g.content.h / 2) * 2;
    const free = g.free;
    const zoomW = Math.floor(g.zoom.w / 2) * 2;
    const zoomH = Math.floor(g.zoom.h / 2) * 2;
    const zoomY = Math.round(g.zoom.y);
    const zx = track.map((tp) => ({ t: tp.t, v: Math.max(free.lo, Math.min(free.hi - zoomW, tp.x * srcW - zoomW / 2)) }));
    const zxExpr = zx.length ? piecewiseExpr(zx, 2) : `${Math.round((free.lo + free.hi - zoomW) / 2)}`;
    const blur = "boxblur=luma_radius=40:luma_power=2:chroma_radius=20:chroma_power=2";
    const fixed = geo.crop ?? geo.tile;
    const bots = fixed
      ? fitPane(srcW, srcH, fixed, OUT_W, halfH, "bot", "bots")
      : `[bot]crop=${zoomW}:${zoomH}:x='${zxExpr}':y=${zoomY},scale=${OUT_W}:${halfH}:flags=lanczos[bots];`;
    return {
      chain:
        `[0:v]split=2[psrc][bot];` +
        `[psrc]crop=${pw}:${ph}:${px1}:${py1},split=2[pbg][pfg];` +
        `[pbg]scale=${OUT_W}:${halfH}:force_original_aspect_ratio=increase,crop=${OUT_W}:${halfH},${blur}[pbgb];` +
        `[pfg]scale=${OUT_W}:${halfH}:force_original_aspect_ratio=decrease:flags=lanczos[pfgs];` +
        `[pbgb][pfgs]overlay=(W-w)/2:(H-h)/2[tops];` +
        bots +
        `[tops][bots]vstack,setsar=1`,
      width: OUT_W,
      height: OUT_H,
    };
  }
  if (layout === "stack") {
    // top: whole frame letterboxed to the frame's width; bottom: speaker crop sized to the (small) face
    const fittedH = Math.round((OUT_W * srcH) / srcW / 2) * 2;
    // a portrait source already fills 9:16: leaving the speaker pane at 0 makes `scale=1080:0` fail
    const topH = Math.min(fittedH, OUT_H - 2);
    const botH = OUT_H - topH;
    const c = speakerCrop(srcW, srcH, OUT_W / botH, { cy: trackCenter(track).y, size: geo.size ?? 0.17 }, geo.avoid);
    const zoomW = even(c.w);
    const zoomH = even(c.h);
    const zx = track.map((p) => ({ t: p.t, v: cropX(srcW, zoomW, p.x) }));
    const zxExpr = zx.length ? piecewiseExpr(zx, 2) : `(iw-${zoomW})/2`;
    // a webcam tile (or a crop the user fixed): the bottom pane is that alone, not a face-sized crop that would reach past it
    const fixed = geo.crop ?? geo.tile;
    const bots = fixed
      ? fitPane(srcW, srcH, fixed, OUT_W, botH, "bot", "bots")
      : `[bot]crop=${zoomW}:${zoomH}:x='${zxExpr}':y=${c.y},scale=${OUT_W}:${botH}:flags=lanczos[bots];`;
    return {
      chain: `[0:v]split=2[top][bot];` + `[top]scale=${OUT_W}:${topH}:flags=lanczos[tops];` + bots + `[tops][bots]vstack,setsar=1`,
      width: OUT_W,
      height: OUT_H,
    };
  }
  // face / center
  return {
    chain: `[0:v]crop=${cropW}:${cropH}:x='${xExpr}':y='(ih-${cropH})/2',scale=${OUT_W}:${OUT_H}:flags=lanczos,setsar=1`,
    width: OUT_W,
    height: OUT_H,
  };
}

/**
 * A path for a filter option written as name='…' in a filtergraph. The graph parser takes the quoted text
 * literally, then the option parser unescapes it: backslash first, then ':' (its separator). A quote has to
 * leave the quoted text, pass the graph parser as \' and reach the option parser as an escaped quote.
 */
function escapeFilterPath(p: string): string {
  return p.replace(/[\\:]/g, (c) => `\\${c}`).replace(/'/g, "'\\\\\\''");
}

/** Short checksum of a sample's contents (time, face boxes, divider, text boxes): two renders of one clip log the same value. */
function sampleDigest(s: FaceSample | undefined): string | null {
  return s
    ? createHash("sha1")
        .update(JSON.stringify([s.t, s.boxes, s.divider, s.text]))
        .digest("hex")
        .slice(0, 10)
    : null;
}

export async function renderClip(ctx: StageContext, clipId: string, jobGen?: number) {
  const { svc, projectId, db } = ctx;
  const project = await ctx.project();
  const clip = await db.query.clips.findFirst({ where: and(eq(schema.clips.id, clipId), eq(schema.clips.projectId, projectId)) });
  const log = ctx.log.child({ clipId });
  if (!clip || clip.deletedAt) return; // deleted (or replaced by a re-analyze); nothing to do
  // the generation this job renders; jobs from before generations existed render the current one
  const gen = jobGen ?? clip.renderGen;
  if (gen !== clip.renderGen) {
    log.info({ jobGen: gen, currentGen: clip.renderGen }, "stale render job (clip changed since); skipping");
    return;
  }
  if (needsPrepare(clip)) {
    // clip.prepare renders it once metadata/bounds exist; make sure that job exists and stop here
    // restart: false keeps a prepare job already running (and leaves this render job alone)
    await svc.tx((u) => requestPrepare(svc, u, projectId, clipId, { restart: false }));
    log.warn("render requested before the clip was prepared; sent back to clip.prepare");
    return;
  }

  if (clip.status === "done" && clip.outputKey && (await svc.storage.exists(clip.outputKey))) {
    await finalizeProjectIfDone(svc, projectId);
    return;
  }
  await ctx.acquire("render", 512, { clipId });
  // a preview-sized source (a plan's sourceHeight) renders from a full-quality window of the clip (windows.ts)
  const src = await renderSource(ctx, project, clip);
  const sourcePath = src.path;
  /** the clip's start on the render file's clock: everything that reads pixels or sound from `sourcePath` uses it */
  const at = clip.startSec - src.offsetSec;
  const clipsDir = path.join(await ctx.dir(), "clips");
  await fs.mkdir(clipsDir, { recursive: true });
  // per-generation scratch names: an overlapping stale render never touches these files
  const outPath = path.join(clipsDir, `${clip.id}.${gen}.mp4`);
  const thumbPath = path.join(clipsDir, `${clip.id}.${gen}.jpg`);

  const renderStarted = Date.now();
  const started = await svc.tx(async (u) => {
    const r = await u.db
      .update(schema.clips)
      .set({ status: "rendering", error: null, updatedAt: new Date() })
      .where(and(eq(schema.clips.id, clipId), eq(schema.clips.renderGen, gen)))
      .returning({ id: schema.clips.id });
    if (r.length) await u.emit("clip.rendering", { projectId: projectId, clipId });
    return r.length > 0;
  });
  if (!started) {
    log.info({ gen }, "clip changed before rendering started; skipping");
    return;
  }

  const settings = project.settings;
  const style = resolveStyle(settings, clip.style);
  // the frame this clip renders into (style `shape`); every framing below is drawn at this size
  const frame = outputSize(style.shape);
  const duration = clip.endSec - clip.startSec;
  log.debug(
    { gen, index: clip.index, startSec: clip.startSec, endSec: clip.endSec, durationSec: Number(duration.toFixed(2)), origin: clip.origin },
    "render start",
  );
  const srcW = src.width;
  const srcH = src.height;

  // framing: user sections (absolute seconds) over a default mode (legacy clip/project override, else auto)
  // (resolveFraming is the same reading get_clip reports; the project's adjustment goes with the project's mode, not with a legacy per-clip override)
  const framing = resolveFraming(clip, settings);
  const defaultMode: TimelineMode = framing.mode;
  const sections = framing.sections.map((sc) => ({ ...sc, start: sc.start - clip.startSec, end: sc.end - clip.startSec, mode: sc.mode as TimelineMode }));
  const timeline = coverTimeline(duration, sections, defaultMode, framing.adjust);
  log.debug(
    {
      defaultMode,
      sections: sections.length,
      timeline: timeline.map((pc) => ({ start: Number(pc.start.toFixed(2)), end: Number(pc.end.toFixed(2)), mode: pc.mode })),
    },
    "framing requested",
  );
  const needsFaces = timeline.some((pc) => pc.mode === "auto" || pc.mode === "face" || pc.mode === "split" || pc.mode === "stack");
  const transcriptMeta = await db.query.transcripts.findFirst({
    where: eq(schema.transcripts.projectId, projectId),
    columns: { sceneCuts: true, overlays: true, textProfile: true },
  });
  // burned-in captions / watermarks: keep them out of speaker crops, blur whatever is still visible
  // presentations (slide decks, screen shares) keep their text unless the user asked to hide it anyway
  let overlays: SourceOverlay[] = masksSourceText(settings.sourceText, transcriptMeta?.textProfile) ? (transcriptMeta?.overlays ?? []) : [];
  // per-clip text scan: grows/times burned-in text regions, and finds slides to show whole in auto framing
  const needsTextScan = !!svc.text && (overlays.length > 0 || timeline.some((pc) => pc.mode === "auto"));
  const frames = needsTextScan
    ? await svc.resources
        .withCpu({ kind: "sample", cpu: SAMPLE_CPU, ids: { projectId: clip.projectId } }, (threads) =>
          sampleClipText({ detector: svc.text!, ffmpegPath: svc.config.FFMPEG_PATH, threads, signal: ctx.signal }, sourcePath, at, duration),
        )
        .catch((err) => {
          log.warn({ err }, "per-clip text scan failed; using project regions");
          return [];
        })
    : [];
  if (overlays.length && svc.text) {
    // the project scan samples the whole video sparsely; this clip may show a longer line or a
    // second line it never saw. Re-detect inside the clip and grow the regions to every box seen.
    const clipBoxes = frames.filter((f) => !f.slide).flatMap((f) => f.boxes);
    const grown = mergeRegions(growOverlays(overlays, clipBoxes, { quantile: 1, pad: 0.008 }));
    // blur only while the text is on screen; regions never seen in this clip are dropped
    const timed = overlayWindows(grown, frames, duration).filter((o) => !o.windows || o.windows.length > 0);
    // and only over the text of each stretch, not the clip-wide extent of the band
    const pieces = tightenOverlays(timed, frames, duration, { cores: overlays });
    log.info(
      { projectRegions: overlays, clipRegions: timed, pieces: pieces.length, clipBoxes: clipBoxes.length, slides: frames.filter((f) => f.slide).length },
      "burned-in text regions",
    );
    overlays = pieces;
  }
  // keep speaker crops clear only of text that is on screen for much of the clip; brief text is just blurred
  let avoid = overlays.filter((o) => (o.share ?? 1) >= 0.5).map((o) => ({ y1: o.y1, y2: o.y2 }));
  // a webcam tile is stored as detected; the pane's nudge moves its window here (and in the editor preview), kept inside the frame.
  // A crop the user fixed is shown as is (`adjustDecision` already dropped the tile and applied a top crop).
  const geoOf = (d: LayoutDecision, adjust?: SectionAdjust): FrameGeometry => ({
    out: frame,
    size: d.speakerSizes?.[0] ?? d.faceSize,
    size2: d.speakerSizes?.[1],
    avoid,
    ...(d.content ? { content: d.content } : {}),
    ...(d.tile && !adjust?.crop ? { tile: shiftRegion(d.tile, adjust?.offsetX ?? 0, adjust?.offsetY ?? 0) } : {}),
    // a picture inset between bars is shown on its own (a crop the user fixed wins): `fitPane` fills the output with it when it is 9:16
    ...(adjust?.crop ? { crop: adjust.crop } : d.layout === "fit" && d.inset ? { crop: d.inset } : {}),
    ...(adjust?.crop2 ? { crop2: adjust.crop2 } : {}),
  });
  // Shot changes, on the clip's clock: from the scenes refine step when it ran for this project, else
  // detected on the clip itself (one 320 px decode of the clip, seconds next to the render). The layout
  // needs them whatever the project opted into: without cuts a multi-camera source holds a layout
  // across edits and pans inside a shot (a split pane on an empty seat, the crop sliding to another
  // person) instead of segmenting per shot and snapping at the cut.
  const cutsFrom: "project" | "clip" | "none" = transcriptMeta?.sceneCuts ? "project" : needsFaces && svc.faces ? "clip" : "none";
  const sceneCuts =
    cutsFrom === "clip"
      ? (
          await svc.resources
            .withCpu({ kind: "scene-scan", cpu: sceneScanCpu(svc.config.SCENE_SCAN_THREADS), ids: { projectId: clip.projectId } }, (threads) =>
              svc.media.detectScenes(sourcePath, { signal: ctx.signal, range: { start: at, duration }, threads }),
            )
            .catch((err: unknown) => {
              if (ctx.signal.aborted) throw err;
              log.warn({ err }, "shot changes of the clip not detected, rendering without cuts");
              return [] as number[];
            })
        ).filter((c) => c > 0 && c < duration)
      : (transcriptMeta?.sceneCuts ?? []).map((c) => c - clip.startSec).filter((c) => c > 0 && c < duration);
  let samples: FaceSample[] = [];
  if (svc.faces && needsFaces) {
    await ctx.progress(0.02, `Detecting faces for clip ${clip.index + 1}`, { clipId });
    const faces = svc.faces;
    samples = await svc.resources.withCpu({ kind: "sample", cpu: SAMPLE_CPU, ids: { projectId: clip.projectId } }, (threads) =>
      sampleFaces(faces, {
        ffmpegPath: svc.config.FFMPEG_PATH,
        threads,
        source: sourcePath,
        startSec: at,
        durationSec: duration,
        signal: ctx.signal,
        sampleFps: 4,
        srcAspect: srcW / srcH,
      }),
    );
    const filtered = liveFaces(samples);
    if (filtered.dropped.length) log.info({ dropped: filtered.dropped }, "ignoring static faces (posters/photos)");
    if (filtered.printed.length) log.info({ printed: filtered.printed }, "ignoring faces printed on clothes");
    // text boxes seen by the per-clip scan (one pass, no extra decode) tell a content region beside the speaker from a plain talking head
    samples = attachText(
      filtered.samples,
      frames.map((f) => ({ t: f.t, all: f.all })),
    );
  }
  // never blur a face: a region that keeps landing on one (while it is "on") is trimmed back to where
  // the faces end (captions under a close-up's chin), or dropped as scene texture
  if (overlays.length && samples.length) {
    const active = (o: SourceOverlay, t: number) => !o.windows || o.windows.some(([a, b]) => t >= a && t <= b);
    const { kept, dropped, trimmed } = dropFaceOverlaps(
      overlays,
      samples.map((sm) => ({ t: sm.t, faces: sm.boxes })),
      { active },
    );
    if (trimmed.length)
      log.info(
        { trimmed: trimmed.map((x) => ({ windows: x.to.windows, y1: [x.from.y1, x.to.y1], y2: [x.from.y2, x.to.y2] })) },
        "text regions trimmed clear of faces",
      );
    if (dropped.length) log.info({ dropped }, "text regions over faces dropped");
    if (trimmed.length || dropped.length) {
      overlays = kept;
      avoid = overlays.filter((o) => (o.share ?? 1) >= 0.5).map((o) => ({ y1: o.y1, y2: o.y2 }));
    }
  }
  // a single-segment clip in "none" keeps its aspect; anything mixed is 9:16 so pieces can be concatenated
  // clip audio once (16 kHz mono): speaker detection, pause trimming, caption alignment
  let clipAudio: Float32Array | null = null;
  if (svc.vad || svc.aligner) {
    clipAudio = await clipPcm(svc.config.FFMPEG_PATH, sourcePath, at, duration, ctx.signal).catch((err) => {
      if (ctx.signal.aborted) throw err;
      log.warn({ err }, "could not extract clip audio; no speaker detection, pause trimming or caption alignment");
      return null;
    });
  }
  const speechProbs = svc.vad && clipAudio ? await svc.vad.probabilities(clipAudio) : null;
  const layoutDiag = newLayoutDiag();
  let segments = resolveSegments(timeline, samples, { ...svc.config, srcAspect: srcW / srcH }, sceneCuts, !!svc.faces, layoutDiag);
  // what the content-region logic saw: one summary at debug; the per-frame vote at trace (module render)
  log.debug(
    {
      samples: samples.length,
      firstSample: sampleDigest(samples[0]),
      lastSample: sampleDigest(samples.at(-1)),
      frames: layoutDiag.frames,
      voting: layoutDiag.voting,
      textFrames: frames.length,
      samplesWithText: samples.filter((sm) => sm.text).length,
      candidates: layoutDiag.candidates,
      decisions: layoutDiag.decisions,
    },
    "content runs",
  );
  for (const sm of samples) log.trace(voteTrace(sm), "content vote");
  // two people on screen: follow the one talker, or whoever is talking when the turns are clear, otherwise
  // keep the split (`speakerPlan`). No setting: a section forced to Split in the editor (manual) is always left alone (`asksWhoTalks`).
  // A forced face crop ("Follow speaker") is read shot by shot over everyone in the shot, and `followTalker`
  // decides each shot from its own reading and its neighbours' (`readsTalker`).
  if (svc.faces && speechProbs && segments.some((sg) => asksWhoTalks(sg) || readsTalker(sg))) {
    const expanded: typeof segments = [];
    const reads = new Map<(typeof segments)[number], SpeakerTimeline>();
    for (const sg of segments) {
      if (readsTalker(sg)) {
        try {
          const faces = svc.faces;
          const tl = await svc.resources.withCpu({ kind: "sample", cpu: SAMPLE_CPU, ids: { projectId: clip.projectId } }, (threads) =>
            activeSpeakers(
              { faces, ffmpegPath: svc.config.FFMPEG_PATH, threads, signal: ctx.signal, asd: svc.asd },
              sourcePath,
              at + sg.start,
              sg.end - sg.start,
              shotSeatPaths(sg),
              speechAt(speechProbs, sg.start),
              clipAudio!.subarray(Math.round(sg.start * VAD_SR), Math.round(sg.end * VAD_SR)),
              { srcAspect: srcW / srcH, switchSec: FACE_SWITCH_SEC },
            ),
          );
          reads.set(sg, tl);
          if (tl.fallback) log.warn({ segment: [sg.start, sg.end], err: tl.fallback }, "active speaker model failed; used the synchrony heuristic");
          log.info(
            {
              segment: [sg.start, sg.end],
              seats: sg.decision.seats?.map((s) => Number(trackCenter(s.track).x.toFixed(2))),
              method: tl.method,
              confidence: tl.confidence,
              talk: tl.talk,
              speech: tl.speech,
              check: tl.check,
              runs: tl.runs,
            },
            "active speaker detection (follow speaker shot)",
          );
        } catch (err) {
          if (ctx.signal.aborted) throw err;
          log.warn({ err }, "active speaker detection failed; keeping the lead seat");
        }
        expanded.push(sg);
        continue;
      }
      if (!asksWhoTalks(sg)) {
        expanded.push(sg);
        continue;
      }
      try {
        const a = trackCenter(sg.decision.track).x;
        const b = trackCenter(sg.decision.track2).x;
        const faces = svc.faces;
        const tl = await svc.resources.withCpu({ kind: "sample", cpu: SAMPLE_CPU, ids: { projectId: clip.projectId } }, (threads) =>
          activeSpeakers(
            { faces, ffmpegPath: svc.config.FFMPEG_PATH, threads, signal: ctx.signal, asd: svc.asd },
            sourcePath,
            at + sg.start,
            sg.end - sg.start,
            [a, b],
            speechAt(speechProbs, sg.start),
            clipAudio!.subarray(Math.round(sg.start * VAD_SR), Math.round(sg.end * VAD_SR)),
            { srcAspect: srcW / srcH },
          ),
        );
        const plan = speakerPlan(tl);
        if (tl.fallback) log.warn({ segment: [sg.start, sg.end], err: tl.fallback }, "active speaker model failed; used the synchrony heuristic");
        log.info(
          { segment: [sg.start, sg.end], method: tl.method, confidence: tl.confidence, talk: tl.talk, check: tl.check, runs: tl.runs, plan: plan.kind },
          "active speaker detection",
        );
        expanded.push(...followSpeakers(sg, plan));
      } catch (err) {
        if (ctx.signal.aborted) throw err;
        log.warn({ err }, "active speaker detection failed; keeping split");
        expanded.push(sg);
      }
    }
    segments = reads.size ? followTalker(expanded, reads) : expanded;
  }
  // a split still standing whose one pane already shows both faces is one crop
  segments = dropRepeatedPanes(segments, samples, { ...svc.config, srcAspect: srcW / srcH }, sceneCuts);
  // a forced face crop shows one person: its seats were only for active speaker detection
  segments = segments.map((sg) => (sg.decision.seats ? { ...sg, decision: { ...sg.decision, seats: undefined } } : sg));
  // a small-face stack beside a face crop of the same person (a split that became one talker's face crop above) keeps that crop
  segments = holdFaceThroughStacks(segments, sceneCuts);
  // slides and documents in auto sections are shown whole: cropping a 16:9 slide to 9:16 cuts the text
  const textRuns = textHeavyRuns(frames, 2, duration, sceneCuts);
  if (textRuns.length) {
    segments = fitTextHeavy(segments, textRuns);
    log.info({ textRuns }, "text-heavy spans shown whole");
  }
  if (segments.length > 1)
    segments = segments.map((sg) => (sg.decision.layout === "none" ? { ...sg, decision: { ...sg.decision, layout: "fit" as const } } : sg));
  // a shape too wide for two stacked panes (16:9) shows a split or stack as the whole frame
  segments = segments.map((sg) => {
    const layout = layoutForShape(sg.decision.layout, style.shape);
    return layout === sg.decision.layout ? sg : { ...sg, decision: { ...sg.decision, layout, reason: `${sg.decision.reason}; whole frame at ${style.shape}` } };
  });
  const first = segments[0]!;
  const summary = segments
    .map(
      (sg) =>
        `${sg.decision.inset ? "inset" : sg.decision.focus ? "subject" : sg.decision.layout}${sg.manual ? "*" : ""} ${sg.start.toFixed(0)}–${sg.end.toFixed(0)}s`,
    )
    .join(", ");
  log.info(
    { layout: summary, reason: first.decision.reason, facesPerFrame: first.decision.faceCount, sceneCuts: { n: sceneCuts.length, from: cutsFrom } },
    "layout resolved",
  );
  log.debug(
    {
      sections: segments.map((sg) => ({
        start: Number(sg.start.toFixed(2)),
        end: Number(sg.end.toFixed(2)),
        layout: sg.decision.layout,
        manual: sg.manual,
        reason: sg.decision.reason,
        faces: sg.decision.faceCount,
        ...(sg.decision.contentSignals ? { contentRegion: sg.decision.contentSignals } : {}),
        ...(sg.decision.tile ? { tile: sg.decision.tile } : {}),
        ...(sg.decision.inset ? { inset: sg.decision.inset } : {}),
        ...(sg.decision.focus ? { focus: sg.decision.focus } : {}),
      })),
      faceSamples: samples.length,
      sceneCuts: sceneCuts.length,
    },
    "layout per section",
  );
  const detected: DetectedSegment[] = segments.map((sg) => {
    const c1 = trackCenter(sg.decision.track);
    const c2 = sg.decision.track2 ? trackCenter(sg.decision.track2) : undefined;
    return {
      start: Number((sg.start + clip.startSec).toFixed(2)),
      end: Number((sg.end + clip.startSec).toFixed(2)),
      layout: sg.decision.layout,
      manual: sg.manual,
      reason: sg.decision.reason,
      cx: Number(c1.x.toFixed(3)),
      cy: Number(c1.y.toFixed(3)),
      ...(c2 ? { cx2: Number(c2.x.toFixed(3)), cy2: Number(c2.y.toFixed(3)) } : {}),
      size: Number((sg.decision.speakerSizes?.[0] ?? sg.decision.faceSize).toFixed(3)),
      ...(sg.decision.speakerSizes ? { size2: sg.decision.speakerSizes[1] } : {}),
      ...(sg.decision.track.length > 1 ? { track: sparseTrack(sg.decision.track, sg.start, sg.end, clip.startSec) } : {}),
      ...(sg.decision.track2 && sg.decision.track2.length > 1 ? { track2: sparseTrack(sg.decision.track2, sg.start, sg.end, clip.startSec) } : {}),
      ...(sg.adjust?.offsetX ? { offsetX: sg.adjust.offsetX } : {}),
      ...(sg.adjust?.offsetY ? { offsetY: sg.adjust.offsetY } : {}),
      ...(sg.adjust?.offsetX2 ? { offsetX2: sg.adjust.offsetX2 } : {}),
      ...(sg.adjust?.offsetY2 ? { offsetY2: sg.adjust.offsetY2 } : {}),
      ...(sg.subject ? { subject: sg.subject } : {}),
      ...(sg.subject2 ? { subject2: sg.subject2 } : {}),
      ...(sg.adjust?.subjectX !== undefined ? { subjectX: sg.adjust.subjectX } : {}),
      ...(sg.adjust?.subjectX2 !== undefined ? { subjectX2: sg.adjust.subjectX2 } : {}),
      ...(sg.decision.layout === "stack" && sg.decision.content ? { content: sg.decision.content } : {}),
      ...(sg.decision.layout === "stack" && sg.decision.tile ? { tile: sg.decision.tile } : {}),
      ...(sg.decision.layout === "fit" && sg.decision.inset ? { inset: sg.decision.inset } : {}),
      ...(sg.decision.layout === "center" && sg.decision.focus ? { focus: sg.decision.focus } : {}),
    };
  });
  await db
    .update(schema.clips)
    .set({
      layout: segments.length > 1 ? "mixed" : first.decision.layout,
      layoutSegments: detected,
      layoutInfo: { reason: segments.length > 1 ? summary : first.decision.reason, faceRatio: first.decision.faceRatio, faceSize: first.decision.faceSize },
    })
    .where(eq(schema.clips.id, clipId));
  const { chain, width, height } = layoutFilter(
    first.decision.layout,
    srcW,
    srcH,
    localTrack(first.decision.track, 0, duration),
    localTrack(first.decision.track2 ?? [], 0, duration),
    geoOf(first.decision, first.adjust),
  );

  const transcript = await db.query.transcripts.findFirst({ where: eq(schema.transcripts.projectId, projectId) });
  // optional jump cuts for accepted disfluencies; everything downstream works in post-cut time
  // accepted disfluencies are always cut (jump cuts verified per seam; unverifiable cuts are skipped)
  const cutResult = await planClipCuts(
    svc,
    { startSec: clip.startSec, endSec: clip.endSec },
    transcript ?? null,
    sourcePath,
    ctx.signal,
    log,
    (i, n, attempt) => void ctx.progress(0.05, `Verifying disfluency cut ${i + 1}/${n}${attempt > 1 ? ` (try ${attempt})` : ""}`, { clipId }).catch(() => {}),
    src.offsetSec,
  );
  for (const sk of cutResult.skipped) log.warn({ span: [sk.range.start, sk.range.end], reason: sk.reason }, "disfluency cut skipped");
  for (const c of cutResult.cuts) log.debug({ cut: [c.start, c.end], verified: c.verified, manual: c.manual ?? false }, "disfluency cut");
  for (const c of cutResult.cuts.filter((x) => !x.verified && x.manual)) {
    await svc.events
      .emit("clip.cut_unverified", { projectId: projectId, clipId, at: Number((c.start + clip.startSec).toFixed(2)), reason: (c.reason ?? "").slice(0, 1500) })
      .catch(() => {});
  }
  // long pauses: shortened with jump cuts (VAD on the clip audio), merged with the disfluency cuts
  let pauseInfo: ClipDiagnostics["pauses"];
  let cuts: CutRange[] = cutResult.cuts;
  const maxPause = settings.pauses === "off" ? 0 : settings.pauses === "tight" ? 0.35 : 0.6;
  if (speechProbs && clipAudio && maxPause > 0) {
    try {
      const segs = speechSegments(speechProbs);
      const trim = planPauseTrim(segs, clipAudio, duration, { maxPause });
      cuts = mergeRanges([...cuts, ...trim.cuts]);
      pauseInfo = {
        cuts: trim.cuts.length,
        ...(trim.cuts.length
          ? { ranges: trim.cuts.map((c) => ({ start: Number((c.start + clip.startSec).toFixed(3)), end: Number((c.end + clip.startSec).toFixed(3)) })) }
          : {}),
        removedSec: Number(trim.cuts.reduce((n, c) => n + c.end - c.start, 0).toFixed(2)),
        maxPause,
        ...(trim.keptSound ? { keptSound: trim.keptSound } : {}),
        ...(trim.skipped ? { skipped: trim.skipped, wouldRemoveSec: trim.wouldRemoveSec } : {}),
      };
      if (trim.skipped) log.info(pauseInfo, "pauses kept: mostly sound without speech");
      else if (trim.cuts.length) log.info(pauseInfo, "trimming pauses");
      else if (trim.keptSound) log.debug(pauseInfo, "gaps without speech kept: not quiet");
    } catch (err) {
      if (ctx.signal.aborted) throw err;
      log.warn({ err }, "pause detection failed; keeping pauses");
    }
  }
  const plan = cutPlan(duration, cuts);
  let outDuration = cuts.length ? plan.newDuration : duration;
  let clipWordsRel = (transcript?.words ?? [])
    .filter((w) => w.end > clip.startSec && w.start < clip.endSec)
    .map((w) => ({ text: w.text, start: Math.max(0, w.start - clip.startSec), end: Math.min(duration, w.end - clip.startSec) }));
  let captionTiming: ClipDiagnostics["captionTiming"];
  if (svc.aligner && clipAudio && clipWordsRel.length) {
    // karaoke highlights follow the audio: force-align the as-heard words (fillers included, they're
    // in the audio) and give each caption word the timing of the heard word it came from
    try {
      const t0 = Date.now();
      const heard = (transcript?.rawWords ?? transcript?.words ?? [])
        .filter((w) => w.end > clip.startSec && w.start < clip.endSec)
        .map((w) => ({ text: w.text, start: Math.max(0, w.start - clip.startSec), end: Math.min(duration, w.end - clip.startSec) }));
      const res = await alignWordTimes(svc.aligner, clipAudio, heard, { language: transcript?.language });
      const norm = normalizeToken;
      // match caption words to heard words one-to-one and in order: a repeated word ("or … or")
      // must not reuse an earlier occurrence's timing, or lines go back in time and overlap
      let cursor = 0;
      const match = clipWordsRel.map((w) => {
        for (let k = cursor; k < heard.length && heard[k]!.start - w.start < 0.6; k++) {
          if (Math.abs(heard[k]!.start - w.start) < 0.6 && norm(heard[k]!.text) === norm(w.text)) {
            cursor = k + 1;
            return k;
          }
        }
        return -1;
      });
      const used = match.filter((k) => k >= 0).length;
      // unmatched words (corrected names, …) move with their nearest matched neighbour instead of
      // keeping transcript timing between aligned neighbours
      const shiftAt = (i: number) => (match[i]! >= 0 ? res.words[match[i]!]!.start - heard[match[i]!]!.start : undefined);
      const nearestShift = (i: number) => {
        for (let d = 1; d < match.length; d++) {
          const s = shiftAt(i - d) ?? shiftAt(i + d);
          if (s !== undefined) return s;
        }
        return 0;
      };
      clipWordsRel = clipWordsRel.map((w, i) => {
        const k = match[i]!;
        if (k >= 0) return { ...w, start: res.words[k]!.start, end: res.words[k]!.end };
        const s = nearestShift(i);
        return { ...w, start: Math.max(0, w.start + s), end: Math.max(0, w.end + s) };
      });
      captionTiming = { aligned: used, total: clipWordsRel.length, medianShiftMs: res.medianShiftMs, ms: Date.now() - t0 };
      log.info(captionTiming, "caption words aligned to audio");
    } catch (err) {
      if (ctx.signal.aborted) throw err;
      log.warn({ err }, "caption alignment failed; using transcript timings");
    }
  }
  const spokenWords = clipWordsRel.filter((w) => !cuts.some((c) => w.start >= c.start - 0.001 && w.end <= c.end + 0.001));
  if (cuts.length) log.info({ cuts: cuts.length, inSec: Number(duration.toFixed(2)), outSec: Number(outDuration.toFixed(2)) }, "applying jump cuts");
  // decided at render time from the owner's plan and the admin's choice, never frozen into the project: a
  // re-render after an upgrade drops it
  const owner = await db.query.user.findFirst({ where: eq(schema.user.id, project.userId), columns: { id: true, role: true } });
  const watermark = owner ? await watermarkFor(db, svc.settings.get(), owner, svc.entitlements) : { on: false, text: "", source: "instance" as const };
  // the clip's layers whatever generation of row it is: text goes into the caption file, assets are composited, audio is mixed
  const layers = clipLayers(clip);
  const visualLayerCount = layers.filter((l) => l.kind !== "audio").length;
  const audioLayerCount = layers.length - visualLayerCount;
  const assPath = path.join(clipsDir, `${clip.id}.ass`);
  // fonts (fonts.ts): the clip's, then the project's, then the instance's; the watermark always the instance's. A
  // family no longer available falls down that chain instead of leaving fontconfig to substitute something else
  const fontState = await loadFontState(svc.database.db);
  const fontsAvailable = fontState.available;
  const instanceFont = pickFont(fontsAvailable, svc.settings.get().CAPTION_FONT);
  const captionFont = pickFont(fontsAvailable, style.font, instanceFont);
  if (style.font && captionFont.toLowerCase() !== style.font.toLowerCase())
    log.warn({ font: style.font, using: captionFont }, "caption font not available; using the fallback");
  // only the uploaded files this clip draws with are pulled to this host
  const uploadedFontsDir = await ensureFontsDir(svc, fontState, [
    captionFont,
    ...(watermark.on ? [instanceFont] : []),
    ...layers.map((l) => (l.kind === "text" ? pickFont(fontsAvailable, l.font, captionFont) : null)),
  ]);
  // pieces = kept ranges (after cuts) split at layout boundaries; each piece gets its own framing and its own zooms
  const keep = cuts.length ? plan.keep : [{ start: 0, end: duration }];
  const built: Array<{ start: number; end: number; seg: (typeof segments)[number]; holdSec?: number }> = [];
  for (const k of keep) {
    for (const seg of segments) {
      const a = Math.max(k.start, seg.start);
      const b = Math.min(k.end, seg.end);
      if (b - a >= 0.1) built.push({ start: a, end: b, seg });
    }
  }
  // freeze layers (docs/specs/freeze.md): the body holds the frame it had when a freeze window opens, the layer
  // plays over the held frame, and the body continues where it stopped — the window's content is delayed, never
  // dropped. One reaching into the cold open is skipped: the teaser replays the body's pieces on its own clock,
  // and a hold inside it would show the same seconds twice. A freeze layer whose file can't be used is skipped
  // like any overlay and holds nothing: its assets load first, on the post-cut clock, and shift by the holds below.
  const assetLayers = layers.filter((l): l is AssetLayer => l.kind === "asset");
  const freezeAssets = assetLayers.filter((l) => !!l.freeze);
  const freezeLoaded = await loadOverlays(ctx, project.userId, freezeAssets, clip.startSec, duration, plan.mapTime, clip.id, log);
  const freezeLoadedIds = new Set(freezeLoaded.items.map((o) => o.id));
  // the windows the editor preview holds too (freezeWindows, shared), on the clip's own clock
  const loadedFreezes = freezeAssets.filter((l) => freezeLoadedIds.has(l.id));
  const body = { startSec: clip.startSec, endSec: clip.startSec + duration };
  const relative = (ws: Array<{ start: number; end: number }>) => ws.map((w) => ({ start: w.start - clip.startSec, end: w.end - clip.startSec }));
  const allFreezes = freezeWindows(loadedFreezes, body);
  const usableFreezes = relative(freezeWindows(loadedFreezes, body, clip.teaser));
  const teaserRange = clip.teaser ? { start: clip.teaser.startSec - clip.startSec, end: clip.teaser.endSec - clip.startSec } : null;
  if (usableFreezes.length < allFreezes.length)
    log.warn({ skipped: allFreezes.length - usableFreezes.length }, "freeze window reaches into the cold open; frozen there as an ordinary overlay");
  const frozen = freezePieces(built, usableFreezes, teaserRange);
  const pieces = frozen.pieces;
  const holdSecTotal = frozen.holds.reduce((n, h) => n + h.sec, 0);
  outDuration += holdSecTotal;
  // the logo above the text: composited like an overlay for the whole body; a missing file leaves the text alone
  const logo: LoadedOverlay[] = watermark.on ? await watermarkLogo(svc.config.WATERMARK_LOGO_PATH, outDuration, log, frame) : [];
  // what is actually burned in: an empty WATERMARK_TEXT with no readable logo leaves nothing, and the clip must not
  // then be marked (and offered an upgrade) as watermarked
  const watermarkShown = watermark.on && (watermark.text.trim() !== "" || logo.length > 0);
  if (watermark.on) log.debug({ source: watermark.source, logo: logo.length > 0, shown: watermarkShown }, "watermark on");
  if (frozen.holds.length)
    log.info({ holds: frozen.holds.map((h) => ({ at: Number(h.at.toFixed(2)), sec: Number(h.sec.toFixed(2)) })) }, "freezing the body under banner layers");
  /** the body's output clock: post-cut time, plus every hold started at or before `t` */
  const bodyTime = (t: number): number => plan.mapTime(t) + frozen.holds.reduce((n, h) => (t >= h.at - 1e-9 ? n + h.sec : n), 0);
  const words = spokenWords.map((w) => ({ text: w.text, start: bodyTime(w.start), end: Math.max(bodyTime(w.start) + 0.05, bodyTime(w.end)) }));
  // punch-in zooms on the key words, inside one piece each and never over a shot change (punch-in.ts)
  const punchIns = style.punchIn
    ? planPunchIns(spokenWords, clip.emphasis ?? [], {
        start: 0,
        end: duration,
        breaks: [...sceneCuts, ...pieces.flatMap((pc) => [pc.start, pc.end])],
        anchorAt: (t) => {
          const pc = pieces.find((x) => t >= x.start && t < x.end);
          if (!pc) return null;
          const d = pc.seg.decision;
          return punchInAnchor({ layout: d.layout, crop: pc.seg.adjust?.crop, inset: d.inset, cy: trackCenter(d.track).y }, srcW, srcH, frame.w / frame.h);
        },
      })
    : [];
  if (style.punchIn)
    log.debug(
      { scale: style.punchInScale, emphasis: clip.emphasis ?? [], zooms: punchIns.map((z) => ({ word: z.word, at: [z.start, z.end], ay: z.ay })) },
      "punch-ins planned",
    );
  /** the zooms of one piece, on its own clock (it is trimmed to start at 0) */
  const punchInOf = (start: number, end: number): Pick<FrameGeometry, "punchIn"> => {
    const zooms = punchIns.filter((z) => z.start >= start - 0.001 && z.end <= end + 0.001).map((z) => ({ ...z, start: z.start - start, end: z.end - start }));
    return zooms.length ? { punchIn: { zooms, scale: style.punchInScale } } : {};
  };
  const assFilter = `ass='${escapeFilterPath(assPath)}'${uploadedFontsDir ? `:fontsdir='${escapeFilterPath(uploadedFontsDir)}'` : ""}`;
  // the cold open (docs/specs/cold-open.md): the body's own pieces over the teaser span, played first. It reads the
  // same decoded source and is framed like the body there (no punch-ins), so it needs no second decode and no time map
  const teaserSpan = clip.teaser ? { start: clip.teaser.startSec - clip.startSec, end: clip.teaser.endSec - clip.startSec } : null;
  let tzPieces = teaserSpan
    ? pieces
        .filter((pc) => !pc.holdSec)
        .flatMap((pc) => {
          const a = Math.max(pc.start, teaserSpan.start);
          const b = Math.min(pc.end, teaserSpan.end);
          return b - a >= 0.1 ? [{ start: a, end: b, seg: pc.seg }] : [];
        })
    : [];
  let teaserSec = tzPieces.reduce((n, pc) => n + pc.end - pc.start, 0);
  if (clip.teaser && teaserSec < 0.5) {
    log.warn({ teaser: clip.teaser, kept: Number(teaserSec.toFixed(2)) }, "cold open left out: almost none of it is kept after the cuts");
    tzPieces = [];
    teaserSec = 0;
  }
  /** a body second (clip clock, before cuts) on the cold open's own clock */
  const teaserTime = (t: number) => {
    let acc = 0;
    for (const pc of tzPieces) {
      if (t < pc.start) return acc;
      if (t <= pc.end) return acc + t - pc.start;
      acc += pc.end - pc.start;
    }
    return acc;
  };
  const teaserWords = spokenWords
    .filter((w) => tzPieces.some((pc) => w.start >= pc.start - 0.05 && w.end <= pc.end + 0.05))
    .map((w) => ({ text: w.text, start: teaserTime(w.start), end: Math.max(teaserTime(w.start) + 0.05, teaserTime(w.end)) }));
  const teaserAssPath = path.join(clipsDir, `${clip.id}.teaser.ass`);
  const teaserAssFilter = `ass='${escapeFilterPath(teaserAssPath)}'${uploadedFontsDir ? `:fontsdir='${escapeFilterPath(uploadedFontsDir)}'` : ""}`;
  if (tzPieces.length) log.debug({ teaser: clip.teaser, pieces: tzPieces.length, sec: Number(teaserSec.toFixed(2)), words: teaserWords.length }, "cold open");
  // split / stack stretches on the body's post-cut clock: captions there sit on the line between the panes
  const seams = mergeSeamRuns(
    segments.map((sg) => ({
      start: bodyTime(sg.start),
      end: bodyTime(sg.end),
      y: layoutSeamY(sg.decision.layout, sg.decision.content, srcW, srcH, frame),
    })),
  );
  // the hook keeps off the faces on screen with it, on the clock of whichever part it opens (the cold open, else the body)
  const facesOf = (sg: (typeof segments)[number]) => {
    const { layout, track, track2 } = sg.decision;
    const cy2 = track2?.length ? trackCenter(track2).y : undefined;
    const panes = { ...geoOf(sg.decision, sg.adjust), layout, cy: trackCenter(track).y, cy2, offsetY: sg.adjust?.offsetY, offsetY2: sg.adjust?.offsetY2 };
    return drawnFaces(panes, srcW, srcH, frame, avoid);
  };
  const hookY = tzPieces.length
    ? hookYAt(
        style,
        clip.hook,
        tzPieces.map((pc) => ({ start: teaserTime(pc.start), end: teaserTime(pc.end), faces: facesOf(pc.seg) })),
        [],
        frame,
      )
    : hookYAt(
        style,
        clip.hook,
        segments.map((sg) => ({ start: bodyTime(sg.start), end: bodyTime(sg.end), faces: facesOf(sg) })),
        seams,
        frame,
      );
  if (hookY !== style.hookY) log.debug({ hookY }, "hook moved off a face");
  const textLayers = layers.filter((l): l is TextLayer => l.kind === "text");
  const missingFontChars = await fontGapEvent(svc, {
    projectId,
    clipId,
    previous: clip.diagnostics?.missingGlyphs,
    language: transcript?.language,
    fontState,
    families: [captionFont, ...textLayers.map((l) => pickFont(fontsAvailable, l.font, captionFont)), ...(watermark.on ? [instanceFont] : [])],
    // what is drawn, as it is drawn: the hook and upper-cased captions in their language's capitals
    text: [
      ...words.map((w) => (style.uppercase ? upperCase(w.text, transcript?.language) : w.text)),
      style.showHook && clip.hook ? upperCase(clip.hook, transcript?.language) : "",
      ...textLayers.map((l) => l.text),
      watermark.on ? watermark.text : "",
    ].join(" "),
    log,
  });
  await fs.writeFile(
    assPath,
    buildAss(words, {
      language: transcript?.language,
      width,
      height,
      font: captionFont,
      watermarkFont: instanceFont,
      style,
      seams,
      hookY,
      // with a cold open the hook is on it, at the start of the video
      hook: tzPieces.length ? "" : clip.hook,
      emphasis: clip.emphasis ?? [],
      // a text layer's own font goes through the same fallback, to the clip's caption font
      texts: textOverlayEvents(textLayers, clip.startSec, duration, bodyTime).map((t) =>
        t.font ? { ...t, font: pickFont(fontsAvailable, t.font, captionFont) } : t,
      ),
      ...(watermark.on ? { watermark: watermark.text, watermarkUnderLogo: logo.length > 0 } : {}),
    }),
    "utf8",
  );
  if (tzPieces.length)
    await fs.writeFile(
      teaserAssPath,
      buildAss(teaserWords, {
        language: transcript?.language,
        width,
        height,
        font: captionFont,
        watermarkFont: instanceFont,
        style,
        seams: [],
        hookY,
        hook: clip.hook,
        emphasis: clip.emphasis ?? [],
        texts: [],
        ...(watermark.on ? { watermark: watermark.text, watermarkUnderLogo: logo.length > 0 } : {}),
      }),
      "utf8",
    );

  const tmpOut = `${outPath}.tmp.mp4`;
  // intro/outro from the project's settings; an unusable one is skipped, never fatal
  // the clip's own choice per slot, else the project's
  const chosen = resolveClipBumpers(settings, clip);
  const bumpers = await loadBumpers(
    ctx,
    project.userId,
    { intro: chosen.introId, outro: chosen.outroId },
    { intro: chosen.introSec, outro: chosen.outroSec },
    clip.id,
    log,
    frame,
  );
  // overlays (logos, stickers, b-roll) from the library, in post-cut body time; an unusable one is skipped.
  // A freeze layer's window maps without its own hold: the banner starts when the body freezes (the hold is
  // its window's post-cut length) and runs exactly that long. It shifts by the holds that end at or before
  // its start: that skips its own hold (also when its window opens inside a cut, where the hold starts at the
  // next kept piece), and for one that held nothing (cold open, too short) it equals `bodyTime`.
  const plainAssets = assetLayers.filter((l) => !l.freeze);
  const overlayItems = await loadOverlays(ctx, project.userId, plainAssets, clip.startSec, duration, bodyTime, clip.id, log);
  const freezeStartOf = new Map(freezeAssets.map((l) => [l.id, Math.max(0, l.start - clip.startSec)]));
  for (const item of freezeLoaded.items) {
    const a = freezeStartOf.get(item.id) ?? 0;
    const shift = frozen.holds.reduce((n, h) => (h.end <= a + 1e-9 ? n + h.sec : n), 0);
    item.start = Number((item.start + shift).toFixed(3));
    item.end = Number((item.end + shift).toFixed(3));
    item.freeze = true;
  }
  overlayItems.items.push(...freezeLoaded.items);
  overlayItems.skipped.push(...freezeLoaded.skipped);
  // background music from the library, mixed under the speech (ducked); an unusable track is skipped like an overlay
  const music = await loadMusic(
    ctx,
    project.userId,
    layers.filter((l): l is AudioLayer => l.kind === "audio"),
    clip.startSec,
    duration,
    bodyTime,
    clip.id,
    log,
  );
  const probe = await svc.media.ffprobe(sourcePath);
  const srcHasAudio = probe.hasAudio;
  const silence = { rate: probe.sampleRate ?? 48000, channels: probe.channels ?? 2 };
  // speech level: one linear gain to CLIP_LUFS for the body, measured on the range being rendered (a source
  // without sound has nothing to measure)
  const loudness: Loudness | null = srcHasAudio
    ? await measureLoudness(svc.media, sourcePath, at, duration, ctx.signal).catch((err) => {
        if (ctx.signal.aborted) throw err;
        log.warn({ err }, "could not measure clip loudness; audio kept at its source level");
        return null;
      })
    : null;
  const gainDb = speechGainDb(loudness);
  log.debug({ loudness, gainDb, srcHasAudio }, "speech level");
  // with cuts: trim the kept segments and concat them first, then layout + captions run on the result
  const buildGraph = (withBumpers: boolean, withOverlays: boolean, transitions: TransitionPlan): { graph: string; audioMap: string[] } => {
    // the tail joins the intro / outro and burns in the fades; it runs when there is either
    const withTail = withBumpers || hasTransitions(transitions);
    const vOut = withTail ? "[bodyraw]" : "[v]";
    let graph: string;
    let audioMap: string[];
    const hasCutBranch = segments.length > 1 || cuts.length > 0 || tzPieces.length > 0 || frozen.holds.length > 0;
    // overlays sit between the framed body and the captions, so captions stay readable over a logo or b-roll;
    // the watermark logo is the last of them (ffmpeg inputs 1..n, in this order), then the music input
    const composited = [...(withOverlays ? overlayItems.items : []), ...logo];
    const withMusic = withOverlays && music.length > 0;
    // a layer that asked for sound mixes its file's own audio over its window (a freeze banner plays over the silent hold)
    const soundBanners = withOverlays ? composited.filter((o) => o.sound && o.hasAudio) : [];
    const withSound = soundBanners.length > 0;
    const captioned = (inLabel: string) => {
      if (!composited.length) return `${inLabel}${assFilter}${vOut}`;
      const o = overlayChain(composited, 1, frame.w, frame.h, inLabel);
      return `${o.chain}${o.out}${assFilter}${vOut}`;
    };
    const ovl = composited.length > 0;
    const nOverlayInputs = composited.length;
    if (hasCutBranch) {
      const src = sourceVideo(overlays, srcW, srcH, pieces.length + tzPieces.length);
      const body = jumpCutGraph(
        pieces,
        duration,
        src.labels.slice(0, pieces.length),
        (i) => {
          const pc = pieces[i];
          if (!pc) throw new Error(`no piece ${i}`);
          const d = pc.seg.decision;
          return suffixLabels(
            layoutFilter(
              d.layout === "none" ? "fit" : d.layout,
              srcW,
              srcH,
              localTrack(d.track, pc.start, pc.end),
              d.track2 ? localTrack(d.track2, pc.start, pc.end) : [],
              { ...geoOf(d, pc.seg.adjust), ...punchInOf(pc.start, pc.end) },
            ).chain,
            `s${i}`,
            `[t${i}]`,
          );
        },
        "",
        silence,
      );
      graph = `${src.prefix}${body};${captioned("[cv]")}`;
      audioMap = ["-map", "[ca]"];
      if (tzPieces.length) {
        const tz = jumpCutGraph(
          tzPieces,
          duration,
          src.labels.slice(pieces.length),
          (i) => {
            const pc = tzPieces[i] as (typeof tzPieces)[number];
            const d = pc.seg.decision;
            return suffixLabels(
              layoutFilter(
                d.layout === "none" ? "fit" : d.layout,
                srcW,
                srcH,
                localTrack(d.track, pc.start, pc.end),
                d.track2 ? localTrack(d.track2, pc.start, pc.end) : [],
                geoOf(d, pc.seg.adjust),
              ).chain,
              `zs${i}`,
              `[zt${i}]`,
            );
          },
          "z",
          silence,
        );
        // the watermark logo goes on the cold open too (the last composited input), then its own captions and hook
        const logoInput = 1 + nOverlayInputs - logo.length;
        const tzLogo = logo.length ? overlayChain(logo, logoInput, frame.w, frame.h, "[zcv]", "z") : null;
        graph += `;${tz};${tzLogo ? `${tzLogo.chain}${tzLogo.out}` : "[zcv]"}${teaserAssFilter}[tzv]`;
        graph += `;[zca]${loudness ? `volume=${gainDb}dB,` : ""}afade=t=in:d=0.02,afade=t=out:st=${Math.max(0, teaserSec - 0.02).toFixed(3)}:d=0.02[tza]`;
      }
    } else {
      const src = sourceVideo(overlays, srcW, srcH, 1);
      const zoom = punchInOf(0, duration);
      const body = zoom.punchIn
        ? layoutFilter(first.decision.layout, srcW, srcH, localTrack(first.decision.track, 0, duration), localTrack(first.decision.track2 ?? [], 0, duration), {
            ...geoOf(first.decision, first.adjust),
            ...zoom,
          }).chain
        : chain;
      // at the clip's rate first, as in the cut branch: the graph never times frames by the rate the source states
      const framed = body.replace("[0:v]", `${src.labels[0]!}fps=${CLIP_FPS},`);
      graph = ovl ? `${src.prefix}${framed}[body];${captioned("[body]")}` : `${src.prefix}${framed},${assFilter}${vOut}`;
      audioMap = ["-map", "0:a:0?"];
    }
    // the body's audio as one labelled stream when something has to be mixed in or joined after it
    let bodyAudio = hasCutBranch ? "[ca]" : "0:a:0?";
    if (loudness) {
      // measured, so the source has audio: the speech gain goes on the body before music and bumpers join it
      graph += `;${hasCutBranch ? "[ca]" : "[0:a:0]"}volume=${gainDb}dB[cn]`;
      bodyAudio = "[cn]";
      audioMap = ["-map", bodyAudio];
    }
    if ((withTail || withMusic || withSound) && bodyAudio === "0:a:0?") {
      // concat / amix need audio in every slot: the no-cuts branch has optional audio, so give it a guaranteed [ca]
      graph += `;${srcHasAudio ? "[0:a:0]anull[ca]" : `anullsrc=r=48000:cl=stereo,atrim=end=${duration.toFixed(3)}[ca]`}`;
      bodyAudio = "[ca]";
    }
    if (withMusic) {
      graph += `;${musicMix(music, 1 + nOverlayInputs, bodyAudio, outDuration)}`;
      bodyAudio = "[mixed]";
      audioMap = ["-map", bodyAudio];
    }
    // after the music: the bed ducks under speech only, never under a banner's own sound (docs/specs/freeze.md)
    if (withSound) {
      const parts = soundBanners.map((o, k) => {
        const idx = composited.indexOf(o);
        const len = Math.max(0.05, o.end - o.start);
        return (
          `[${1 + idx}:a]${AFMT},atrim=start=0:end=${len.toFixed(3)},asetpts=PTS-STARTPTS,` +
          `adelay=${Math.round(o.start * 1000)}|${Math.round(o.start * 1000)},apad=whole_dur=${outDuration.toFixed(3)},atrim=end=${outDuration.toFixed(3)}[ba${k}]`
        );
      });
      parts.push(`${bodyAudio}${AFMT}[bspeech]`);
      // the banners are already shaped (AFMT inside each chain), so the mix reads ready streams, as musicMix does
      const labels = ["[bspeech]", ...soundBanners.map((_, k) => `[ba${k}]`)];
      parts.push(`${labels.join("")}amix=inputs=${labels.length}:duration=first:normalize=0[bam]`);
      graph += `;${parts.join(";")}`;
      bodyAudio = "[bam]";
      audioMap = ["-map", bodyAudio];
    }
    if (withTail) {
      // the burned-in captions are on the body's own timeline, so the intro never shifts them
      // ffmpeg inputs: 0 = source, then the overlays (+ logo), then the music tracks, then the intro and outro
      const base = 1 + nOverlayInputs + (withMusic ? music.length : 0);
      const introInput = withBumpers && bumpers.intro ? base : undefined;
      const outroInput = withBumpers && bumpers.outro ? base + (bumpers.intro ? 1 : 0) : undefined;
      graph += `;${bumperConcat({
        introInput,
        outroInput,
        bodyVideo: "[bodyraw]",
        bodyAudio,
        bodySec: outDuration,
        plan: transitions,
        ...(tzPieces.length ? { teaserVideo: "[tzv]", teaserAudio: "[tza]" } : {}),
      })}`;
      audioMap = ["-map", "[a]"];
    }
    // the finished mix (speech, music, bumpers) never reaches full scale
    const last = audioMap[1]!;
    if (last.startsWith("[")) {
      graph += `;${last}${PEAK_LIMITER}[aout]`;
      audioMap = ["-map", "[aout]"];
    }
    return { graph, audioMap };
  };
  const encodeWith = async (withBumpers: boolean, withOverlays: boolean, encoder: VideoEncoder) => {
    const introSec = withBumpers && bumpers.intro ? bumpers.intro.sec : 0;
    const outroSec = withBumpers && bumpers.outro ? bumpers.outro.sec : 0;
    const transitions = planTransitions({ style, introSec, bodySec: outDuration, outroSec, teaserSec });
    const { graph, audioMap } = buildGraph(withBumpers, withOverlays, transitions);
    // the encode's cores are a lease, so a shot-cut scan starting meanwhile sees them taken
    await svc.resources.withCpu({ kind: "render-encode", cpu: svc.resources.renderEncodeCpu(), ids: { projectId: clip.projectId } }, (threads) =>
      svc.media.ffmpeg(
        [
          ...seekVideoArgs(at, duration),
          "-i",
          sourcePath,
          ...[...(withOverlays ? overlayItems.items : []), ...logo].flatMap(overlayInputArgs),
          ...(withOverlays ? music.flatMap((m) => [...(m.loop ? ["-stream_loop", "-1"] : []), "-i", m.path]) : []),
          ...(withBumpers && bumpers.intro ? ["-i", bumpers.intro.path] : []),
          ...(withBumpers && bumpers.outro ? ["-i", bumpers.outro.path] : []),
          "-filter_complex",
          graph,
          "-map",
          "[v]",
          ...audioMap,
          ...filterThreadArgs(),
          ...svc.media.videoEncodeArgs(encoder),
          "-pix_fmt",
          "yuv420p",
          "-r",
          String(CLIP_FPS),
          "-c:a",
          "aac",
          "-b:a",
          "160k",
          "-ar",
          "48000",
          "-movflags",
          "+faststart",
          "-f",
          "mp4",
          tmpOut,
        ],
        // progress counts the bumper seconds too, or the bar would finish early
        {
          threads,
          signal: ctx.signal,
          onProgress: (sec) => void ctx.progress(sec / transitions.totalSec, `Rendering clip ${clip.index + 1}`, { clipId }).catch(() => {}),
        },
      ),
    );
    return { introSec, outroSec, transitions };
  };
  // a hardware encoder can fail where the probe passed (NVENC session limit, VRAM, a driver reset): the
  // clip is then encoded on the CPU rather than failed, and the line says so
  const encode = async (withBumpers: boolean, withOverlays: boolean) => {
    const encoder = svc.media.encoder().name;
    try {
      return await encodeWith(withBumpers, withOverlays, encoder);
    } catch (err) {
      if (encoder === "libx264" || ctx.signal.aborted) throw err;
      log.warn({ err, encoder }, "hardware encoder failed; encoding this clip with libx264");
      return await encodeWith(withBumpers, withOverlays, "libx264");
    }
  };
  let attached: { introSec: number; outroSec: number; transitions: TransitionPlan };
  let usedBumpers = !!(bumpers.intro || bumpers.outro);
  // the "extras" that the first retry drops together: overlays and music
  let usedOverlays = overlayItems.items.length > 0 || music.length > 0;
  try {
    attached = await encode(usedBumpers, usedOverlays);
  } catch (err) {
    if (ctx.signal.aborted || (!usedBumpers && !usedOverlays)) throw err;
    // the extras are the only thing that differs: drop the overlays first, then the bumpers, rather than failing the clip
    if (usedOverlays) {
      log.warn({ err }, "render with overlays failed; rendering without");
      overlayItems.skipped.push("the render with the overlays failed");
      await svc.events
        .emit("clip.overlay_skipped", {
          projectId: projectId,
          clipId,
          layerIds: [...overlayItems.items.map((o) => o.id), ...music.map((m) => m.id)],
          assetIds: [...overlayItems.items.map((o) => o.assetId), ...music.map((m) => m.assetId)],
          reason: "the overlays could not be composited, so the clip was rendered without them",
          error: String((err as Error).message).slice(0, 1500),
        })
        .catch(() => {});
      usedOverlays = false;
      try {
        attached = await encode(usedBumpers, false);
      } catch (err2) {
        if (ctx.signal.aborted || !usedBumpers) throw err2;
        log.warn({ err: err2 }, "render with intro/outro failed; rendering without");
        bumpers.skipped.push("the render with the intro and outro failed");
        await svc.events
          .emit("clip.bumper_skipped", {
            projectId: projectId,
            clipId,
            slot: "both",
            assetIds: bumperIds(bumpers),
            reason: "the video could not be joined to the clip, so it was rendered without an intro or outro",
            error: String((err2 as Error).message).slice(0, 1500),
          })
          .catch(() => {});
        usedBumpers = false;
        attached = await encode(false, false);
      }
    } else {
      log.warn({ err }, "render with intro/outro failed; rendering without");
      bumpers.skipped.push("the render with the intro and outro failed");
      await svc.events
        .emit("clip.bumper_skipped", {
          projectId: projectId,
          clipId,
          slot: "both",
          assetIds: bumperIds(bumpers),
          reason: "the video could not be joined to the clip, so it was rendered without an intro or outro",
          error: String((err as Error).message).slice(0, 1500),
        })
        .catch(() => {});
      usedBumpers = false;
      attached = await encode(false, false);
    }
  }
  await fs.rename(tmpOut, outPath);
  // the thumbnail is a still of the clip itself, so it is taken after the intro
  await takeThumbnail((args) => svc.media.ffmpeg(args, { signal: ctx.signal, threads: "light" }), {
    input: outPath,
    output: thumbPath,
    atSec: attached.transitions.bodyStartSec + outDuration / 3,
    bodyStartSec: attached.transitions.bodyStartSec,
    signal: ctx.signal,
    log,
    probe: () => svc.media.ffprobe(outPath),
  });

  const outputKey = keys.clip(projectId, clip.id, gen);
  const thumbnailKey = keys.thumb(projectId, clip.id, gen);
  const outputBytes = (await fs.stat(outPath)).size;
  await svc.storage.putFile(outputKey, outPath, "video/mp4");
  await svc.storage.putFile(thumbnailKey, thumbPath, "image/jpeg");
  if (svc.storage.driver !== "local") await fs.rm(outPath, { force: true }).catch(() => {});

  log.debug(
    {
      intro: bumpers.intro?.id ?? null,
      outro: bumpers.outro?.id ?? null,
      used: usedBumpers,
      introSec: attached.introSec,
      outroSec: attached.outroSec,
      skipped: bumpers.skipped,
      fromClip: chosen.fromClip,
    },
    "bumpers",
  );
  if (hasTransitions(attached.transitions))
    log.debug(
      {
        fadeIn: attached.transitions.fadeIn,
        fadeOut: attached.transitions.fadeOut,
        join: attached.transitions.join,
        joinSec: attached.transitions.joinSec,
        asked: { fadeIn: style.fadeIn, fadeOut: style.fadeOut, join: style.bumperTransition, joinSec: style.bumperTransitionSec },
        bodyStartSec: attached.transitions.bodyStartSec,
      },
      "transitions",
    );
  if (visualLayerCount)
    log.debug(
      {
        requested: visualLayerCount,
        used: usedOverlays ? overlayItems.items.length : 0,
        skipped: overlayItems.skipped,
        items: overlayItems.items.map((o) => ({ id: o.id, asset: o.assetId, kind: o.kind, from: o.start, to: o.end, x: o.x, y: o.y, w: o.w })),
      },
      "overlays",
    );
  if (audioLayerCount)
    log.debug(
      {
        requested: audioLayerCount,
        used: usedOverlays ? music.length : 0,
        tracks: music.map((m) => ({ id: m.id, asset: m.assetId, from: m.start, to: m.end, volume: m.volume, duck: m.duck, fade: m.fade, loop: m.loop })),
      },
      "music",
    );
  const diagnostics: ClipDiagnostics = capDiagnostics({
    renderedAt: new Date().toISOString(),
    ...(missingFontChars ? { missingGlyphs: missingFontChars } : {}),
    ...(pauseInfo ? { pauses: pauseInfo } : {}),
    ...(loudness ? { loudness: { inputLufs: loudness.inputLufs, inputPeak: loudness.inputPeak, gainDb } } : {}),
    ...(captionTiming ? { captionTiming } : {}),
    ...(visualLayerCount
      ? { overlays: { used: usedOverlays ? overlayItems.items.length : 0, ...(overlayItems.skipped.length ? { skipped: overlayItems.skipped } : {}) } }
      : {}),
    ...(hasTransitions(attached.transitions)
      ? {
          transitions: {
            fadeIn: attached.transitions.fadeIn,
            fadeOut: attached.transitions.fadeOut,
            ...(attached.transitions.join !== "cut" ? { join: attached.transitions.join, joinSec: attached.transitions.joinSec } : {}),
          },
        }
      : {}),
    ...(clip.teaser && tzPieces.length
      ? {
          teaser: {
            startSec: clip.teaser.startSec,
            endSec: clip.teaser.endSec,
            sec: Number(teaserSec.toFixed(3)),
            join: attached.transitions.teaserJoin,
            joinSec: attached.transitions.teaserJoinSec,
            source: clip.teaser.source,
            ...(clip.teaserSuggestion && clip.teaser.source === "picker" ? { reason: clip.teaserSuggestion.reason } : {}),
          },
        }
      : {}),
    layout: summary,
    ...(punchIns.length
      ? {
          punchIns: punchIns.map((z) => ({
            start: Number((z.start + clip.startSec).toFixed(3)),
            end: Number((z.end + clip.startSec).toFixed(3)),
            word: z.word,
          })),
        }
      : {}),
    cuts: {
      applied: cutResult.cuts.map((c) => ({
        start: Number((c.start + clip.startSec).toFixed(3)),
        end: Number((c.end + clip.startSec).toFixed(3)),
        verified: c.verified,
        ...(c.reason ? { reason: c.reason.slice(0, 2000) } : {}),
        ...(c.manual ? { manual: true } : {}),
      })),
      skipped: cutResult.skipped.map((sk) => ({
        start: Number((sk.range.start + clip.startSec).toFixed(3)),
        end: Number((sk.range.end + clip.startSec).toFixed(3)),
        reason: sk.reason.slice(0, 2000),
      })),
    },
    outDurationSec: Number(outDuration.toFixed(2)),
    ...(chosen.introId || chosen.outroId || chosen.fromClip.length
      ? {
          bumpers: {
            ...(usedBumpers && bumpers.intro ? { introId: bumpers.intro.id } : {}),
            ...(usedBumpers && bumpers.outro ? { outroId: bumpers.outro.id } : {}),
            introSec: Number(attached.introSec.toFixed(3)),
            outroSec: Number(attached.outroSec.toFixed(3)),
            ...(bumpers.skipped.length ? { skipped: bumpers.skipped } : {}),
            ...(chosen.fromClip.length ? { fromClip: chosen.fromClip } : {}),
          },
        }
      : {}),
    renderMs: Date.now() - renderStarted,
  });
  // commit only if this is still the clip's current generation; a newer request wins and our files go
  const committed = await svc.tx(async (u) => {
    const [cur] = await u.db
      .select({ gen: schema.clips.renderGen, outputKey: schema.clips.outputKey, thumbnailKey: schema.clips.thumbnailKey, rangeId: schema.clips.rangeId })
      .from(schema.clips)
      .where(eq(schema.clips.id, clipId))
      .for("update");
    if (!cur || cur.gen !== gen) return false;
    // the caption lines as burned in, in the video's own seconds, so an SRT / VTT export matches the file
    const captions = renderedCaptions(words, resolveStyle(settings, clip.style), attached.transitions.bodyStartSec, undefined, transcript?.language);
    // the cold open's lines come first, at the start of the video
    if (tzPieces.length && attached.transitions.teaserSec > 0)
      captions.lines = [...renderedCaptions(teaserWords, resolveStyle(settings, clip.style), 0, undefined, transcript?.language).lines, ...captions.lines];
    await u.db
      .update(schema.clips)
      .set({ status: "done", outputKey, outputBytes, thumbnailKey, watermark: watermarkShown, error: null, diagnostics, captions, updatedAt: new Date() })
      .where(eq(schema.clips.id, clipId));
    // the range it came from and the caller's ref for it, so a webhook joins the clip to the caller's own records
    await u.emit("clip.done", {
      projectId: projectId,
      clipId,
      index: clip.index,
      renderSec: Math.round((Date.now() - renderStarted) / 1000),
      ...(await rangeTag(u.db, cur.rangeId)),
    });
    await finalizeInTx(svc, u, projectId);
    // a previous output of this clip (other generation) is superseded
    for (const k of [cur.outputKey, cur.thumbnailKey]) {
      if (!k || k === outputKey || k === thumbnailKey) continue;
      u.afterCommit(async () => {
        await svc.storage.delete(k);
        await removeScratchClip(svc, projectId, k);
      });
    }
    return true;
  });
  if (!committed) {
    log.info({ gen }, "render finished for a superseded version; discarding its output");
    await svc.storage.delete(outputKey).catch(() => {});
    await svc.storage.delete(thumbnailKey).catch(() => {});
    await fs.rm(outPath, { force: true }).catch(() => {});
    await fs.rm(thumbPath, { force: true }).catch(() => {});
  }
}

/** The intro and outro assets a render used, for an event that drops both. */
const bumperIds = (b: { intro?: LoadedBumper; outro?: LoadedBumper }) => [b.intro?.id, b.outro?.id].filter((x): x is string => !!x);

interface LoadedBumper {
  id: string;
  path: string;
  sec: number;
}

/**
 * The project's intro/outro as normalised local files. Soft-deleted assets still resolve (projects
 * that snapshotted the id keep working); a missing, foreign or unreadable one is skipped with a
 * plain-language event so the clip renders without it instead of failing.
 */
async function loadBumpers(
  ctx: StageContext,
  userId: string,
  ids: { intro: string | null; outro: string | null },
  secs: { intro?: number | undefined; outro?: number | undefined },
  clipId: string,
  log: Logger,
  frame: { w: number; h: number },
) {
  const { svc, projectId, db } = ctx;
  const out: { intro?: LoadedBumper; outro?: LoadedBumper; skipped: string[] } = { skipped: [] };
  for (const slot of ["intro", "outro"] as const) {
    const id = ids[slot];
    if (!id) continue;
    const skip = async (reason: string, error?: unknown) => {
      out.skipped.push(`${slot}: ${reason}`);
      log.warn({ slot, assetId: id, err: error }, "bumper skipped");
      await svc.events
        .emit("clip.bumper_skipped", {
          projectId: projectId,
          clipId,
          slot,
          assetIds: [id],
          reason,
          ...(error ? { error: String((error as Error).message ?? error).slice(0, 1500) } : {}),
        })
        .catch(() => {});
    };
    const asset = await db.query.assets.findFirst({ where: eq(schema.assets.id, id) });
    if (!asset || (asset.userId !== null && asset.userId !== userId)) {
      await skip(`the ${slot} file is no longer available`);
      continue;
    }
    try {
      // an image lasts as long as this clip or project says, else its own default; a video keeps its length
      const used = asset.kind === "image" && secs[slot] ? { ...asset, durationSec: secs[slot]! } : asset;
      const file = await ensureNormalised(
        {
          ffmpeg: (args, o) =>
            svc.resources.withCpu({ kind: "bumper-encode", cpu: ENCODE_PASS_CPU, ids: { projectId } }, (threads) => svc.media.ffmpeg(args, { ...o, threads })),
          encodeArgs: svc.media.videoEncodeArgs(),
          log: ctx.log,
          storage: svc.storage,
          dir: path.join(svc.paths.root, "bumpers"),
        },
        used,
        { width: frame.w, height: frame.h, fitChain: FIT_CHAIN(frame.w, frame.h) },
        ctx.signal,
      );
      out[slot] = { id, path: file, sec: bumperFrames(used.durationSec) / BUMPER_FPS };
    } catch (err) {
      if (ctx.signal.aborted) throw err;
      await skip(`the ${slot} file could not be read`, err);
    }
  }
  return out;
}

/** An overlay ready for the filter graph: a local file and its window in post-cut body seconds. */
export interface LoadedOverlay {
  id: string;
  assetId: string;
  path: string;
  kind: "video" | "image" | "audio";
  /** repeat while the window is open (a GIF, an animated WebP, or a video the layer asked to loop); never set on a still */
  loop: boolean;
  /** the file is a GIF: ffmpeg must be told to honour its own loop flag */
  gif?: boolean;
  /** the file's own length, seconds (sizes a finite `-stream_loop`) */
  durationSec?: number;
  /** body seconds (after cuts) */
  start: number;
  end: number;
  x: number;
  y: number;
  w: number;
  opacity: number;
  /** seconds it fades in at `start` and out at `end` (absent = appears and goes at once); already fitted to the window */
  fade?: number;
  /** the file has an audio stream to mix (only a layer that asked for sound carries it; overlays are otherwise silent) */
  hasAudio?: boolean;
  /** this overlay freezes the body (docs/specs/freeze.md) */
  freeze?: boolean;
  /** the layer asked for the file's own sound while its window is open */
  sound?: boolean;
}

/**
 * The clip's overlays as local library files with their windows mapped from source seconds to the
 * body's post-cut clock. A missing, foreign or unreadable asset, or a window the cuts removed, is
 * skipped with a plain-language event; the clip renders without it rather than failing.
 */
async function loadOverlays(
  ctx: StageContext,
  userId: string,
  overlays: AssetLayer[],
  clipStart: number,
  duration: number,
  mapTime: (t: number) => number,
  clipId: string,
  log: Logger,
): Promise<{ items: LoadedOverlay[]; skipped: string[] }> {
  const { svc, projectId, db } = ctx;
  const out: { items: LoadedOverlay[]; skipped: string[] } = { items: [], skipped: [] };
  for (const o of overlays) {
    const skip = async (reason: string, error?: unknown) => {
      out.skipped.push(`${o.id}: ${reason}`);
      log.warn({ overlayId: o.id, assetId: o.assetId, err: error }, "overlay skipped");
      await svc.events
        .emit("clip.overlay_skipped", {
          projectId: projectId,
          clipId,
          layerIds: [o.id],
          assetIds: [o.assetId],
          reason,
          ...(error ? { error: String((error as Error).message ?? error).slice(0, 1500) } : {}),
        })
        .catch(() => {});
    };
    const a = Math.max(0, o.start - clipStart);
    const b = Math.min(duration, o.end - clipStart);
    if (b - a < 0.05) continue; // outside the clip after a retrim: nothing to show, nothing to say
    const start = mapTime(a);
    const end = mapTime(b);
    if (end - start < 0.05) {
      await skip("its whole time range was removed by cuts");
      continue;
    }
    const asset = await db.query.assets.findFirst({ where: eq(schema.assets.id, o.assetId) });
    if (!asset || (asset.userId !== null && asset.userId !== userId)) {
      await skip("the library file is no longer available");
      continue;
    }
    if (asset.kind === "audio") {
      await skip("that library item is an audio file, not a picture or video");
      continue;
    }
    try {
      const dir = path.join(svc.paths.root, "bumpers", asset.id);
      await fs.mkdir(dir, { recursive: true });
      // an SVG is composited from its PNG (resvg), rendered once at the output width and cached
      const file = isSvgAsset(asset)
        ? await ensureRaster({ storage: svc.storage, dir: path.join(svc.paths.root, "bumpers") }, asset, RASTER_WIDTH)
        : await svc.storage.ensureLocal(asset.sourceKey, path.join(dir, path.posix.basename(asset.sourceKey)));
      // only something that moves can loop: a GIF / silent short video (Giphy) by default, a longer video when the layer says so
      const loop = asset.kind === "video" && (o.loop ?? isStickerAsset(asset));
      out.items.push({
        id: o.id,
        assetId: o.assetId,
        path: file,
        kind: asset.kind,
        loop,
        ...(loop ? { gif: asset.mime === "image/gif", durationSec: asset.durationSec } : {}),
        start: Number(start.toFixed(3)),
        end: Number(end.toFixed(3)),
        x: o.x,
        y: o.y,
        w: o.w ?? ASSET_OVERLAY_DEFAULT_W,
        opacity: o.opacity ?? 1,
        ...(o.fade ? { fade: fitFades(end - start, o.fade, o.fade).fadeIn } : {}),
        ...(asset.kind === "video" && asset.hasAudio ? { hasAudio: true } : {}),
        ...(o.sound ? { sound: true } : {}),
      });
    } catch (err) {
      if (ctx.signal.aborted) throw err;
      await skip("the library file could not be read", err);
    }
  }
  return out;
}

/**
 * The watermark logo as an overlay item for the whole body (bottom centre, above the platform UI
 * zone, the "reelsaw.com" line goes right under it in the caption file). An unreadable file is
 * logged and skipped: the text watermark still renders.
 */
export async function watermarkLogo(file: string, bodySec: number, log: Logger, frame = { w: 1080, h: 1920 }): Promise<LoadedOverlay[]> {
  const at = watermarkPlacement(frame.w, frame.h);
  try {
    await fs.access(file);
  } catch (err) {
    log.warn({ err, file }, "watermark logo not readable; text watermark only");
    return [];
  }
  return [
    {
      id: "watermark",
      assetId: "",
      path: file,
      kind: "image",
      loop: false,
      start: 0,
      end: Number((bodySec + 1).toFixed(3)),
      x: at.x,
      y: at.y,
      w: at.w,
      opacity: WATERMARK_LOGO.opacity,
    },
  ];
}

/** Background music ready for the graph: a local file and its window in post-cut body seconds. */
export interface LoadedMusic {
  id: string;
  assetId: string;
  path: string;
  /** body seconds (after cuts) */
  start: number;
  end: number;
  /** seconds into the track to start from */
  offset: number;
  volume: number;
  duck: boolean;
  fade: number;
  loop: boolean;
}

/**
 * The clip's music as a local library file with its window mapped from source seconds to the body's
 * post-cut clock. Defaults from CLIP_AUDIO_DEFAULTS. A missing or foreign asset, or a window the cuts
 * removed, is skipped with a plain-language event; the clip renders without music rather than failing.
 */
async function loadMusic(
  ctx: StageContext,
  userId: string,
  tracks: Array<ClipAudio>,
  clipStart: number,
  duration: number,
  mapTime: (t: number) => number,
  clipId: string,
  log: Logger,
): Promise<LoadedMusic[]> {
  const { svc, projectId, db } = ctx;
  const out: LoadedMusic[] = [];
  for (const audio of tracks) {
    const skip = async (reason: string, error?: unknown) => {
      log.warn({ trackId: audio.id, assetId: audio.assetId, err: error }, "music skipped");
      await svc.events
        .emit("clip.overlay_skipped", {
          projectId: projectId,
          clipId,
          layerIds: [audio.id],
          assetIds: [audio.assetId],
          reason,
          ...(error ? { error: String((error as Error).message ?? error).slice(0, 1500) } : {}),
        })
        .catch(() => {});
    };
    const a = Math.max(0, audio.start - clipStart);
    const b = Math.min(duration, audio.end - clipStart);
    if (b - a < 0.5) continue; // outside the clip after a retrim: nothing to play
    const start = mapTime(a);
    const end = mapTime(b);
    if (end - start < 0.5) {
      await skip("the music's whole time range was removed by cuts");
      continue;
    }
    const asset = await db.query.assets.findFirst({ where: eq(schema.assets.id, audio.assetId) });
    if (!asset || (asset.userId !== null && asset.userId !== userId)) {
      await skip("the music file is no longer in the library");
      continue;
    }
    if (asset.kind !== "audio") {
      await skip("that library item is not an audio file");
      continue;
    }
    try {
      const dir = path.join(svc.paths.root, "bumpers", asset.id);
      await fs.mkdir(dir, { recursive: true });
      const file = await svc.storage.ensureLocal(asset.sourceKey, path.join(dir, path.posix.basename(asset.sourceKey)));
      out.push({
        id: audio.id,
        assetId: asset.id,
        path: file,
        start: Number(start.toFixed(3)),
        end: Number(end.toFixed(3)),
        offset: audio.offset ?? 0,
        volume: audio.volume ?? CLIP_AUDIO_DEFAULTS.volume,
        duck: audio.duck ?? CLIP_AUDIO_DEFAULTS.duck,
        fade: audio.fade ?? CLIP_AUDIO_DEFAULTS.fade,
        loop: audio.loop ?? CLIP_AUDIO_DEFAULTS.loop,
      });
    } catch (err) {
      if (ctx.signal.aborted) throw err;
      await skip("the music file could not be read", err);
    }
  }
  return out;
}

const AFMT = "aformat=sample_rates=48000:channel_layouts=stereo:sample_fmts=fltp";
/** music beds are normalised to −20 LUFS (one pass is enough for a bed) before the track's own level */
const MUSIC_LOUDNORM = "loudnorm=I=-20:TP=-2:LRA=11";

/**
 * Filter-graph segment that mixes music tracks under the body's speech. Each track is trimmed to its
 * window (offset in, looped by the input when asked), faded at both ends, set to its level, delayed to
 * its start and padded to the body. Tracks that duck are summed and compressed by the speech (sidechain:
 * roughly 10 dB down while someone talks, back within half a second); tracks that don't are summed as
 * they are. Everything is mixed without amix's level drop. Inputs start at `firstInput`, in track order.
 * Emits `[mixed]`.
 */
export function musicMix(tracks: LoadedMusic[], firstInput: number, bodyAudio: string, bodySec: number): string {
  const parts: string[] = [];
  const ducked: string[] = [];
  const plain: string[] = [];
  tracks.forEach((m, i) => {
    const len = Math.max(0.1, m.end - m.start);
    const fade = Math.min(m.fade, len / 2);
    const fades = fade > 0 ? `,afade=t=in:st=0:d=${fade.toFixed(3)},afade=t=out:st=${Math.max(0, len - fade).toFixed(3)}:d=${fade.toFixed(3)}` : "";
    const delay = Math.round(m.start * 1000);
    const label = `[mu${i}]`;
    // loudnorm first: every track sits at −20 LUFS before its level, so "60%" means the same for a quiet file and a loud one
    parts.push(
      `[${firstInput + i}:a]atrim=start=${m.offset.toFixed(3)}:end=${(m.offset + len).toFixed(3)},asetpts=PTS-STARTPTS,${AFMT},${MUSIC_LOUDNORM}${fades},volume=${m.volume.toFixed(3)},adelay=${delay}|${delay},apad=whole_dur=${bodySec.toFixed(3)},atrim=end=${bodySec.toFixed(3)}${label}`,
    );
    (m.duck ? ducked : plain).push(label);
  });
  // sum each group to one stream (a single track just passes through under the group's label)
  const sum = (labels: string[], out: string) =>
    labels.length === 1 ? `${labels[0]}anull${out}` : `${labels.join("")}amix=inputs=${labels.length}:duration=longest:normalize=0${out}`;
  const mixIn: string[] = ["[speech]"];
  if (ducked.length && plain.length) parts.push(`${bodyAudio}${AFMT},asplit=2[speech][key]`);
  else if (ducked.length) parts.push(`${bodyAudio}${AFMT},asplit=2[speech][key]`);
  else parts.push(`${bodyAudio}${AFMT}[speech]`);
  if (ducked.length) {
    parts.push(sum(ducked, "[musicd]"));
    // threshold 0.02 (≈ −34 dBFS) under conversational speech (≈ −26 dB) at ratio 6: about 6 dB down while someone
    // talks, a bed rather than silence; the short pauses between words let it back up only a little (release 400 ms)
    parts.push(`[musicd][key]sidechaincompress=threshold=0.02:ratio=6:attack=30:release=400:knee=2:makeup=1[ducked]`);
    mixIn.push("[ducked]");
  }
  if (plain.length) {
    parts.push(sum(plain, "[musicp]"));
    mixIn.push("[musicp]");
  }
  parts.push(`${mixIn.join("")}amix=inputs=${mixIn.length}:duration=first:normalize=0[mixed]`);
  return parts.join(";");
}

/** The clip's text overlays as caption-file events, windows mapped from source seconds to the body's post-cut clock. */
export function textOverlayEvents(
  overlays: Array<ClipOverlay | TextLayer>,
  clipStart: number,
  duration: number,
  mapTime: (t: number) => number,
): TextOverlayEvent[] {
  const out: TextOverlayEvent[] = [];
  for (const o of overlays) {
    if (overlayKind(o) !== "text" || !o.text) continue;
    const a = Math.max(0, o.start - clipStart);
    const b = Math.min(duration, o.end - clipStart);
    if (b - a < 0.05) continue;
    const start = mapTime(a);
    const end = mapTime(b);
    if (end - start < 0.05) continue;
    out.push({
      text: o.text,
      start,
      end,
      x: o.x,
      y: o.y,
      size: o.size ?? TEXT_OVERLAY_DEFAULTS.size,
      color: o.color ?? TEXT_OVERLAY_DEFAULTS.color,
      box: !!o.box,
      opacity: o.opacity ?? 1,
      ...(o.fade ? { fade: fitFades(end - start, o.fade, o.fade).fadeIn } : {}),
      ...(o.font ? { font: o.font } : {}),
    });
  }
  return out;
}

/** Most extra loops of a repeating input; the window is a clip, so this is never reached in practice. */
const MAX_INPUT_LOOPS = 1000;

/**
 * ffmpeg input arguments for one overlay file. A looped input is always finite: `-stream_loop` gets the
 * number of extra plays that cover the window (never -1, an endless input can keep the encode alive) and
 * `-t` cuts it at the window's length. A GIF also gets `-ignore_loop 0` so its own loop flag is honoured.
 */
export function overlayInputArgs(
  o: Pick<LoadedOverlay, "path" | "loop" | "gif" | "durationSec" | "start" | "end" | "fade"> & { kind?: LoadedOverlay["kind"] },
): string[] {
  // a still is one frame, and a fade needs frames to change: a fading image is read as a 30 fps stream up to its window's end
  if (o.kind === "image" && o.fade) return ["-loop", "1", "-framerate", "30", "-t", Math.max(0.05, o.end).toFixed(3), "-i", o.path];
  if (!o.loop) return ["-i", o.path];
  const windowSec = Math.max(0.05, o.end - o.start);
  const extra = o.durationSec && o.durationSec > 0 ? Math.min(MAX_INPUT_LOOPS, Math.ceil(windowSec / o.durationSec)) : 0;
  return [...(o.gif ? ["-ignore_loop", "0"] : []), "-stream_loop", String(extra), "-t", windowSec.toFixed(3), "-i", o.path];
}

/**
 * Filter-graph segment that composites overlays over a body stream. The input label is prepended by
 * the caller; the result ends with `out` (a label to continue from). Overlay inputs start at ffmpeg
 * input `firstInput`, in order. A video overlay plays from its own start when its window opens and
 * is left out after it ends (`eof_action=pass`); an image stays for the whole window. Width is a
 * fraction of the output width; the height follows the file.
 */
export function overlayChain(
  items: LoadedOverlay[],
  firstInput: number,
  outW: number,
  outH: number,
  inLabel: string,
  /** label prefix, so a second chain over the same inputs (the cold open's logo) does not clash */
  tag = "",
): { chain: string; out: string } {
  const parts: string[] = [];
  let prev = inLabel;
  items.forEach((o, i) => {
    const input = firstInput + i;
    const w = Math.max(2, Math.round((o.w * outW) / 2) * 2);
    // a looped input is cut to its window first, so a repeating source cannot run on past the body
    const prep = [
      o.kind === "video" && o.loop ? `trim=duration=${Math.max(0.05, o.end - o.start).toFixed(3)}` : "",
      o.kind === "video" ? `setpts=PTS-STARTPTS+${o.start.toFixed(3)}/TB` : "",
      `scale=${w}:-2`,
      "format=rgba",
      o.opacity < 1 ? `colorchannelmixer=aa=${o.opacity.toFixed(3)}` : "",
      // fades on the alpha only, at the window's own edges (timestamps are the body's here)
      o.fade ? `fade=t=in:st=${o.start.toFixed(3)}:d=${o.fade.toFixed(3)}:alpha=1` : "",
      o.fade ? `fade=t=out:st=${(o.end - o.fade).toFixed(3)}:d=${o.fade.toFixed(3)}:alpha=1` : "",
    ]
      .filter(Boolean)
      .join(",");
    const x = `${Math.round(o.x * outW)}-w/2`;
    const y = `${Math.round(o.y * outH)}-h/2`;
    const eof = o.kind === "video" && !o.loop ? "pass" : "repeat";
    parts.push(`[${input}:v]${prep}[${tag}ov${i}]`);
    parts.push(`${prev}[${tag}ov${i}]overlay=x=${x}:y=${y}:eof_action=${eof}:enable='between(t,${o.start.toFixed(3)},${o.end.toFixed(3)})'[${tag}oc${i}]`);
    prev = `[${tag}oc${i}]`;
  });
  return { chain: `${parts.join(";")};`, out: prev };
}

/**
 * Mark a clip failed. `gen`: only while that render generation is current. `ifStatus`: only while the clip is still in
 * that status (a prepare that gives up must not fail a clip a newer prepare or render has taken over).
 */
export async function markClipFailed(
  svc: Services,
  projectId: string,
  clipId: string,
  err: unknown,
  gen?: number,
  o: { ifStatus?: schema.Clip["status"] } = {},
) {
  const message = err instanceof Error ? err.message : String(err);
  await svc.tx(async (u) => {
    // a failing stale render must not mark the newer, pending version as failed
    const [cur] = await u.db
      .select({ gen: schema.clips.renderGen, status: schema.clips.status, rangeId: schema.clips.rangeId })
      .from(schema.clips)
      .where(eq(schema.clips.id, clipId))
      .for("update");
    if (!cur || (gen !== undefined && cur.gen !== gen) || (o.ifStatus !== undefined && cur.status !== o.ifStatus)) return;
    await u.db.update(schema.clips).set(failedRow(err)).where(eq(schema.clips.id, clipId));
    await u.emit("clip.failed", {
      projectId: projectId,
      clipId,
      error: message.slice(0, 1000),
      errorKind: errorKind(err),
      ...(await rangeTag(u.db, cur.rangeId)),
    });
    await finalizeInTx(svc, u, projectId);
  });
}

/** Marks a project done once every clip reached a terminal state. Safe to call repeatedly. */
export async function finalizeProjectIfDone(svc: Services, projectId: string) {
  await svc.tx((u) => finalizeInTx(svc, u, projectId));
}

export interface ClipCutPlan extends RefineResult {
  /** flagged spans (clip-relative) before refinement */
  requested: CutRange[];
}

/**
 * Accepted disfluency flags inside a clip → verified jump cuts (clip-relative seconds). Shared by
 * the renderer and the `cuts` CLI command so a cut can be debugged without a full render.
 */
export async function planClipCuts(
  svc: Services,
  clip: { startSec: number; endSec: number },
  transcript: Pick<Transcript, "flags" | "rawWords" | "words" | "language"> | null,
  sourcePath: string,
  signal?: AbortSignal,
  log?: Logger,
  onProgress?: (cut: number, total: number, attempt: number) => void,
  /** source seconds at `sourcePath`'s first frame (a full-quality window, windows.ts); 0 for the whole source */
  sourceOffsetSec = 0,
): Promise<ClipCutPlan> {
  const duration = clip.endSec - clip.startSec;
  const requested = cutRanges(transcript?.flags ?? [], clip.startSec, clip.endSec);
  if (!requested.length) return { requested, cuts: [], skipped: [] };
  // move each boundary to the quietest point in the gap next to the neighbouring words; drop cuts with no gap
  const storedWords = transcript?.rawWords ?? transcript?.words ?? [];
  const joinPieces = !hasSplitPieces(storedWords);
  const clipWords = storedWords
    .filter((w) => w.end > clip.startSec - 1 && w.start < clip.endSec + 1)
    .map((w) => ({ text: w.text, start: w.start - clip.startSec, end: w.end - clip.startSec }));
  const alignModelId = svc.models.get().align;
  // the same language for every cut window, and the same one keyFor would see (ai/spoken-languages.ts)
  const alignLanguage = await languageForModel(svc, alignModelId, transcript?.language);

  const refined = await refineCuts(
    {
      onProgress,
      language: transcript?.language,
      ...(svc.aligner ? { align: (pcm: Float32Array, ws: string[]) => svc.aligner!.align(pcm, ws) } : {}),
      log: log?.child({ module: "cuts" }),
      ffmpegPath: svc.config.FFMPEG_PATH,
      signal,
      transcribe: async (audio) => {
        const res = await svc.asr.transcribe(audio, { modelId: alignModelId, signal, language: alignLanguage });
        return toWords(res.segments, { language: transcript?.language, joinPieces });
      },
    },
    sourcePath,
    clip.startSec - sourceOffsetSec,
    duration,
    requested,
    clipWords,
  );
  return { requested, ...refined };
}

/**
 * Source video labels for the filtergraph. With burned-in text to hide, the source is masked once
 * (each text region blurred in place) and split for every consumer; otherwise every consumer reads
 * [0:v] directly.
 *
 * Each blurred patch has a soft edge (an alpha ramp `BLUR_FEATHER` wide, outside the padded text box
 * so the text itself is fully covered; none along a frame edge), and a patch with one window fades
 * in before it and out after it (`BLUR_FADE_SEC`), so the blur doesn't switch on and off as a hard box.
 */
/** One freeze the renderer inserted: the body stops at clip time `at`, holds `sec` seconds, and resumes at `at`. */
interface BodyHold {
  at: number;
  end: number;
  sec: number;
}

/** Split one piece at the given clip times, keeping every non-empty span (a hold piece is never split). */
function splitPiece<P extends { start: number; end: number; holdSec?: number }>(pc: P, at: [number, number]): P[] {
  if (pc.holdSec) return [pc];
  const [s, b] = at;
  if (pc.end <= s + 1e-9 || pc.start >= b - 1e-9) return [pc];
  const parts: P[] = [];
  const push = (start: number, end: number) => {
    if (end - start > 1e-6) parts.push({ ...pc, start, end });
  };
  push(pc.start, Math.min(pc.end, s));
  push(Math.max(pc.start, s), Math.min(pc.end, b));
  push(Math.max(pc.start, b), pc.end);
  return parts;
}

/**
 * Insert the body's freezes (docs/specs/freeze.md): each window swaps the kept pieces inside it for one hold
 * piece (the frame the body had when the window opens, held for the window's kept length), and the window's own
 * pieces follow it — the content is delayed, never dropped. The hold is at least `minHold` seconds (a shorter
 * window reads as nothing) and never reaches into the cold open's span. Pure so the piece plan is testable
 * without a source.
 */
export function freezePieces<P extends { start: number; end: number; holdSec?: number; seg?: unknown }>(
  pieces: ReadonlyArray<P>,
  windows: ReadonlyArray<{ start: number; end: number }>,
  teaser: { start: number; end: number } | null,
  minHold = MIN_FREEZE_SEC,
): { pieces: P[]; holds: BodyHold[] } {
  let out = [...pieces];
  const holds: BodyHold[] = [];
  for (const w of windows) {
    if (teaser && w.start < teaser.end - 1e-9 && w.end > teaser.start + 1e-9) continue;
    // the piece the body stops in: a window opening inside a cut stops at the next kept piece instead
    const idx = out.findIndex((pc) => !pc.holdSec && pc.end > w.start + 1e-9);
    if (idx < 0) continue;
    const anchor = out[idx];
    if (!anchor) continue;
    const s = Math.max(anchor.start, w.start);
    const b = w.end;
    const sec = out
      .filter((pc) => !pc.holdSec && pc.start < b - 1e-9 && pc.end > s + 1e-9)
      .reduce((n, pc) => n + Math.min(pc.end, b) - Math.max(pc.start, s), 0);
    if (sec < minHold) continue;
    const next: P[] = [];
    let inserted = false;
    for (const pc of out) {
      for (const part of splitPiece(pc, [s, b])) {
        if (!inserted && part.start >= s - 1e-9 && part.start < b - 1e-9) {
          // the hold carries the stopping piece's framing, so the seam lands on the same shot
          next.push({ ...anchor, start: s, end: s + HOLD_SRC_SEC, holdSec: sec });
          inserted = true;
        }
        next.push(part);
      }
    }
    if (!inserted) continue;
    out = next;
    holds.push({ at: s, end: b, sec });
  }
  return { pieces: out, holds };
}

/**
 * The body of a clip with jump cuts (or several framings): each kept piece cut from the source at the clip's rate and
 * framed by `chainOf(i)` (which reads `[t<i>]`), the pictures joined back to back as `[cv]` and the sounds as `[ca]`,
 * crossfaded at the seams. Input 0 is the source, read from the clip's start (`seekVideoArgs`); `srcLabels` are the
 * source picture per piece. The `av-sync` eval renders with it, so it measures the render's own cut graph.
 */
export function jumpCutGraph(
  pieces: ReadonlyArray<{ start: number; end: number; holdSec?: number }>,
  duration: number,
  srcLabels: readonly string[],
  chainOf: (i: number) => string,
  /** prefix for every label this graph makes (`[<tag>cv]`, `[<tag>ca]`), so a second one (the cold open) can sit beside it */
  tag = "",
  /** the silence a hold piece plays (docs/specs/freeze.md), shaped like the source's audio so concat keeps matching */
  silence: { rate: number; channels: number } = { rate: 48000, channels: 2 },
): string {
  const XF = 0.02; // crossfade length; each audio piece (but the last) is trimmed this much longer so the fade consumes it
  const parts = pieces.map((pc, i) => {
    const aEnd = i < pieces.length - 1 ? Math.min(duration, pc.end + XF) : pc.end;
    if (pc.holdSec) {
      // a freeze (docs/specs/freeze.md): one frame held for the window's length, silence for its audio; the
      // framing still runs (the held frame goes through the piece's layout), so a seam lands the same shot
      const held =
        `${srcLabels[i]}fps=${CLIP_FPS},trim=start=${pc.start.toFixed(3)}:end=${(pc.start + HOLD_SRC_SEC).toFixed(3)},setpts=PTS-STARTPTS,` +
        `tpad=stop_mode=clone:stop_duration=${Math.max(0, pc.holdSec - HOLD_SRC_SEC).toFixed(3)},trim=duration=${pc.holdSec.toFixed(3)},setpts=PTS-STARTPTS`;
      // like `aEnd`: every audio piece but the last runs XF longer, so the crossfade consumes it and the sound stays in sync
      const aLen = i < pieces.length - 1 ? pc.holdSec + XF : pc.holdSec;
      const silent = `anullsrc=r=${silence.rate}:cl=${silence.channels === 1 ? "mono" : "stereo"},atrim=end=${aLen.toFixed(3)},asetpts=PTS-STARTPTS`;
      return `${held}[${tag}t${i}];${chainOf(i)}[${tag}v${i}];${silent}[${tag}a${i}]`;
    }
    return (
      // at the clip's rate before the cut: ffmpeg 5.1 (the image's) places segments by the rate the source states,
      // and one that states a wrong rate (1 fps: a sparse join that began with filler) put the picture behind
      `${srcLabels[i]}fps=${CLIP_FPS},trim=start=${pc.start.toFixed(3)}:end=${pc.end.toFixed(3)},setpts=PTS-STARTPTS[${tag}t${i}];${chainOf(i)}[${tag}v${i}];` +
      `[0:a]atrim=start=${pc.start.toFixed(3)}:end=${aEnd.toFixed(3)},asetpts=PTS-STARTPTS[${tag}a${i}]`
    );
  });
  const vInputs = pieces.map((_, i) => `[${tag}v${i}]`).join("");
  // audio: chain of equal-power crossfades; no clicks at the seams
  let audio = "";
  if (pieces.length === 1) audio = `[${tag}a0]anull[${tag}ca]`;
  else {
    let prev = `[${tag}a0]`;
    for (let i = 1; i < pieces.length; i++) {
      const out = i === pieces.length - 1 ? `[${tag}ca]` : `[${tag}x${i}]`;
      audio += `${prev}[${tag}a${i}]acrossfade=d=${XF}:c1=tri:c2=tri${out};`;
      prev = out;
    }
    audio = audio.replace(/;$/, "");
  }
  return `${parts.join(";")};${vInputs}concat=n=${pieces.length}:v=1:a=0[${tag}cv];${audio}`;
}

export function sourceVideo(overlays: SourceOverlay[], srcW: number, srcH: number, consumers: number): { prefix: string; labels: string[] } {
  if (!overlays.length) return { prefix: "", labels: Array.from({ length: consumers }, () => "[0:v]") };
  const parts: string[] = [];
  let cur = "[0:v]";
  // the mask is a box inset by `f` and blurred with radius f/2 (power 2): it ramps 0 → 1 over ~1.6 f
  // from the patch edge, so a margin of 2 f keeps the padded text box fully opaque
  const f = Math.max(2, Math.round(BLUR_FEATHER * srcH));
  const margin = 2 * f;
  overlays.forEach((o, i) => {
    // pad a little: detector boxes hug the glyphs, glows and outlines extend past them
    const padX = OVERLAY_PAD_X * srcW + margin;
    const padY = OVERLAY_PAD_Y * srcH + margin;
    // even edges: yuv420p crops snap to even sizes, and the mask (gray) must match the patch exactly
    const x = Math.max(0, Math.floor((o.x1 * srcW - padX) / 2) * 2);
    const y = Math.max(0, Math.floor((o.y1 * srcH - padY) / 2) * 2);
    const x2 = Math.min(Math.floor(srcW / 2) * 2, Math.ceil((o.x2 * srcW + padX) / 2) * 2);
    const y2 = Math.min(Math.floor(srcH / 2) * 2, Math.ceil((o.y2 * srcH + padY) / 2) * 2);
    const w = x2 - x;
    const h = y2 - y;
    if (w < 4 || h < 4) return;
    // boxblur caps each plane's radius at half its size; chroma planes are half resolution (yuv420p)
    const r = Math.max(1, Math.min(40, Math.floor(Math.min(w, h) / 2) - 1));
    const rc = Math.max(1, Math.min(r, Math.floor(Math.min(w, h) / 4) - 1));
    // a side on the frame edge is not feathered (the text may run to the edge)
    const [l, t, rr, b] = [x > 0 ? f : 0, y > 0 ? f : 0, x2 < srcW - 1 ? f : 0, y2 < srcH - 1 ? f : 0];
    const feather = w - l - rr >= 4 && h - t - b >= 4 && Math.min(w, h) / 2 > f;
    // one window: fade in just before it and out just after, so the text is fully covered inside it
    const win = o.windows?.length === 1 ? o.windows[0]! : null;
    const fadeIn = win && win[0] > 0.01 ? Math.max(0, win[0] - BLUR_FADE_SEC) : null;
    const fades = win
      ? `${fadeIn !== null ? `,fade=t=in:st=${fadeIn.toFixed(2)}:d=${BLUR_FADE_SEC}` : ""},fade=t=out:st=${win[1].toFixed(2)}:d=${BLUR_FADE_SEC}`
      : "";
    const enable = win
      ? `:enable='between(t,${(fadeIn ?? 0).toFixed(2)},${(win[1] + BLUR_FADE_SEC).toFixed(2)})'`
      : o.windows?.length
        ? `:enable='${o.windows.map(([a, bb]) => `between(t,${a},${bb})`).join("+")}'`
        : "";
    const blurred = `[mk${i}b]crop=${w}:${h}:${x}:${y},boxblur=luma_radius=${r}:luma_power=3:chroma_radius=${rc}:chroma_power=3`;
    const patch =
      feather || fades
        ? `${blurred},format=yuva420p,split=2[mk${i}p][mk${i}q];[mk${i}q]alphaextract,lutyuv=y=255${feather ? `,crop=${w - l - rr}:${h - t - b}:${l}:${t},pad=${w}:${h}:${l}:${t}:black,boxblur=${Math.max(1, Math.ceil(f / 2))}:2` : ""}${fades}[mk${i}m];[mk${i}p][mk${i}m]alphamerge[mk${i}c]`
        : `${blurred}[mk${i}c]`;
    parts.push(`${cur}split=2[mk${i}a][mk${i}b];${patch};[mk${i}a][mk${i}c]overlay=${x}:${y}${enable}[mk${i}]`);
    cur = `[mk${i}]`;
  });
  if (!parts.length) return { prefix: "", labels: Array.from({ length: consumers }, () => "[0:v]") };
  const labels = Array.from({ length: consumers }, (_, i) => `[src${i}]`);
  return { prefix: `${parts.join(";")};${cur}split=${consumers}${labels.join("")};`, labels };
}

/** Union of possibly overlapping ranges, sorted. */
export function mergeRanges(ranges: Array<{ start: number; end: number }>): Array<{ start: number; end: number }> {
  const sorted = ranges.filter((r) => r.end > r.start).sort((a, b) => a.start - b.start);
  const out: Array<{ start: number; end: number }> = [];
  for (const r of sorted) {
    const last = out[out.length - 1];
    if (last && r.start <= last.end + 0.02) last.end = Math.max(last.end, r.end);
    else out.push({ ...r });
  }
  return out;
}

/**
 * Characters this clip draws that no font can (installed ones, which libass falls back to from any caption font, and
 * the uploaded fonts the clip uses): they would burn in as empty boxes, so the render says so in the activity feed
 * (pipeline/language.ts, captionFont) instead of shipping them silently. Unknown fonts (no fontconfig) say nothing.
 */
async function fontGapEvent(
  svc: Services,
  o: {
    projectId: string;
    clipId: string;
    language: string | null | undefined;
    fontState: Awaited<ReturnType<typeof loadFontState>>;
    families: string[];
    text: string;
    /** what the clip's last render was missing (its diagnostics): the same again is not said again */
    previous: string[] | undefined;
    log: Logger;
  },
): Promise<string[] | undefined> {
  const system = await systemGlyphs();
  if (!system) return undefined;
  const used = new Set(o.families.map((f) => f.toLowerCase()));
  const uploaded = await uploadedGlyphs(
    svc,
    o.fontState.uploaded.filter((r) => used.has(r.family.toLowerCase())),
  );
  const missing = missingGlyphs(mergeGlyphs(system, ...uploaded.map((u) => u.glyphs)), o.text);
  if (!missing.length) return undefined;
  const kept = missing.slice(0, MISSING_GLYPHS_KEPT);
  // a re-render missing the same characters has nothing new to say (a bulk re-render would repeat it per clip)
  if (o.previous && o.previous.length === kept.length && o.previous.every((c, i) => c === kept[i])) return kept;
  const shown = missing.slice(0, 8).join(" ") + (missing.length > 8 ? " …" : "");
  o.log.warn({ missing: missing.length, sample: shown }, "characters with no font: they render as empty boxes");
  await svc.events
    .emit("language.degraded", {
      projectId: o.projectId,
      clipId: o.clipId,
      stage: "captionFont",
      language: languageCode(o.language) ?? "und",
      reason: `${missing.length === 1 ? "1 character" : `${missing.length} characters`} in this clip have no font on this server and show as empty boxes (${shown}). An admin can add a font that has them (Settings → System → Captions).`,
    })
    .catch(() => {});
  return kept;
}

/** How many of a render's characters without a font its diagnostics keep (enough to tell one render's set from the next). */
const MISSING_GLYPHS_KEPT = 64;
