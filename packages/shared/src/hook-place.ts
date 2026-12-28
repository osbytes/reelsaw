/**
 * Where the hook goes. It is drawn at the style's (hookX, hookY), 0.16 down the frame by default, which is where the
 * eyes of a split's upper speaker always are (`speakerCrop` puts a face 0.42 down its pane, 0.21 down the frame) and
 * those of a close-up often are. A hook left at the default spot moves down to the first place that is clear of the
 * faces and the captions shown with it; a hook the user placed stays where they put it.
 * The renderer (captions.ts) and the editor preview (VerticalPreview) both call `hookYAt`, so they agree.
 */
import {
  CAPTION_FONT_FRAC,
  HOOK_FONT_FRAC,
  captionYAt,
  contentStackGeometry,
  defaultStyle,
  isFullFrame,
  layoutSeamY,
  speakerCrop,
  type ContentRegion,
  type SeamRun,
  type Style,
} from "./index.js";
import { frameCrop, frameScale } from "./shape.js";

/** The faces a layout draws, as the renderer and the preview both know them. Fractions of the source height. */
export interface FacePanes {
  layout: string;
  content?: ContentRegion | null | undefined;
  /** a webcam tile, or crops the user fixed: that pane is not cropped to the face, so where it lands is not known */
  tile?: ContentRegion | null | undefined;
  crop?: ContentRegion | null | undefined;
  crop2?: ContentRegion | null | undefined;
  /** centre of the first pane's crop and the height of the face it follows; no size = no face known */
  cy: number;
  size?: number | undefined;
  cy2?: number | undefined;
  size2?: number | undefined;
  /** how far the user nudged each pane off its face (already in cy / cy2) */
  offsetY?: number | undefined;
  offsetY2?: number | undefined;
}

/** A face in the finished frame, top of the head box to the chin, as fractions of the frame's height. */
export interface FaceBand {
  y1: number;
  y2: number;
}
/** The faces on screen over a stretch, on the clock the captions use. */
export interface FaceRun {
  start: number;
  end: number;
  faces: FaceBand[];
}

export function drawnFaces(
  f: FacePanes,
  srcW: number,
  srcH: number,
  out: { w: number; h: number } = { w: 1080, h: 1920 },
  avoid: Array<{ y1: number; y2: number }> = [],
): FaceBand[] {
  const bands: FaceBand[] = [];
  /** a crop (source pixels) drawn from `top` to `bottom` of the frame */
  const add = (crop: { y: number; h: number }, top: number, bottom: number, cy: number, size: number) => {
    const at = (y: number) => Math.max(top, Math.min(bottom, top + ((y * srcH - crop.y) / crop.h) * (bottom - top)));
    const band = { y1: at(cy - size / 2), y2: at(cy + size / 2) };
    if (band.y2 > band.y1) bands.push(band);
  };
  const cy = f.cy - (f.offsetY ?? 0);
  if (f.layout === "face" && f.size && !f.crop) {
    const c = frameCrop(srcW, srcH, out.w / out.h);
    add({ y: (srcH - c.h) / 2, h: c.h }, 0, 1, cy, f.size);
  } else if (f.layout === "split") {
    const aspect = (2 * out.w) / out.h;
    if (f.size && !f.crop) add(speakerCrop(srcW, srcH, aspect, { cy: f.cy, size: f.size }, avoid), 0, 0.5, cy, f.size);
    const size2 = f.size2 ?? f.size;
    if (size2 && f.cy2 !== undefined && !f.crop2)
      add(speakerCrop(srcW, srcH, aspect, { cy: f.cy2, size: size2 }, avoid), 0.5, 1, f.cy2 - (f.offsetY2 ?? 0), size2);
  } else if (f.layout === "stack" && f.size && !f.crop && !f.tile) {
    const face = { cy: f.cy, size: f.size };
    if (f.content && !isFullFrame(f.content)) add(contentStackGeometry(srcW, srcH, f.content, face, (2 * out.w) / out.h, avoid).zoom, 0.5, 1, cy, f.size);
    else {
      const seam = layoutSeamY("stack", null, srcW, srcH, out);
      if (seam !== null) add(speakerCrop(srcW, srcH, out.w / (out.h * (1 - seam)), face, avoid), seam, 1, cy, f.size);
    }
  }
  return bands;
}

/** Half the height of the hook's box, as a fraction of the frame's height: its lines are estimated from the text's length. */
export function hookHalfHeight(hook: string, out: { w: number; h: number }): number {
  const scale = frameScale(out.w, out.h);
  const px = HOOK_FONT_FRAC * 1920 * scale;
  // bold capitals run about 0.6 em, scripts drawn in squares (Chinese, Japanese, Korean) a whole one
  const em = [...hook].reduce((n, ch) => n + (ch >= "\u1100" ? 1 : 0.6), 0);
  const lines = Math.max(1, Math.ceil((em * px) / (out.w * 0.88)));
  return (lines * px * 1.2 + 28 * scale) / 2 / out.h;
}

/** The part of a face the hook must not cover, from just above the eyes down: over the hair or forehead is fine. */
const EYES_FROM = 0.35;
/** Room kept under the chin, as a share of the face: a face is placed at its median over the shot, and heads bob. */
const CHIN_ROOM = 0.25;
/** The hook stays in the upper part of the frame, where a viewer looks for it. */
const LOWEST = 0.62;
const STEP = 0.01;

/**
 * Vertical centre of the hook, which is on screen from 0 to `hookSeconds` in one place. `runs` are the faces drawn
 * over that time and `seams` the ones the caption lines are placed with (`captionYAt`). When no place is clear of every face it takes the one
 * that covers a face for the shortest time, and stays put unless moving helps.
 */
export function hookYAt(
  style: Pick<Style, "hookX" | "hookY" | "hookSeconds" | "captions" | "captionY" | "captionSeam" | "captionSize">,
  hook: string,
  runs: FaceRun[],
  seams: SeamRun[],
  out: { w: number; h: number } = { w: 1080, h: 1920 },
): number {
  if (style.hookX !== defaultStyle.hookX || style.hookY !== defaultStyle.hookY) return style.hookY;
  const half = hookHalfHeight(hook, out);
  const shown = seams.filter((r) => r.start < style.hookSeconds && r.end > 0);
  const captionYs = style.captions === "none" ? [] : [style.captionY, ...shown.map((r) => captionYAt(style, seams, Math.max(0, r.start)))];
  const captionHalf = (1.2 * CAPTION_FONT_FRAC * 1920 * frameScale(out.w, out.h) * style.captionSize) / out.h;
  const covered = (y: number) =>
    runs.reduce((sec, r) => {
      const t = Math.min(r.end, style.hookSeconds) - Math.max(r.start, 0);
      return t > 0 && r.faces.some((f) => y + half > f.y1 + EYES_FROM * (f.y2 - f.y1) && y - half < f.y2 + CHIN_ROOM * (f.y2 - f.y1)) ? sec + t : sec;
    }, 0);
  let best = { y: style.hookY, sec: covered(style.hookY) };
  for (let y = style.hookY + STEP; best.sec > 0.05 && y + half <= LOWEST; y += STEP) {
    if (captionYs.some((c) => Math.abs(c - y) < half + captionHalf)) continue;
    const sec = covered(y);
    if (sec < best.sec - 0.05) best = { y: Number(y.toFixed(4)), sec };
  }
  return best.y;
}
