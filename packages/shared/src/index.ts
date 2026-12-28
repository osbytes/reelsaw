import { objectKeys } from "ts-extras";
import { z } from "zod";
import { coldOpenModeSchema, teaserJoinSchema, teaserReasonSchema, type TeaserJoin, type TeaserReason } from "./teaser.js";
import { MAX_RANGES, rangeSchema } from "./ranges.js";
import { endsClause, endsSentence, textWidth, wordJoiner } from "./language-profile.js";
import { outputShapeSchema } from "./shape.js";
import { autoPostSettingSchema, socialPlatformSchema } from "./social.js";
import { clamp } from "lodash-es";

/** Canonical source repository (app UI, emails, update checks). */
export const REPO_URL = "https://github.com/osbytes/reelsaw";

/** Marketing site; the changelog lives at `CHANGELOG_URL`. */
export const SITE_URL = "https://reelsaw.com";
export const CHANGELOG_URL = `${SITE_URL}/releases`;

// ---------- Project lifecycle ----------

export const PROJECT_STATUSES = ["queued", "ingesting", "transcribing", "refining", "analyzing", "rendering", "done", "failed"] as const;
export type ProjectStatus = (typeof PROJECT_STATUSES)[number];

/**
 * Why a run started. A run is one stretch of work on a project, from the moment it leaves idle
 * (created, or done / failed) until it is done or failed again.
 */
export const RUN_REASONS = ["created", "retry", "rerender", "refine", "reanalyze", "clip_added", "extend", "rerun"] as const;
export type RunReason = (typeof RUN_REASONS)[number];

export const PIPELINE_STAGES = ["ingest", "transcribe", "refine", "analyze", "render"] as const;

/** Sub-steps of the refine stage; they run as independent jobs after transcription. */
export const REFINE_STEPS = ["entities", "disfluency", "scenes"] as const;
export type RefineStep = (typeof REFINE_STEPS)[number];
export type RefineStatus = Partial<Record<RefineStep, "queued" | "running" | "done" | "failed">>;
export type PipelineStage = (typeof PIPELINE_STAGES)[number];

/**
 * Why a project or clip failed, which decides whether Retry can help:
 * - `platform`: the instance's fault (disk, model, encoder, a crash, a timeout). Retry after the fix.
 * - `input`: the video, link or settings themselves (gone, private, no audio, nothing worth clipping). Retrying the
 *   same thing fails the same way; the owner changes something first.
 * - `quota`: the owner's plan or limits refused it. Retried on its own when their plan or limits change.
 */
export const FAILURE_CAUSES = ["platform", "input", "quota"] as const;
export type FailureCause = (typeof FAILURE_CAUSES)[number];

/**
 * What a failed project or clip row records about how it ended: one of the failure causes above, or `stopped` when a
 * person stopped the work (Stop, or deleting the project). A stop is not a failure: it is left out of the Failed work
 * list and the failure counts, and Resume or Re-run picks it up again.
 */
export type EndCause = FailureCause | "stopped";

/** preparing = an AI job is writing metadata (and, for "manual-ai", choosing bounds) before render */
export const CLIP_STATUSES = ["preparing", "pending", "rendering", "done", "failed"] as const;
/** ai = found by analysis; manual = exact range picked by the user; manual-ai = AI picked the best clip inside a user selection */
export const CLIP_ORIGINS = ["ai", "manual", "manual-ai"] as const;
export type ClipOrigin = (typeof CLIP_ORIGINS)[number];
export type ClipStatus = (typeof CLIP_STATUSES)[number];

// ---------- Settings ----------

/**
 * auto   – detect faces per clip: big face → "face", webcam-in-corner/small face → "stack", no face → "fit";
 *          no face but one clearly moving subject (b-roll, a product in the hand) → "center" following it (`DetectedSegment.focus`);
 *          a picture inset between bars (a phone video in a 16:9 edit) → "fit" showing just the inset (`DetectedSegment.inset`)
 * face   – 9:16 crop that follows the detected face (falls back to center crop when none is found)
 * split  – two speakers, one crop stacked above the other
 * stack  – full frame on top, zoomed face crop below (screencast / slides with a webcam)
 * fit    – whole frame over a blurred background
 * center – static center crop
 * none   – keep the original aspect ratio
 */
export const reframeModeSchema = z
  .enum(["auto", "face", "split", "stack", "fit", "center", "none"])
  .describe(
    "Framing: auto (detect per section; a shot without a face follows its moving subject when one clearly stands out, else shows whole; a video inset between bars, like a phone clip in a 16:9 edit, is cropped to the inset), face (follow the speaker), split (two speakers stacked), stack (full frame over a face crop), fit (whole frame on blur), center (static crop), none (original aspect)",
  );
export type ReframeMode = z.infer<typeof reframeModeSchema>;

export const captionStyleSchema = z
  .enum(["karaoke", "box", "plain", "none"])
  .describe("Caption look: karaoke (active word highlighted), box, plain, or none (no captions)");
/** Legacy coarse position; new projects store captionX/captionY instead. */
export const captionPositionSchema = z.enum(["bottom", "middle", "top"]);
export type CaptionPosition = z.infer<typeof captionPositionSchema>;
export type CaptionStyle = z.infer<typeof captionStyleSchema>;

const hexColor = z.string().regex(/^#[0-9a-fA-F]{6}$/);
/**
 * A font family as libass and fontconfig name it. Commas, backslashes and braces would break the ASS line it goes
 * into (a style's Fontname, a `\fn` override), so they are refused here rather than escaped at every use.
 */
export const fontFamilySchema = z
  .string()
  .trim()
  .min(1)
  .max(60)
  .regex(/^[^,\\{}\r\n]+$/, "A font name cannot contain commas, backslashes or braces");
/** Font files an admin can upload (fonts.ts): what FreeType, and so libass and the browser preview, read. */
export const FONT_FILE_EXTS = [".ttf", ".otf", ".woff", ".woff2"] as const;
/** Largest font file accepted: a full CJK face is ~20 MB. */
export const MAX_FONT_BYTES = 30 * 1024 * 1024;
/** Fraction of the 9:16 frame, 0 = left/top, 1 = right/bottom. */
const frac = (what: string) => z.number().min(0).max(1).describe(`${what}, as a fraction of the 9:16 frame (0-1)`);

/** Longest fade or transition, seconds: past this a short loses its pace. */
export const MAX_FADE_SEC = 2;
/** Shortest intro/outro transition that still reads as one (shorter is a cut). */
export const MIN_TRANSITION_SEC = 0.2;
export const BUMPER_TRANSITIONS = ["cut", "dip", "crossfade"] as const;
export const bumperTransitionSchema = z
  .enum(BUMPER_TRANSITIONS)
  .describe(
    "How the intro/outro joins the clip: cut (default), dip (fade through black, no change in length) or crossfade (the two overlap, so the video is shorter by the transition)",
  );
export type BumperTransition = z.infer<typeof bumperTransitionSchema>;
export const BUMPER_TRANSITION_LABEL: Record<BumperTransition, string> = { cut: "Cut", dip: "Dip to black", crossfade: "Crossfade" };
/** The lengths the editor offers for a fade (seconds); 0 is off. Any value 0-MAX_FADE_SEC is valid. */
export const FADE_PRESETS = [
  { sec: 0, label: "Off" },
  { sec: 0.3, label: "Quick" },
  { sec: 0.6, label: "Smooth" },
  { sec: 1, label: "Slow" },
] as const;

/**
 * Fade-in and fade-out fitted to a video `total` seconds long: each at most half of it, so the two never overlap.
 * The renderer and the editor's preview both call this, so what plays in the browser is what is burned in.
 */
export function fitFades(total: number, fadeIn: number, fadeOut: number): { fadeIn: number; fadeOut: number } {
  const half = Math.max(0, total) / 2;
  return { fadeIn: Math.max(0, Math.min(fadeIn, half)), fadeOut: Math.max(0, Math.min(fadeOut, half)) };
}

/** How visible something is at time `t` of a window [start, end] that fades in and out over `fade` seconds (0-1). */
export function fadeLevel(t: number, start: number, end: number, fadeIn: number, fadeOut: number = fadeIn): number {
  if (t < start || t > end) return 0;
  const f = fitFades(end - start, fadeIn, fadeOut);
  const a = f.fadeIn > 0 ? Math.min(1, (t - start) / f.fadeIn) : 1;
  const b = f.fadeOut > 0 ? Math.min(1, (end - t) / f.fadeOut) : 1;
  return Math.max(0, Math.min(a, b));
}

/**
 * The fades the clip's own part of the video gets at its two edges (the editor previews only that part): the
 * video's fade-in when nothing plays before it, half a dip when an intro does (the other half is on the intro), and
 * nothing for a cut or a crossfade (that one blends into the intro's picture). The outro side the same way round.
 */
export function bodyEdgeFades(
  style: Pick<Style, "fadeIn" | "fadeOut" | "bumperTransition" | "bumperTransitionSec">,
  has: { intro: boolean; outro: boolean },
): { fadeIn: number; fadeOut: number } {
  const dip = style.bumperTransition === "dip" ? style.bumperTransitionSec / 2 : 0;
  return { fadeIn: has.intro ? dip : style.fadeIn, fadeOut: has.outro ? dip : style.fadeOut };
}

/**
 * Everything that is burned into the picture besides the framing. Lives on the project (defaults for
 * every clip) and optionally per clip (`clips.style`, partial override). Positions are the centre of
 * the text block as a fraction of the 9:16 frame, so the browser preview and the ASS renderer agree.
 */
export const styleSchema = z.object({
  /** The rendered video's shape (`shape.ts`); positions below are fractions of that frame. */
  shape: outputShapeSchema.default("9:16"),
  captions: captionStyleSchema.default("karaoke"),
  /** Caption and hook typeface; unset or null = the instance caption font (CAPTION_FONT). */
  font: fontFamilySchema.nullable().optional().describe("Caption and hook font from list_fonts; null = the instance font"),
  captionSize: z.number().min(0.5).max(2).describe("Caption size multiplier (0.5-2, default 1)").default(1),
  captionX: frac("Caption centre, horizontal").default(0.5),
  captionY: frac("Caption centre, vertical (default 0.72)").default(0.72),
  /** Split and stack sections: captions sit on the line between the two panes instead of on the lower speaker. */
  captionSeam: z.boolean().describe("Captions on the line between split/stack panes, not at captionY").default(true),
  /** Karaoke active-word colour. */
  highlightColor: hexColor.describe("Karaoke active-word colour, #RRGGBB (default #FFD700)").default("#FFD700"),
  /** Max words on screen at once (1 = one-word-at-a-time "Hormozi" style). */
  wordsPerLine: z.number().int().min(1).max(8).describe("Max caption words on screen at once (1-8, default 4)").default(4),
  uppercase: z.boolean().describe("Captions in capitals").default(false),
  /** Colour the clip's key words (picked by the AI when scoring; editable per clip). */
  emphasis: z.boolean().describe("Colour the clip's key words (default true)").default(true),
  emphasisColor: hexColor.describe("Colour of emphasised words, #RRGGBB (default #39FF14)").default("#39FF14"),
  /**
   * Punch-in zooms on the key words (`punch-in.ts`): face and centre crops only, never across a cut. Off by default: a
   * re-render must not change a clip's look unasked, and the key words are the model's guess.
   */
  punchIn: z.boolean().describe("Zoom briefly on key words (face and centre crops)").default(false),
  punchInScale: z.number().min(1.05).max(1.3).describe("How far a punch-in zooms (1.05-1.3x, default 1.12)").default(1.12),
  showHook: z.boolean().describe("Show the hook text at the start").default(true),
  hookX: frac("Hook centre, horizontal").default(0.5),
  /** Left at the default it moves down when it would cover a face (`hookYAt`). */
  hookY: frac("Hook centre, vertical (default 0.16)").default(0.16),
  hookSeconds: z.number().min(0).max(15).describe("How long the hook shows, seconds").default(3.5),
  /**
   * Transitions (docs/specs/transitions.md). The fades are on the finished video: from black and silence at its first
   * frame (the intro's when there is one), to black and silence at its last (the outro's). Off by default: the first
   * frame is the hook, and a fade to black is a visible seam where a platform loops the video.
   */
  fadeIn: z.number().min(0).max(MAX_FADE_SEC).describe("Fade in from black at the start, seconds").default(0),
  fadeOut: z.number().min(0).max(MAX_FADE_SEC).describe("Fade out to black at the end, seconds").default(0),
  /** How the intro and outro join the clip: a straight cut, a dip through black, or a crossfade that overlaps them. */
  bumperTransition: bumperTransitionSchema.default("cut"),
  bumperTransitionSec: z.number().min(MIN_TRANSITION_SEC).max(MAX_FADE_SEC).describe("Intro/outro transition seconds; ignored for cut").default(0.5),
  /** How the cold open joins the clip (docs/specs/cold-open.md); only used when the clip has one. */
  teaserJoin: teaserJoinSchema.default("flash"),
  teaserJoinSec: z.number().min(0.1).max(0.6).describe("Join seconds").default(0.2),
});
export type Style = z.infer<typeof styleSchema>;
/** Partial style without the defaults (`.partial()` would fill every unset field with its default). */
export const styleOverrideSchema = withoutDefaults<Partial<Style>>(styleSchema.shape);
export type StyleOverride = Partial<Style>;
export const defaultStyle: Style = styleSchema.parse({});

const LEGACY_CAPTION_Y: Record<CaptionPosition, number> = { top: 0.3, middle: 0.5, bottom: 0.74 };

/** Project defaults (incl. legacy captionPosition) + per-clip override → the style a clip renders with. */
export function resolveStyle(settings: Partial<ProjectSettings> & { captionPosition?: CaptionPosition | undefined }, override?: StyleOverride | null): Style {
  const legacyY = settings.captionY === undefined && settings.captionPosition ? LEGACY_CAPTION_Y[settings.captionPosition] : undefined;
  const base: Record<string, unknown> = {};
  for (const k of objectKeys(styleSchema.shape)) {
    const v = override?.[k] ?? settings[k as keyof typeof settings];
    if (v !== undefined) base[k] = v;
  }
  if (legacyY !== undefined && override?.captionY === undefined) base["captionY"] = legacyY;
  const parsed = styleSchema.safeParse(base);
  return parsed.success ? parsed.data : { ...defaultStyle, ...(base as Partial<Style>) };
}

/** Framing modes a user can pick for a section of a clip. "auto" = let face detection decide. */
export const sectionModeSchema = z
  .enum(["auto", "face", "split", "stack", "fit", "center"])
  .describe("Framing for this section (same modes as the project's reframe, without none)");
export type SectionMode = z.infer<typeof sectionModeSchema>;

/** A part of the source frame as fractions of its width and height (`ContentRegion`): at least 5% wide and tall. */
export const contentRegionSchema = z
  .object({
    x1: z.number().min(0).max(1).describe("Left edge, fraction of the source width"),
    y1: z.number().min(0).max(1).describe("Top edge, fraction of the source height"),
    x2: z.number().min(0).max(1).describe("Right edge, fraction of the source width"),
    y2: z.number().min(0).max(1).describe("Bottom edge, fraction of the source height"),
  })
  .refine((r) => r.x2 - r.x1 >= 0.05 && r.y2 - r.y1 >= 0.05, { message: "A crop must be at least 5% of the source wide and tall" });

/** The per-pane fields of a section (offsets, subjects and fixed crops) plus the stack's top crop: what the user adjusted on top of the mode. */
const sectionAdjustShape = {
  /** A fixed crop for the first pane: exactly this part of the source, instead of following a face. Fitted at its own aspect over a blurred copy when its shape differs from the pane's. */
  crop: contentRegionSchema
    .optional()
    .describe(
      "Show exactly this part of the source in the (top / only) pane, as fractions of the source size; replaces the automatic crop, the offset and the subject. A shape unlike the pane's is fitted over a blurred copy",
    ),
  crop2: contentRegionSchema.optional().describe("Split only: a fixed crop for the bottom pane"),
  contentCrop: contentRegionSchema
    .optional()
    .describe("Stack only: the part of the frame shown on top instead of the whole frame or the detected content region"),
  /** Manual re-centring of the first pane (the only pane, or the top of a split): shifts the crop by this fraction of the source width, relative to the tracked face. */
  offsetX: z
    .number()
    .min(-0.5)
    .max(0.5)
    .optional()
    .describe("Shift the (top) crop sideways by this fraction of the source width (-0.5 to 0.5), relative to the face it follows"),
  offsetY: z
    .number()
    .min(-0.5)
    .max(0.5)
    .optional()
    .describe("Shift the (top) crop up or down by this fraction of the source height; only matters where the crop is shorter than the frame (split, stack)"),
  /** Second pane of a split (the bottom speaker). */
  offsetX2: z.number().min(-0.5).max(0.5).optional().describe("Split only: shift the bottom crop sideways (-0.5 to 0.5)"),
  offsetY2: z.number().min(-0.5).max(0.5).optional().describe("Split only: shift the bottom crop up or down (-0.5 to 0.5)"),
  /** Follow the person at this x instead of the detector's pick: the render re-assigns the pane's track to the face nearest it (no face there = a fixed crop at that x). */
  subjectX: z
    .number()
    .min(0)
    .max(1)
    .optional()
    .describe("Follow the person at this x (0-1 of the source width) in the top/only pane; the offset still applies on top"),
  subjectX2: z.number().min(0).max(1).optional().describe("Split only: follow the person at this x in the bottom pane"),
};
export const sectionAdjustSchema = z.object(sectionAdjustShape);
export type SectionAdjustFields = z.infer<typeof sectionAdjustSchema>;
/** A user-forced framing for part of a clip, in absolute source seconds (survives retrims). */
export const layoutSectionSchema = z.object({
  start: z.number().min(0).describe("Section start, seconds from the start of the source video"),
  end: z.number().min(0).describe("Section end, seconds from the start of the source video"),
  mode: sectionModeSchema,
  ...sectionAdjustShape,
});
export type LayoutSection = z.infer<typeof layoutSectionSchema>;
/** One pane's adjustment: pane 0 is the only pane or the top of a split, pane 1 the bottom of a split. A crop replaces the offset and the subject. */
export interface PaneAdjust {
  offsetX?: number | undefined;
  offsetY?: number | undefined;
  subjectX?: number | undefined;
  crop?: ContentRegion | undefined;
}
export function paneOf(s: SectionAdjustFields, pane: 0 | 1): PaneAdjust {
  return pane === 0
    ? { offsetX: s.offsetX, offsetY: s.offsetY, subjectX: s.subjectX, crop: s.crop }
    : { offsetX: s.offsetX2, offsetY: s.offsetY2, subjectX: s.subjectX2, crop: s.crop2 };
}
/** Write one pane's adjustment back onto a section (undefined fields are removed). */
export function withPane<T extends SectionAdjustFields>(s: T, pane: 0 | 1, a: PaneAdjust): T {
  const out: T = { ...s };
  const num = (k: "offsetX" | "offsetY" | "offsetX2" | "offsetY2" | "subjectX" | "subjectX2", v: number | undefined, zeroIsNone: boolean) => {
    if (v === undefined || (zeroIsNone && Math.abs(v) < 1e-4)) delete out[k];
    else out[k] = v;
  };
  if (pane === 0) {
    num("offsetX", a.offsetX, true);
    num("offsetY", a.offsetY, true);
    num("subjectX", a.subjectX, false);
    if (a.crop) out.crop = a.crop;
    else delete out.crop;
  } else {
    num("offsetX2", a.offsetX, true);
    num("offsetY2", a.offsetY, true);
    num("subjectX2", a.subjectX, false);
    if (a.crop) out.crop2 = a.crop;
    else delete out.crop2;
  }
  return out;
}
/** True when a section carries any manual adjustment (and so must be stored even in Auto mode). */
export const hasAdjust = (s: SectionAdjustFields) =>
  !!(s.offsetX || s.offsetY || s.offsetX2 || s.offsetY2 || s.subjectX !== undefined || s.subjectX2 !== undefined || s.crop || s.crop2 || s.contentCrop);
/** "12–60% × 0–100%" for a crop. */
export function regionLabel(r: ContentRegion): string {
  const p = (v: number) => Math.round(v * 100);
  return `${p(r.x1)}–${p(r.x2)}% × ${p(r.y1)}–${p(r.y2)}%`;
}
/** The adjustment of a section on its own (no times, no mode, nothing unset), for the project's default framing; undefined when there is none. */
export function adjustOf(s: SectionAdjustFields): SectionAdjustFields | undefined {
  const out: SectionAdjustFields = {};
  for (const k of objectKeys(sectionAdjustShape)) {
    const v = s[k];
    if (v === undefined) continue;
    if (typeof v === "number" && !k.startsWith("subject") && Math.abs(v) < 1e-4) continue;
    Object.assign(out, { [k]: v });
  }
  return Object.keys(out).length ? out : undefined;
}
/**
 * The framing a clip without sections of its own gets from its project: the `reframe` mode (`none`, an original-aspect
 * choice, has no section mode and shows the whole frame) with the `reframeAdjust` nudge or crop on top, as one section
 * over `[start, end]`. Only `auto` with no adjustment is a plain automatic section.
 */
export function projectDefaultSection(
  settings: { reframe?: ReframeMode; reframeAdjust?: SectionAdjustFields | null | undefined },
  start: number,
  end: number,
): LayoutSection {
  const reframe = settings.reframe ?? "auto";
  const mode: SectionMode = reframe === "none" ? "fit" : reframe;
  return { start, end, mode, ...(settings.reframeAdjust ? adjustOf(settings.reframeAdjust) : {}) };
}

/**
 * An image or short video from the library laid over part of the clip (a logo, a sticker, b-roll).
 * Times are absolute source seconds like sections; position and size are fractions of the 9:16 output.
 */
const clipOverlayBase = z.object({
  id: z.string().min(1).max(40).describe("Stable id for this overlay (any short string; keep it when editing)"),
  /** absent = asset (rows stored before text overlays existed) */
  kind: z.enum(["asset", "text"]).optional().describe("asset (default): a library image or video; text: a line of text"),
  assetId: z.string().min(1).max(100).optional().describe("asset: library asset id (search_assets with source library), an image or a video"),
  text: z.string().trim().min(1).max(120).optional().describe("text: the line to show (1-120 chars)"),
  start: z.number().min(0).describe("Shown from this second of the source video"),
  end: z.number().min(0).describe("Hidden after this second of the source video"),
  x: z.number().min(0).max(1).describe("Centre, fraction of the output width (0-1)"),
  y: z.number().min(0).max(1).describe("Centre, fraction of the output height (0-1)"),
  w: z.number().min(0.05).max(1).optional().describe("asset: width, fraction of the output width (0.05-1); the height follows the file. Default 0.3"),
  size: z.number().min(0.02).max(0.12).optional().describe("text: font size as a fraction of the output height (0.02-0.12), default 0.045"),
  color: z
    .string()
    .regex(/^#[0-9a-fA-F]{6}$/)
    .optional()
    .describe("text: colour as #RRGGBB, default white"),
  box: z.boolean().optional().describe("text: dark plate behind the text (default: outlined text, no plate)"),
  // looser than fontFamilySchema on purpose: layers saved before it existed must still parse (clipLayers drops a layer
  // that does not), and render.ts maps any name it cannot use to the caption font before it reaches the ASS line
  font: z.string().trim().min(1).max(60).optional().describe("text: font family from list_fonts; unset = the clip's caption font"),
  opacity: z.number().min(0.1).max(1).optional().describe("0.1-1, default 1"),
  fade: z
    .number()
    .min(0)
    .max(MAX_FADE_SEC)
    .optional()
    .describe(`Fade in when it appears and out when it goes, seconds (0-${MAX_FADE_SEC}, default 0 = appears and goes at once)`),
});
export const clipOverlaySchema = clipOverlayBase.refine((o) => (o.kind === "text" ? !!o.text : !!o.assetId), {
  message: "an asset overlay needs assetId, a text overlay needs text",
});
export type ClipOverlay = z.infer<typeof clipOverlaySchema>;
export const MAX_CLIP_OVERLAYS = 20;

/**
 * Background music under part of a clip: a library audio asset mixed under the speech, ducked while
 * someone talks, faded in and out. Times are absolute source seconds like sections and overlays.
 */
export const clipAudioSchema = z.object({
  id: z.string().min(1).max(40).describe("Stable id for this track (any short string; keep it when editing)"),
  assetId: z
    .string()
    .min(1)
    .max(100)
    .describe("Library audio asset id (search_assets with source library, kind audio); the same asset can be used more than once"),
  start: z.number().min(0).describe("Music starts at this second of the source video"),
  end: z.number().min(0).describe("Music stops after this second of the source video"),
  offset: z.number().min(0).optional().describe("Seconds into the track to start from (default 0)"),
  volume: z.number().min(0).max(1).optional().describe("Music level 0-1 (default 0.6) on a track normalised to -20 LUFS, before ducking"),
  duck: z.boolean().optional().describe("Lower the music while someone speaks (default true)"),
  fade: z.number().min(0).max(5).optional().describe("Fade in and out, seconds (default 0.5)"),
  loop: z.boolean().optional().describe("Repeat the track when it is shorter than the window (default true)"),
});
export type ClipAudio = z.infer<typeof clipAudioSchema>;
export const CLIP_AUDIO_DEFAULTS = { volume: 0.6, duck: true, fade: 0.5, loop: true } as const;
export const MAX_CLIP_AUDIO = 10;
/** Rows written before tracks had ids and could repeat hold one object; read them as a one-track list. */
export function clipAudioList(v: unknown): ClipAudio[] {
  if (Array.isArray(v)) return v.flatMap((x) => (clipAudioSchema.safeParse(x).success ? [clipAudioSchema.parse(x)] : []));
  if (v && typeof v === "object") {
    const one = clipAudioSchema.safeParse({ id: "music", ...(v as Record<string, unknown>) });
    return one.success ? [one.data] : [];
  }
  return [];
}

// ── layers: one list for everything laid over or played under a clip ──────────

/** The sound-effect treatment of an audio layer: one shot at full level, no ducking, no fade, no loop. */
export const SFX_AUDIO_DEFAULTS = { volume: 1, duck: false, fade: 0, loop: false } as const;

/**
 * An image or video from the library laid over part of the clip (a logo, a sticker, b-roll).
 * `loop` repeats a video or animated image inside its window (default: on for GIF / animated WebP,
 * off for videos; the renderer decides from the asset when it is left out).
 */
export const assetLayerSchema = clipOverlayBase.omit({ kind: true, text: true, size: true, color: true, box: true, font: true }).extend({
  kind: z.literal("asset"),
  assetId: z.string().min(1).max(100).describe("Library asset id (search_assets with source library): an image, an animation or a video"),
  loop: z.boolean().optional().describe("Repeat a video / animation while its window is open (default: on for GIF and animated WebP, off for videos)"),
  freeze: z.boolean().optional().describe("Pause the clip while this plays"),
  sound: z.boolean().optional().describe("Play this video's own sound while its window is open (default off)"),
});
/** A line of text drawn with the caption font and plate. */
export const textLayerSchema = clipOverlayBase
  .omit({ kind: true, assetId: true, w: true })
  .extend({ kind: z.literal("text"), text: z.string().trim().min(1).max(120).describe("The line to show (1-120 chars)") });
/** Music or a sound effect under part of the clip (clipAudioSchema with a kind). */
export const audioLayerSchema = clipAudioSchema.extend({ kind: z.literal("audio") });

/**
 * Everything on a clip's Layers lane. Discriminated on `kind`; the shared fields (`id`, `start`, `end`,
 * absolute source seconds) are what the lane, drag, trim, copy/paste and undo work on. Intro / outro are
 * not layers: they sit outside the clip's time range (`clips.bumpers`).
 */
export const clipLayerSchema = z.discriminatedUnion("kind", [assetLayerSchema, textLayerSchema, audioLayerSchema]);
export type ClipLayer = z.infer<typeof clipLayerSchema>;
export type AssetLayer = z.infer<typeof assetLayerSchema>;
export type TextLayer = z.infer<typeof textLayerSchema>;
export type AudioLayer = z.infer<typeof audioLayerSchema>;
export const MAX_CLIP_LAYERS = 30;
/** The shortest clip, seconds (a clip made from a selection, or an edit of its bounds). */
export const MIN_CLIP_SECONDS = 3;
/** The lowest a project's shortest clip (`minClipSeconds`) can be set to, seconds. */
export const SHORTEST_CLIP_FLOOR_SECONDS = 5;
/** The longest clip a user can carve out or stretch to, seconds (10 minutes). */
export const MAX_CLIP_SECONDS = 600;
export const isVisualLayer = (l: ClipLayer): l is AssetLayer | TextLayer => l.kind !== "audio";

/** The shortest freeze window that holds the frame, seconds: a shorter one renders as an ordinary overlay. */
export const MIN_FREEZE_SEC = 0.2;

/**
 * The spans a clip holds its frame for (docs/specs/freeze.md), absolute source seconds, sorted: the windows of its
 * freeze layers clamped to the clip, overlapping ones merged into one, and none that reaches into the cold open
 * (the teaser replays the body's seconds on its own clock). The renderer holds each for its post-cut length
 * (`freezePieces`); the editor preview holds it for its own length.
 */
export function freezeWindows(
  layers: readonly ClipLayer[],
  clip: { startSec: number; endSec: number },
  teaser?: { startSec: number; endSec: number } | null,
): Array<{ start: number; end: number }> {
  const spans = layers
    .filter((l): l is AssetLayer => l.kind === "asset" && !!l.freeze)
    .map((l) => ({ start: Math.max(clip.startSec, l.start), end: Math.min(clip.endSec, l.end) }))
    .filter((w) => w.end - w.start >= 0.05)
    .sort((a, b) => a.start - b.start);
  const merged: Array<{ start: number; end: number }> = [];
  for (const w of spans) {
    const last = merged[merged.length - 1];
    if (last && w.start <= last.end + 0.02) last.end = Math.max(last.end, w.end);
    else merged.push({ ...w });
  }
  return teaser ? merged.filter((w) => w.end <= teaser.startSec + 0.001 || w.start >= teaser.endSec - 0.001) : merged;
}

/**
 * Why a freeze layer pauses nothing in this clip, or null when it holds the frame (the editor's hint under its
 * switch): "short" when its window, merged with any it overlaps, is under MIN_FREEZE_SEC inside the clip, and
 * "cold-open" when that window reaches into the teaser. The render shows both as a plain overlay. This is the
 * preview's rule: at render, jump cuts inside a window can still shorten its hold below the minimum.
 */
export function freezeLayerIdle(
  layer: ClipLayer,
  layers: readonly ClipLayer[],
  clip: { startSec: number; endSec: number },
  teaser?: { startSec: number; endSec: number } | null,
): "short" | "cold-open" | null {
  if (layer.kind !== "asset" || !layer.freeze) return null;
  const holds = (ws: Array<{ start: number; end: number }>) => ws.some((w) => w.end - w.start >= MIN_FREEZE_SEC && layer.start < w.end && layer.end > w.start);
  if (holds(freezeWindows(layers, clip, teaser))) return null;
  return teaser && holds(freezeWindows(layers, clip)) ? "cold-open" : "short";
}

/**
 * A clip's layers whatever generation of row it is: `layers` when the clip has been saved with them,
 * otherwise its `overlays` (asset or text) and `audio` tracks read as layers. Ids are kept; a collision
 * between the two old lists (never seen; they used different prefixes) prefixes the audio id.
 */
export function clipLayers(clip: { layers?: unknown; overlays?: unknown; audio?: unknown }): ClipLayer[] {
  if (Array.isArray(clip.layers)) return clip.layers.flatMap((x) => (clipLayerSchema.safeParse(x).success ? [clipLayerSchema.parse(x)] : []));
  const out: ClipLayer[] = [];
  const overlays = Array.isArray(clip.overlays) ? clip.overlays : [];
  for (const raw of overlays) {
    const r = clipOverlaySchema.safeParse(raw);
    if (!r.success) continue;
    const o = r.data;
    if (overlayKind(o) === "text") {
      const { assetId: _a, w: _w, ...rest } = o;
      out.push({ ...rest, kind: "text", text: o.text! });
    } else {
      const { text: _t, size: _s, color: _c, box: _b, font: _f, ...rest } = o;
      out.push({ ...rest, kind: "asset", assetId: o.assetId! });
    }
  }
  const ids = new Set(out.map((l) => l.id));
  for (const m of clipAudioList(clip.audio)) out.push({ ...m, kind: "audio", id: ids.has(m.id) ? `a:${m.id}` : m.id });
  return out;
}

/** Split layers back into the two legacy lists (for callers that still speak overlays / audio, e.g. older MCP clients). */
export function layersToLegacy(layers: ClipLayer[]): { overlays: ClipOverlay[]; audio: ClipAudio[] } {
  const overlays: ClipOverlay[] = [];
  const audio: ClipAudio[] = [];
  for (const l of layers) {
    if (l.kind === "audio") {
      const { kind: _k, ...rest } = l;
      audio.push(rest);
    } else if (l.kind === "text") overlays.push(l);
    else {
      const { loop: _l, ...rest } = l;
      overlays.push(rest);
    }
  }
  return { overlays, audio };
}

// ── layer templates: a set of layers that fits a clip of any length ──────────

/** Shortest a layer may be: pictures and text 0.1 s, sounds 0.5 s (the lane, the server and templates agree). */
export const layerMinSeconds = (kind: ClipLayer["kind"]): number => (kind === "audio" ? 0.5 : 0.1);
/** A fresh layer id (`ly-xxxx`), the shape the editor, the CLI and templates all use. */
export const newLayerId = (): string => `ly-${Math.random().toString(36).slice(2, 6).padEnd(4, "0")}`;

/**
 * Where a template layer sits on a clip of any length (docs/specs/layer-templates.md). Head and tail keep real
 * seconds: a viewer reads a hook or a call to action at the same speed whether the clip is 15 s or 90 s (After
 * Effects' protected regions, Final Cut's build in / build out). Only "hold" content stretches.
 * - head: `start` / `end` are seconds after the clip starts (a logo pop in the first 3 s: start 0, end 3).
 * - tail: `start` / `end` are seconds before the clip ends, start above end (a CTA in the last 4 s: start 4, end 0).
 * - fill: the whole clip (a watermark, a progress bar, a music bed).
 * - relative: `start` / `end` are fractions 0-1 of the clip length, the window then held between `minSec` / `maxSec`.
 */
export const layerTimingSchema = z
  .discriminatedUnion("mode", [
    z.object({
      mode: z.literal("head"),
      start: z.number().min(0).describe("Seconds after the clip starts"),
      end: z.number().min(0).describe("Seconds after the clip starts (above start)"),
    }),
    z.object({
      mode: z.literal("tail"),
      start: z.number().min(0).describe("Seconds before the clip ends (above end)"),
      end: z.number().min(0).describe("Seconds before the clip ends (0 = the very end)"),
    }),
    z.object({ mode: z.literal("fill") }),
    z.object({
      mode: z.literal("relative"),
      start: z.number().min(0).max(1).describe("Fraction of the clip length (0-1)"),
      end: z.number().min(0).max(1).describe("Fraction of the clip length (0-1, above start)"),
      minSec: z.number().min(0).max(600).optional().describe("Never shorter than this many seconds"),
      maxSec: z.number().min(0).max(600).optional().describe("Never longer than this many seconds"),
    }),
  ])
  .refine((t) => t.mode === "fill" || (t.mode === "tail" ? t.start > t.end : t.end > t.start), {
    message: "the window must have a length: head and relative need end above start, tail needs start above end",
  });
export type LayerTiming = z.infer<typeof layerTimingSchema>;
export const LAYER_TIMING_MODES = ["head", "tail", "fill", "relative"] as const;
export const LAYER_TIMING_LABEL: Record<LayerTiming["mode"], string> = {
  head: "From the start",
  tail: "Before the end",
  fill: "Whole clip",
  relative: "Proportional",
};

const timingField = { timing: layerTimingSchema.describe("Where the layer sits on a clip of any length") };
/** A clip layer without its absolute `start` / `end`, placed by `timing` instead. */
export const templateAssetLayerSchema = assetLayerSchema.omit({ start: true, end: true }).extend(timingField);
export const templateTextLayerSchema = textLayerSchema.omit({ start: true, end: true }).extend(timingField);
export const templateAudioLayerSchema = audioLayerSchema.omit({ start: true, end: true }).extend(timingField);
export const templateLayerSchema = z.discriminatedUnion("kind", [templateAssetLayerSchema, templateTextLayerSchema, templateAudioLayerSchema]);
export type TemplateLayer = z.infer<typeof templateLayerSchema>;
export const layerTemplateNameSchema = z.string().trim().min(1).max(120).describe("Template name (1-120 chars)");
export const layerTemplateLayersSchema = z
  .array(templateLayerSchema)
  .max(MAX_CLIP_LAYERS)
  .describe(`The template's layers, each with a timing (max ${MAX_CLIP_LAYERS})`);
/** Clip lengths the template editor previews at; the default is the middle of the usual short. */
export const TEMPLATE_PREVIEW_SECONDS = [15, 30, 45, 60, 90] as const;
export const DEFAULT_TEMPLATE_PREVIEW_SEC = 30;

const r2 = (n: number) => Number(n.toFixed(2));

/**
 * The window one template layer gets on a clip `len` seconds long, as seconds from the clip start, clamped to the
 * clip; null when there is no room for it (a tail layer on a clip shorter than its lead, a relative window under the
 * minimum length). Overlapping head and tail windows on a very short clip are both kept: overlapping layers are
 * allowed on the lane and the user sees them.
 */
export function templateWindow(timing: LayerTiming, len: number, kind: ClipLayer["kind"]): [number, number] | null {
  let a: number;
  let b: number;
  switch (timing.mode) {
    case "fill":
      a = 0;
      b = len;
      break;
    case "head":
      a = timing.start;
      b = timing.end;
      break;
    case "tail":
      a = len - timing.start;
      b = len - timing.end;
      break;
    case "relative": {
      a = timing.start * len;
      b = timing.end * len;
      const want = b - a;
      const held = Math.min(timing.maxSec ?? Infinity, Math.max(timing.minSec ?? 0, want));
      if (held !== want) {
        const mid = (a + b) / 2;
        a = mid - held / 2;
        b = mid + held / 2;
      }
      break;
    }
  }
  a = Math.max(0, a);
  b = Math.min(len, b);
  return b - a >= layerMinSeconds(kind) - 1e-6 ? [r2(a), r2(b)] : null;
}

/**
 * The template materialised on one clip: every layer that fits gets a fresh id and absolute source seconds; the
 * rest are left out (returned in `skipped` with their template ids). Position, size and sound settings are copied.
 */
export function resolveTemplateLayers(
  layers: TemplateLayer[],
  clip: { startSec: number; endSec: number },
  idOf: (l: TemplateLayer) => string = () => newLayerId(),
): { layers: ClipLayer[]; skipped: string[] } {
  const len = clip.endSec - clip.startSec;
  const out: ClipLayer[] = [];
  const skipped: string[] = [];
  for (const l of layers) {
    const w = templateWindow(l.timing, len, l.kind);
    if (!w) {
      skipped.push(l.id);
      continue;
    }
    const { timing: _t, ...rest } = l;
    out.push({ ...rest, id: idOf(l), start: r2(clip.startSec + w[0]), end: r2(clip.startSec + w[1]) });
  }
  return { layers: out, skipped };
}

/**
 * A template from a clip's layers. A layer that spans the clip fills; one that touches the start is head; one
 * that touches the end is tail; anything else is anchored to the nearer edge with the same length (a sticker
 * three seconds in stays three seconds in), never stretched: proportional is a choice the user makes afterwards.
 */
export function templateFromLayers(layers: ClipLayer[], clip: { startSec: number; endSec: number }): TemplateLayer[] {
  const eps = 0.25;
  const len = clip.endSec - clip.startSec;
  return layers.map((l) => {
    const { start, end, ...rest } = l;
    const a = Math.max(0, start - clip.startSec);
    const b = Math.min(len, end - clip.startSec);
    const atStart = a <= eps;
    const atEnd = len - b <= eps;
    const timing: LayerTiming =
      atStart && atEnd
        ? { mode: "fill" }
        : atStart || (!atEnd && (a + b) / 2 < len / 2)
          ? { mode: "head", start: r2(a), end: r2(b) }
          : { mode: "tail", start: r2(len - a), end: r2(len - b) };
    return { ...rest, timing };
  });
}

/** "First 0–3 s", "Last 4 s", "Whole clip", "20–40% of the clip": the timing as a label. */
export function timingText(t: LayerTiming): string {
  const s = (n: number) => (Number.isInteger(n) ? String(n) : n.toFixed(1));
  switch (t.mode) {
    case "fill":
      return "Whole clip";
    case "head":
      return t.start === 0 ? `First ${s(t.end)} s` : `${s(t.start)}–${s(t.end)} s from the start`;
    case "tail":
      return t.end === 0 ? `Last ${s(t.start)} s` : `${s(t.start)}–${s(t.end)} s before the end`;
    case "relative": {
      const hold = [t.minSec !== undefined ? `at least ${s(t.minSec)} s` : "", t.maxSec !== undefined ? `at most ${s(t.maxSec)} s` : ""]
        .filter(Boolean)
        .join(", ");
      return `${Math.round(t.start * 100)}–${Math.round(t.end * 100)}% of the clip${hold ? ` (${hold})` : ""}`;
    }
  }
}

// ── library assets ───────────────────────────────────────────────────────────

/** Coarse type the renderer and the pickers branch on; the exact format is the asset's `mime`. */
export const ASSET_KINDS = ["video", "image", "audio"] as const;
export type AssetKind = (typeof ASSET_KINDS)[number];
export const assetTagsSchema = z.array(z.string().trim().min(1).max(40)).max(30);

/** Where an imported asset came from and under which license; null for the user's own uploads. */
export const assetProvenanceSchema = z.object({
  provider: z.string().min(1).max(40).describe("reelsaw (the catalog), pexels, pixabay, freesound, iconify, openverse, giphy, klipy, url"),
  externalId: z.string().max(200).optional(),
  /** the colour an Iconify icon was fetched in (hex without #), "" otherwise; part of the shared-row key with provider and externalId */
  variant: z.string().max(20).optional(),
  url: z.url().max(2000).optional().describe("The item's page at the source"),
  license: z.object({ id: z.string().max(40), name: z.string().max(120), url: z.url().max(2000).optional() }).optional(),
  attribution: z.string().max(300).optional().describe("Credit line as the source wants it shown"),
  importedAt: z.string().optional(),
});
export type AssetProvenance = z.infer<typeof assetProvenanceSchema>;

/** Sound effects are short; anything longer is music. The same cutoff treats a short video as a sticker (Giphy GIF-as-mp4, dummy audio included) instead of full-frame b-roll. */
export const SFX_MAX_SEC = 8;

/** The treatment a sound gets when it lands on the lane: a short file is a one-shot effect, a long one is music. */
export const audioLayerDefaultsFor = (asset: { durationSec: number }) => (asset.durationSec <= SFX_MAX_SEC ? SFX_AUDIO_DEFAULTS : CLIP_AUDIO_DEFAULTS);

/**
 * A picture, GIF, or short video is a sticker overlay; a longer video is b-roll.
 * Giphy stores GIFs as mp4 and often attaches a silent AAC track, so "has audio" is not a
 * reliable split — anything under SFX_MAX_SEC sits small and loops, including a dummy track.
 */
export function isStickerAsset(a: { kind: string; mime?: string | null | undefined; hasAudio?: boolean | undefined; durationSec?: number | null | undefined }) {
  if (a.kind === "image" || a.mime === "image/gif" || a.mime === "image/webp") return true;
  if (a.kind !== "video") return false;
  return (a.durationSec ?? 0) < SFX_MAX_SEC;
}

/**
 * The fonts installed in the server image (Dockerfile), for captions, hooks and text overlays; an admin can add more
 * (fonts.ts, `list_fonts`). Served to the editor preview from the server (`/api/fonts/:family`), so what you see is
 * what libass draws. The first is the built-in default caption font (CAPTION_FONT).
 */
export const TEXT_FONTS = [
  { family: "DejaVu Sans", label: "DejaVu Sans (default)" },
  { family: "Liberation Sans", label: "Liberation Sans (Arial-like)" },
  { family: "Roboto", label: "Roboto" },
  { family: "Open Sans", label: "Open Sans" },
  { family: "Lato", label: "Lato" },
  { family: "Inter", label: "Inter" },
  { family: "Bebas Neue", label: "Bebas Neue (condensed caps)" },
  { family: "Liberation Serif", label: "Liberation Serif" },
  { family: "DejaVu Sans Mono", label: "DejaVu Sans Mono" },
] as const;
export type TextFont = (typeof TEXT_FONTS)[number]["family"];
export const textFontSchema = z.enum(TEXT_FONTS.map((f) => f.family) as [TextFont, ...TextFont[]]);

/** A caption line as the last render burned it in, in the rendered video's own seconds (after the intro). */
export interface RenderedCaptionLine {
  start: number;
  end: number;
  words: Array<{ text: string; start: number; end: number }>;
}
/** The captions of the last render, kept for SRT / VTT export so the files match the video exactly. */
export interface RenderedCaptions {
  /** seconds of intro before the body (already added to the line times) */
  introSec: number;
  /** the caption look that was rendered ("none" = no captions were burned in, lines still exported) */
  captions: "karaoke" | "box" | "plain" | "none";
  lines: RenderedCaptionLine[];
  /** the spoken language the lines were grouped for (a code): how SRT / VTT export joins their words */
  language?: string;
}
/** The kind of an overlay, "asset" for rows stored before text overlays existed. */
export const overlayKind = (o: Pick<ClipOverlay, "kind">): "asset" | "text" => o.kind ?? "asset";
export const TEXT_OVERLAY_DEFAULTS = { size: 0.045, color: "#FFFFFF" } as const;
export const ASSET_OVERLAY_DEFAULT_W = 0.3;

/** Placement and loop when an asset is dropped on a clip. Stickers sit small near the top and repeat; b-roll fills the frame and plays once. */
export function assetLayerDefaultsFor(a: {
  kind: string;
  mime?: string | null | undefined;
  hasAudio?: boolean | undefined;
  durationSec?: number | null | undefined;
}) {
  const sticker = isStickerAsset(a);
  const animated = a.kind === "video" || a.mime === "image/gif" || a.mime === "image/webp";
  return {
    y: sticker ? 0.18 : 0.5,
    w: sticker ? ASSET_OVERLAY_DEFAULT_W : 1,
    loop: animated && sticker ? true : undefined,
    windowSec: sticker ? 4 : Math.max(1, a.durationSec || 4),
  };
}

/** What the renderer actually used for each piece of a clip, absolute source seconds. */
export interface DetectedSegment {
  start: number;
  end: number;
  layout: "face" | "split" | "stack" | "fit" | "center" | "none";
  /** true when the user forced this framing */
  manual: boolean;
  reason: string;
  /** median face centre (normalized) for the preview crop */
  cx: number;
  cy: number;
  cx2?: number;
  /** median face height (fraction of source height), for speaker-sized crops */
  size?: number;
  size2?: number;
  cy2?: number;
  /** crop centre over time, ~1 point/s: [absolute seconds, x] (offset already applied) */
  track?: Array<[number, number]>;
  /** manual offsets that were applied (first pane, and the second pane of a split) */
  offsetX?: number;
  offsetY?: number;
  offsetX2?: number;
  offsetY2?: number;
  /** the pane follows the person the user pointed at (subjectX); "fixed" when no face was found there */
  subject?: "followed" | "fixed";
  subject2?: "followed" | "fixed";
  /** the subject x each pane was asked to follow */
  subjectX?: number;
  subjectX2?: number;
  /** second speaker's crop centre over time, like `track` */
  track2?: Array<[number, number]>;
  /** "stack" only: the part of the frame shown on top (absent = the whole frame) */
  content?: ContentRegion;
  /** "stack" only: the speaker is a webcam tile at these bounds, and the bottom pane shows just the tile (`tileCrop`) */
  tile?: ContentRegion;
  /**
   * "fit" only (automatic): the picture is an inset between flat or blurred bars (a phone video in a 16:9 edit), and the
   * output shows just this part of the source: filling the frame when it is 9:16, else at its own shape over a blurred copy
   */
  inset?: ContentRegion;
  /**
   * "center" only (automatic): a shot without a usable face whose crop follows its moving subject (a ship, a car, a product
   * in the hand) along `track`, instead of the frame's centre
   */
  focus?: "subject";
}

/**
 * Per-clip intro/outro choice. A missing key inherits the project's, `null` means none, a string is a
 * library asset id. Stored on the clip, so it survives pipeline re-runs.
 */
export const bumperSecondsSchema = z.number().min(1).max(10).describe("Seconds an image intro/outro shows (1-10); videos keep their own length");
/** How long an image intro/outro is shown unless its card or a use says otherwise. */
export const DEFAULT_IMAGE_BUMPER_SEC = 3;
/** `introSec` / `outroSec` override how long an image shown in that slot lasts (videos keep their own length). */
export const clipBumpersSchema = z.object({
  intro: z.string().min(1).max(100).nullable().optional(),
  introSec: bumperSecondsSchema.optional(),
  outro: z.string().min(1).max(100).nullable().optional(),
  outroSec: bumperSecondsSchema.optional(),
});
export type ClipBumpers = z.infer<typeof clipBumpersSchema>;

/**
 * A layer template's intro / outro (docs/specs/layer-templates.md, "Intro and outro"): the clip shape, where a
 * missing slot means "leave the clip's own choice alone", `null` means "no intro/outro" and a string is a library
 * asset id. Applying the template writes these slots onto `clips.bumpers`, like it writes layers.
 */
const templateSlotSchema = (slot: "intro" | "outro") =>
  z
    .string()
    .min(1)
    .max(100)
    .nullable()
    .optional()
    .describe(`Library video or image id (list_bumpers) for the ${slot}; null = no ${slot}; left out = clips keep their own`);
export const templateBumpersSchema = z
  .object({
    intro: templateSlotSchema("intro"),
    introSec: bumperSecondsSchema.optional(),
    outro: templateSlotSchema("outro"),
    outroSec: bumperSecondsSchema.optional(),
  })
  .describe("Intro / outro the template puts on clips, as each clip's own choice");
export type TemplateBumpers = ClipBumpers;
const BUMPER_SLOTS = ["intro", "outro"] as const;

/** The slots a template sets (an empty or missing value sets none). */
export function templateBumperSlots(t: TemplateBumpers | null | undefined): Array<"intro" | "outro"> {
  return t ? BUMPER_SLOTS.filter((s) => t[s] !== undefined) : [];
}

/**
 * A template's intro / outro written onto a clip's own choice: each slot the template sets replaces the clip's (with
 * its seconds, which only travel with an asset); other slots are untouched. `onlyUnset` fills just the slots the clip
 * has not chosen itself (a clip created while the user already picked one). Null when nothing is left (follow the
 * project for both).
 */
export function mergeTemplateBumpers(
  own: ClipBumpers | null | undefined,
  t: TemplateBumpers | null | undefined,
  opts: { onlyUnset?: boolean } = {},
): ClipBumpers | null {
  const next: ClipBumpers = { ...(own ?? {}) };
  for (const s of templateBumperSlots(t)) {
    if (opts.onlyUnset && own?.[s] !== undefined) continue;
    const v = t![s] as string | null;
    delete next[s];
    delete next[`${s}Sec`];
    next[s] = v;
    const sec = t![`${s}Sec`];
    if (v && sec !== undefined) next[`${s}Sec`] = sec;
  }
  return Object.keys(next).length ? next : null;
}

/** What the last render actually did, for the UI and for debugging (`reelsaw status`). */
export interface ClipDiagnostics {
  renderedAt: string;
  /** characters this render drew that no font on the server has (they burned in as empty boxes); absent = none or unchecked */
  missingGlyphs?: string[];
  /** caption words re-timed by forced alignment */
  captionTiming?: { aligned: number; total: number; medianShiftMs: number; ms: number };
  /**
   * silence trimmed by the pause setting. `keptSound`: gaps without speech that were not quiet (game
   * audio, music) and so were kept; `skipped: "mostly-sound"`: nothing trimmed because the quiet gaps
   * would have removed `wouldRemoveSec`, too much of the clip for pauses
   */
  pauses?: {
    cuts: number;
    removedSec: number;
    maxPause: number;
    keptSound?: number;
    skipped?: "mostly-sound";
    wouldRemoveSec?: number;
    /** the stretches cut, source seconds (renders from before it existed have none) */
    ranges?: Array<{ start: number; end: number }>;
  };
  /** the source range's measured loudness (LUFS, dBTP) and the gain that brought the speech to -14 LUFS */
  loudness?: { inputLufs: number; inputPeak: number; gainDb: number };
  layout: string;
  /** punch-in zooms this render burned in (style `punchIn`), source seconds: the ease in starts at `start`, the ease out ends at `end` */
  punchIns?: Array<{ start: number; end: number; word: string }>;
  cuts: {
    /**
     * `verified: false` (absent in renders from before it existed, meaning verified) = applied at the
     * word timings without a seam check, with `reason`; `manual` = the user's own cut
     */
    applied: Array<{ start: number; end: number; verified?: boolean; reason?: string; manual?: boolean }>;
    skipped: Array<{ start: number; end: number; reason: string }>;
  };
  outDurationSec: number;
  /** intro/outro attached to this render (ids, seconds) and which were skipped, and why */
  bumpers?: { introId?: string; outroId?: string; introSec: number; outroSec: number; skipped?: string[]; fromClip?: Array<"intro" | "outro"> };
  /** overlays composited (and any that were skipped, with reasons) */
  overlays?: { used: number; skipped?: string[] };
  /** the fades and the intro/outro join this render burned in, in seconds after fitting them to the video (absent = none) */
  transitions?: { fadeIn: number; fadeOut: number; join?: BumperTransition; joinSec?: number };
  /** the cold open this render played first (source seconds, its length after cuts and its join); absent = none */
  teaser?: { startSec: number; endSec: number; sec: number; join: TeaserJoin; joinSec: number; source: "picker" | "person"; reason?: TeaserReason };
  renderMs: number;
}

/**
 * How long a clip's video file runs, seconds: its last render's body (after cuts, with freeze holds) plus the cold
 * open and the intro / outro it was rendered with; the source span until it has been rendered. Platform length
 * limits and exports read this, never `endSec - startSec`.
 */
export function renderedSec(clip: {
  startSec: number;
  endSec: number;
  diagnostics?: Pick<ClipDiagnostics, "outDurationSec" | "bumpers" | "teaser"> | null;
}): number {
  const d = clip.diagnostics;
  if (!d) return Math.max(0, clip.endSec - clip.startSec);
  return d.outDurationSec + (d.teaser?.sec ?? 0) + (d.bumpers?.introSec ?? 0) + (d.bumpers?.outroSec ?? 0);
}

/** Rubric the clip was scored on (each 0-10, median over samples); `score` = weighted total ×10. */
export interface ClipScores {
  hook: number;
  flow: number;
  value: number;
  shareability: number;
  /** only when the project has a focus */
  relevance?: number;
  samples: number;
  /** position after the pairwise ranking pass (1 = best), when it ran */
  rank?: number;
}
export const RUBRIC_WEIGHTS = { hook: 0.35, flow: 0.2, value: 0.3, shareability: 0.15 } as const;
export function rubricTotal(s: Pick<ClipScores, "hook" | "flow" | "value" | "shareability" | "relevance">): number {
  const base =
    10 * (RUBRIC_WEIGHTS.hook * s.hook + RUBRIC_WEIGHTS.flow * s.flow + RUBRIC_WEIGHTS.value * s.value + RUBRIC_WEIGHTS.shareability * s.shareability);
  const rel = s.relevance === undefined ? 1 : 0.5 + s.relevance / 20;
  return Math.round(Math.max(0, Math.min(100, base * rel)));
}

export const projectSettingsSchema = styleSchema.extend({
  /** Upper bound on clips. Unset = the AI returns every moment that stands on its own. */
  maxClips: z.number().int().min(1).max(50).optional().describe("Most clips to pick (1-50); unset = every moment that stands on its own"),
  minClipSeconds: z.number().int().min(SHORTEST_CLIP_FLOOR_SECONDS).max(180).describe("Shortest clip, seconds (5-180, default 20)").default(20),
  maxClipSeconds: z.number().int().min(10).max(300).describe("Longest clip, seconds (10-300, default 60; must be above minClipSeconds)").default(60),
  /** Long pauses inside clips: shortened to 0.6 s (natural) / 0.35 s (tight) with jump cuts, or kept. */
  pauses: z.enum(["off", "natural", "tight"]).describe("Long pauses inside clips: natural (cut to 0.6 s, default), tight (0.35 s) or off").default("natural"),
  /** Text burned into the source (captions, logos): "hide" keeps it out of crops and masks the rest. */
  /**
   * Text already in the video: hide = blur detected captions/logos, except in presentations (slide
   * decks, screen shares) where on-screen text is the content; always = blur even then; keep = never.
   */
  sourceText: z
    .enum(["hide", "keep", "always"])
    .describe("Text already in the video: hide (blur captions/logos except in slide decks, default), always (blur even then), keep")
    .default("hide"),
  /** Framing default for every clip. "auto" detects per section; per-section overrides live on the clip. */
  reframe: reframeModeSchema.default("auto"),
  /**
   * Nudge, subject or fixed crop applied with `reframe` to every clip that has no framing sections of its own
   * (`apply_framing` sets both from one clip, for a recording whose layout never changes, such as a slide deck with a
   * webcam tile). A clip's own sections replace it for their time range.
   */
  reframeAdjust: sectionAdjustSchema
    .nullable()
    .optional()
    .describe(
      "Applied with reframe to clips without their own sections: offsetX/Y, offsetX2/Y2, subjectX/X2, crop, crop2, contentCrop as on a clip's section; null = none. apply_framing sets it from one clip",
    ),
  /** @deprecated use captionY */
  captionPosition: captionPositionSchema.optional().describe("Deprecated: use captionY"),
  language: z
    .string()
    .max(10)
    .optional()
    .describe(
      "Spoken language code (e.g. en, from list_languages; an English name is stored as its code), sent to the transcription model when it takes it; unset = detected",
    ),
  /** "Find clips about …": restricts selection to this topic and adds a relevance score. */
  focus: z.string().max(300).optional().describe("Only pick clips about this topic (max 300 chars)"),
  instructions: z.string().max(2000).optional().describe("Free-text guidance for picking and titling clips (max 2000 chars)"),
  /** Names, brands and jargon the transcriber should spell correctly (comma separated). */
  vocabulary: z.string().max(1000).optional().describe("Names, brands and jargon to spell correctly, comma separated (max 1000 chars)"),
  /**
   * Refine-stage toggles. Defaults off (faster, cheaper); turn on for polish. An instance gate that
   * is off (Settings → System → Pipeline, or the matching .env) wins and the step stays skipped
   * even when these are true. Existing transcript flags stay until refine is re-run.
   */
  refineEntities: z.boolean().describe("Fix misheard names after transcription (LLM). On by default; off skips that refine step.").default(true),
  refineDisfluency: z.boolean().describe("Find fillers, repetitions and false starts. Off by default; on runs that refine step.").default(false),
  /** Only used when refineDisfluency is on; rules still run when this is off. */
  disfluencyLlm: z
    .boolean()
    .describe("Model pass on top of rule-based disfluency detection. Off by default (rules only when disfluency is on).")
    .default(false),
  refineScenes: z
    .boolean()
    .describe(
      "Scan the video for on-screen text (burned-in captions, watermarks, slides). On by default; off skips that refine step. Shot cuts are always detected.",
    )
    .default(true),
  /**
   * Intro / outro video (bumper_assets ids) attached to every clip. Snapshotted from the user's
   * defaults when the project is created. Unset = none; null is reserved for "none, although my
   * default has one" (project override, phase 2).
   */
  introAssetId: z.string().max(100).nullable().optional().describe("Library asset id of the intro (search_assets with source library); null = none"),
  outroAssetId: z.string().max(100).nullable().optional().describe("Library asset id of the outro (search_assets with source library); null = none"),
  /** How long an image intro / outro lasts in this project, overriding the library item's own length. */
  introSec: bumperSecondsSchema.optional(),
  outroSec: bumperSecondsSchema.optional(),
  /**
   * Layer template applied to every clip this project creates from now on (analyze picks, manual clips), snapshotted
   * from the user's defaults when the project is created. Existing clips are untouched: apply_layer_template does those.
   * Unset or null = none.
   */
  layerTemplateId: z
    .string()
    .max(100)
    .nullable()
    .optional()
    .describe("Layer template id (list_layer_templates) applied to each new clip of this project; null = none. Existing clips: apply_layer_template"),
  /** Post each new clip to connected social accounts once it renders (docs/SOCIAL.md); null or unset = off. */
  autoPost: autoPostSettingSchema,
  /** Cold open (docs/specs/cold-open.md): whether the picker suggests a teaser per clip, and whether it is applied. */
  coldOpen: coldOpenModeSchema.default("suggest"),
});
export type ProjectSettings = z.infer<typeof projectSettingsSchema>;
export const defaultProjectSettings: ProjectSettings = projectSettingsSchema.parse({});

/**
 * How a clip is framed, before any face detection: the mode its sections fall back to, the adjustment that goes with that
 * mode, the clip's own sections, and where the mode comes from. The renderer and `get_clip` both read it, so what the
 * agent is told is what the render does. A legacy per-clip override wins and takes no project adjustment with it.
 */
export function resolveFraming(
  clip: { layoutOverride?: string | null; layoutSections?: LayoutSection[] | null },
  settings: Pick<ProjectSettings, "reframe"> & { reframeAdjust?: SectionAdjustFields | null | undefined },
): { mode: ReframeMode; adjust: SectionAdjustFields | undefined; sections: LayoutSection[]; from: "clip" | "project" | "default" } {
  const override = reframeModeSchema.safeParse(clip.layoutOverride);
  const mode: ReframeMode = override.success ? override.data : settings.reframe;
  const sections = clip.layoutSections ?? [];
  const projectSets = settings.reframe !== "auto" || !!settings.reframeAdjust;
  return {
    mode,
    adjust: override.success ? undefined : (settings.reframeAdjust ?? undefined),
    sections,
    from: override.success || sections.length ? "clip" : projectSets ? "project" : "default",
  };
}

/**
 * What a user can set once and have applied to every new project (Settings → Project defaults).
 * A subset of ProjectSettings: the things that describe the user's content, not one video.
 */
export const userProjectDefaultsSchema = z
  .object({
    language: z.string().max(10),
    vocabulary: z.string().max(1000),
    instructions: z.string().max(2000),
    focus: z.string().max(300),
    pauses: z.enum(["off", "natural", "tight"]),
    sourceText: z.enum(["hide", "keep", "always"]),
    minClipSeconds: z.number().int().min(SHORTEST_CLIP_FLOOR_SECONDS).max(180),
    maxClipSeconds: z.number().int().min(10).max(300),
    maxClips: z.number().int().min(1).max(50),
    highlightColor: hexColor,
    font: fontFamilySchema,
    wordsPerLine: z.number().int().min(1).max(8),
    uppercase: z.boolean(),
    fadeIn: z.number().min(0).max(MAX_FADE_SEC),
    fadeOut: z.number().min(0).max(MAX_FADE_SEC),
    bumperTransition: bumperTransitionSchema,
    bumperTransitionSec: z.number().min(MIN_TRANSITION_SEC).max(MAX_FADE_SEC),
    coldOpen: coldOpenModeSchema,
    refineEntities: z.boolean(),
    refineDisfluency: z.boolean(),
    disfluencyLlm: z.boolean(),
    refineScenes: z.boolean(),
    /** Intro / outro (bumper_assets ids). Changed only through `bumpers.*`, never by the defaults form. */
    introAssetId: z.string().max(100),
    outroAssetId: z.string().max(100),
    /** Layer template every new project starts with (its new clips get it). */
    layerTemplateId: z.string().max(100),
  })
  .partial(); // no defaults here: an unset field means "use the built-in default"
export type UserProjectDefaults = z.infer<typeof userProjectDefaultsSchema>;

/**
 * A partial ProjectSettings with the defaults stripped: zod's `.partial()` keeps `.default()`,
 * so an unset field would come back as the built-in value and override the user's saved default.
 */
export type ProjectSettingsPatch = Partial<ProjectSettings>;
function withoutDefaults<T = ProjectSettingsPatch>(shape: z.ZodRawShape): z.ZodType<T, T> {
  const out: Record<string, z.ZodType> = {};
  for (const [k, v] of Object.entries(shape)) {
    const def = (v as { def?: { type?: string; innerType?: z.ZodType } }).def;
    out[k] = def?.type === "default" && def.innerType ? def.innerType : (v as z.ZodType);
  }
  return z.object(out).partial() as unknown as z.ZodType<T, T>;
}
export const projectSettingsPatchSchema = withoutDefaults(projectSettingsSchema.shape);
/** Optional settings a project update can reset to their default (unset). */
export const CLEARABLE_SETTINGS = ["maxClips", "focus", "instructions", "language", "vocabulary", "reframeAdjust"] as const;
export type ClearableSetting = (typeof CLEARABLE_SETTINGS)[number];

/**
 * The creator's own key/value pairs on a project (docs/specs/webhooks.md): echoed in every webhook for it so a workflow
 * can match "the project I started" to its result. Never interpreted. At most 20 keys, values up to 500 chars, 1 KB in all.
 */
export const projectMetadataSchema = z
  .record(z.string().regex(/^[A-Za-z0-9_.-]{1,40}$/, "Metadata keys are 1-40 letters, digits, _ . or -"), z.string().max(500))
  .refine((m) => Object.keys(m).length <= 20, "At most 20 metadata keys")
  .refine((m) => JSON.stringify(m).length <= 1024, "Metadata is at most 1 KB");
export type ProjectMetadata = z.infer<typeof projectMetadataSchema>;

export const createProjectInputSchema = z.object({
  title: z.string().min(1).max(200).optional(),
  metadata: projectMetadataSchema.optional(),
  sourceUrl: z.url({ protocol: /^https?$/, message: "Use a link that starts with http:// or https://" }).optional(),
  uploadId: z.string().optional(),
  settings: projectSettingsPatchSchema.optional(),
  /** Settings your project defaults give that this project leaves unset (language: detect; focus: none), as in an update. */
  clear: z.array(z.enum(CLEARABLE_SETTINGS)).max(CLEARABLE_SETTINGS.length).optional(),
  /**
   * Clip only these parts of the video (docs/specs/range-clipping.md): only they are fetched, transcribed, picked from
   * and counted against minutes. Omitted: the whole video.
   */
  ranges: z
    .array(rangeSchema)
    .min(1)
    .max(MAX_RANGES)
    .optional()
    .describe(
      'Only these parts of the video, in source seconds: only they are transcribed, picked from and counted. mode "find" picks moments inside a range, "clip" makes the range one clip. ref is your own id, returned on its clips and their webhooks.',
    ),
  /** Ranges Reelsaw finds for you, added to `ranges`: the video's Most replayed peaks (YouTube's replay heatmap). */
  rangesFrom: z
    .object({ mostReplayed: z.number().int().min(1).max(MAX_RANGES).describe("How many of the hottest Most replayed stretches to clip") })
    .optional()
    .describe("Ranges from the video site's replay heatmap, each an exact clip; refused when the video has none"),
});
export type CreateProjectInput = z.infer<typeof createProjectInputSchema>;

// ---------- Transcript ----------

export const wordSchema = z.object({
  text: z.string(),
  start: z.number(),
  end: z.number(),
});
export type Word = z.infer<typeof wordSchema>;

export const transcriptSegmentSchema = z.object({
  text: z.string(),
  start: z.number(),
  end: z.number(),
});
export type TranscriptSegment = z.infer<typeof transcriptSegmentSchema>;

export const transcriptFlagSchema = z.object({
  id: z.string(),
  /** entity = misheard name; disfluency = filler / repetition / false start to delete; loop = ASR decoder-loop collapse */
  kind: z.enum(["entity", "disfluency", "loop"]).default("entity"),
  /** for disfluencies: which class the detector assigned */
  /** manual = the user marked these words to cut from the transcript */
  subkind: z.enum(["filler", "repetition", "repair", "manual"]).optional(),
  /** index + span into the raw (as-heard) word list */
  wordIndex: z.number().int(),
  span: z.number().int().min(1),
  start: z.number(),
  end: z.number(),
  heard: z.string(),
  /** replacement text; empty string means "delete these words" */
  suggested: z.string(),
  /** user-typed replacement; wins over `suggested` when the flag is accepted */
  replacement: z.string().optional(),
  /** LLM confidence 0-1 that the suggestion is what was actually said */
  confidence: z.number().min(0).max(1),
  /** auto = applied automatically (high confidence); pending = waiting for the user; accepted/rejected = user decision */
  status: z.enum(["auto", "pending", "accepted", "rejected"]),
  /** manual cuts: detector flags this cut replaced, restored (with their decisions) if it is deleted */
  absorbed: z.array(z.record(z.string(), z.unknown())).optional(),
});
export type TranscriptFlag = z.infer<typeof transcriptFlagSchema>;

// ---------- Clip candidates (LLM output) ----------

export const clipCandidateSchema = z.object({
  title: z.string().describe("Short, punchy title for the clip (max 80 chars)"),
  hook: z.string().describe("A 3-8 word on-screen hook line that makes someone stop scrolling"),
  startSec: z.number().describe("Clip start time in seconds, aligned to the start of a sentence"),
  endSec: z.number().describe("Clip end time in seconds, aligned to the end of a sentence"),
  score: z.number().min(0).max(100).describe("Virality score 0-100"),
  reasoning: z.string().describe("One or two sentences on why this moment works as a short"),
  caption: z.string().max(300).default("").describe("Ready-to-post caption for TikTok/Reels/Shorts: 1-2 punchy sentences, no hashtags"),
  hashtags: z.array(z.string()).max(8).describe("Suggested hashtags without the # symbol"),
});
export type ClipCandidate = z.infer<typeof clipCandidateSchema>;

// ---------- Text and values ----------

/** `s` trimmed, cut to at most `max` characters with an ellipsis when it was longer. */
export function truncate(s: string, max: number): string {
  const t = s.trim();
  return t.length > max ? `${t.slice(0, Math.max(0, max - 1)).trimEnd()}…` : t;
}

/** `v` when it is a finite number (a JSON payload field, a query cell), else `fallback`. */
export function finiteNumber(v: unknown, fallback = 0): number {
  return typeof v === "number" && Number.isFinite(v) ? v : fallback;
}

/** A person's first name from anything account-shaped, for "Hi Ada": null for a blank name, or one that is an address. */
export function firstName(person: { name?: string | null }): string | null {
  const n = person.name?.trim() ?? "";
  if (!n || n.includes("@")) return null;
  const first = n.split(/\s+/)[0] ?? "";
  return first.length <= 40 ? first : null;
}

// ---------- Email ----------

/**
 * Topics of optional mail, each with its own switch and unsubscribe link. Mail an account must get
 * (password reset, verification, approval) has no topic. `defaultOn` applies until the account chooses.
 * A default-on promotional topic (`product_updates`) only covers news about Reelsaw itself, and every
 * send carries an unsubscribe link; mail about other products or third parties must be a default-off topic.
 * Product updates are sent out of band (an operator's broadcast) to the accounts that have the topic on.
 */
export const EMAIL_TOPIC_NAMES = ["ready", "retention", "product_updates"] as const;
export type EmailTopic = (typeof EMAIL_TOPIC_NAMES)[number];
/** `label` / `description` are the Settings switch; `stopped` finishes "You will no longer get …" on the unsubscribe page */
export const EMAIL_TOPICS: Record<EmailTopic, { defaultOn: boolean; label: string; description: string; stopped: string }> = {
  ready: {
    defaultOn: true,
    label: "When projects finish while I'm away",
    description: "One note for everything that finished since you last opened Reelsaw.",
    stopped: "an email when your projects finish",
  },
  retention: {
    defaultOn: true,
    label: "Before files are removed",
    description: "A note a few days before the retention policy removes a project's source video, rendered clips or the project itself.",
    stopped: "an email before your files are removed",
  },
  product_updates: {
    defaultOn: true,
    label: "Product updates",
    description: "An occasional email about new Reelsaw features, a few times a year at most.",
    stopped: "product update emails",
  },
};
export const isEmailTopic = (t: string): t is EmailTopic => EMAIL_TOPIC_NAMES.some((n) => n === t);
export type EmailPreferences = Record<EmailTopic, boolean>;
/** each topic's default, for an account that has not chosen */
export const DEFAULT_EMAIL_PREFERENCES: EmailPreferences = {
  ready: EMAIL_TOPICS.ready.defaultOn,
  retention: EMAIL_TOPICS.retention.defaultOn,
  product_updates: EMAIL_TOPICS.product_updates.defaultOn,
};
/** A change to some topics; omitted ones stay. tRPC `me.updateEmailPreferences` and MCP `set_email_preferences`. */
export const emailPreferencesPatchSchema = z.object({
  ready: z.boolean().optional().describe("the note sent when projects finish while you are away: true to get it, false to stop it"),
  retention: z.boolean().optional().describe("the note before retention removes your files: true to get it, false to stop it"),
  product_updates: z.boolean().optional().describe("occasional emails about new Reelsaw features: true to get them, false to stop them"),
});
// every topic has a field in the patch (a new topic that is missing here does not compile)
const _patchCoversTopics: Record<EmailTopic, unknown> = emailPreferencesPatchSchema.shape;
/** where a choice was made; kept on the row as the record of it */
export type EmailPrefSource = "settings" | "mcp" | "cli" | "unsubscribe_link";

// ---------- Events ----------

export const PROJECT_EVENT_TYPES = [
  "project.created",
  /** a run began: the project went from idle (or was created) to working; payload { seq, reason } */
  "run.started",
  "stage.started",
  "stage.progress",
  "stage.completed",
  "stage.failed",
  "clip.created",
  "clip.rendering",
  "clip.done",
  "clip.failed",
  /** a clip job attempt ended without finishing (error, crash, restart) and will be retried */
  "clip.retrying",
  /** a render went back to the queue: its account's plan ceiling, or the cores a busy machine keeps for paid plans (hosted) */
  "clip.capacity_wait",
  /** an intro/outro could not be used; the clip rendered without it */
  "clip.bumper_skipped",
  /** an overlay (logo, sticker, b-roll) could not be used; the clip rendered without it */
  "clip.overlay_skipped",
  /** a cut the user made was applied without a seam check (the audio around it couldn't be matched) */
  "clip.cut_unverified",
  /** the picker suggested a cold open for a clip, or decided against one (docs/specs/cold-open.md) */
  "clip.teaser_suggested",
  /** a clip's cold open no longer fit it (its bounds changed) and was removed */
  "clip.teaser_removed",
  /** a full-quality window of a preview-sized source was fetched for a clip (pipeline/sections.ts) */
  "source.section_fetched",
  /** the full-quality window could not be fetched for good (the video is gone): the clip rendered from the preview copy */
  "clip.preview_source",
  /** a stage did less for the video's language than for English, and says how (apps/server/src/pipeline/language.ts) */
  "language.degraded",
  /** no progress for a long time on a running clip/stage (watchdog) */
  "job.stalled",
  /** retention removed the stored source / rendered clips (rows stay; Retry or re-render brings them back) */
  "source.expired",
  "clips.expired",
  /** the retention policy will remove the project's source, rendered clips or the project itself at `expiresAt` (apps/server/src/retention.ts) */
  "retention.notice",
  /** the account's minutes covered only the start of the video: Reelsaw processes the first `untilSec` seconds (pipeline/ingest.ts) */
  "source.partial",
  /** the rest (or more) of a partly processed video is being processed (extendProject); payload { fromSec, untilSec, durationSec } */
  "project.extended",
  /** soft delete and its undo (projects/service.ts); payload { days } = how long it stays restorable */
  "project.deleted",
  "project.restored",
  /** a clip a re-analyze replaced (or that was deleted) was brought back */
  "clip.restored",
  /** one clip soft-deleted (clips.delete / delete_clip); payload { clipId, index, title, days } */
  "clip.deleted",
  /** title or settings changed without re-running anything (projects.update / update_project); payload { changed } */
  "project.updated",
  /** a transcript was imported from an SRT / VTT file instead of transcribed (importTranscript); payload { format, cues, words } */
  "transcript.imported",
  /** a post of a clip to a connected social account was asked for, now or at a time (social/posts.ts) */
  "clip.post_scheduled",
  /** the platform accepted the post; payload names the platform's post id and URL */
  "clip.posted",
  /** a post failed for good (retries used up, the account needs reconnecting, the platform refused it) */
  "clip.post_failed",
  /** a scheduled or queued post was cancelled (by its owner, or its account was disconnected) */
  "clip.post_cancelled",
  "project.done",
  "project.failed",
] as const;
export type ProjectEventType = (typeof PROJECT_EVENT_TYPES)[number];

/** How long the run took so far, on project.done / project.failed (runFacts). */
const runFactsSchema = {
  runSeq: z.number().int(),
  runReason: z.string().nullable(),
  runSec: z.number().optional(),
  renderSec: z.number().optional(),
};
const clipRef = { clipId: z.string(), index: z.number().int(), title: z.string() };
const skipped = { clipId: z.string(), reason: z.string(), error: z.string().optional() };
/** a post of a clip to one connected account: which post, where, and the account's name as it was then */
const socialPostRef = { clipId: z.string(), postId: z.string(), platform: socialPlatformSchema, accountId: z.string().nullable(), account: z.string() };

/**
 * The payload of every project event. Each names the resources it is about: the project always
 * (`projectId`, filled in by the emit), plus the clips, assets, layers, uploads or jobs it concerns, so
 * a reader or a handler never has to look them up. `u.emit` / `svc.events.emit` take the payload
 * without `projectId` (ProjectEventPayloadArg), so an emit site cannot drift from its shape, and
 * handlers (event-handlers.ts) get it inferred. `satisfies` keeps this in step with
 * PROJECT_EVENT_TYPES: a type without a schema, or a schema without a type, does not compile.
 * stage.completed carries per-stage stats, so it allows extra keys.
 */
const event = <S extends z.ZodRawShape>(shape: S) => z.object({ projectId: z.string(), ...shape });

export const projectEventSchemas = {
  "project.created": event({ title: z.string(), sourceType: z.string().optional() }),
  "run.started": event({ seq: z.number().int(), reason: z.enum(RUN_REASONS) }),
  "stage.started": event({
    /** a pipeline stage, `prepare` (one clip) or `review` (transcript fixes); never a queue name (QUEUE_STAGE) */
    stage: z.enum([...PIPELINE_STAGES, "prepare", "review"]),
    status: z.string().optional(),
    /** render resumed after a restart */
    resumed: z.boolean().optional(),
    /** prepare: one clip */
    clipId: z.string().optional(),
    mode: z.string().optional(),
    /** refine: the steps that will run */
    steps: z.array(z.string()).optional(),
    /** review: transcript edits and how many clips re-render */
    changed: z.number().int().optional(),
    rerendered: z.number().int().optional(),
    retried: z.boolean().optional(),
    /** analyze: a re-pick that keeps the clips the user made or edited */
    repick: z.boolean().optional(),
    kept: z.number().int().optional(),
    replaced: z.number().int().optional(),
    keptClipIds: z.array(z.string()).optional(),
    replacedClipIds: z.array(z.string()).optional(),
  }),
  "stage.progress": event({
    stage: z.string(),
    progress: z.number().optional(),
    message: z.string().optional(),
    clipId: z.string().optional(),
    step: z.string().optional(),
    refine: z.record(z.string(), z.string()).optional(),
    skipped: z.object({ status: z.literal("skipped"), reason: z.string() }).optional(),
  }),
  "stage.completed": z.looseObject({ projectId: z.string(), stage: z.string(), durationSec: z.number().optional() }),
  "stage.failed": event({
    stage: z.string(),
    error: z.string(),
    attempt: z.number().int(),
    max: z.number().int(),
    final: z.boolean().optional(),
    step: z.string().optional(),
    durationSec: z.number().optional(),
  }),
  "clip.created": event(clipRef),
  "clip.rendering": event({ clipId: z.string() }),
  "clip.done": event({
    clipId: z.string(),
    index: z.number().int(),
    renderSec: z.number().optional(),
    rangeId: z.string().optional(),
    ref: z.string().optional(),
  }),
  "clip.failed": event({ clipId: z.string(), error: z.string(), errorKind: z.string().optional(), rangeId: z.string().optional(), ref: z.string().optional() }),
  "clip.retrying": event({ clipId: z.string(), step: z.string(), attempt: z.number().int(), max: z.number().int(), reason: z.string() }),
  "clip.capacity_wait": event({ clipId: z.string(), bound: z.enum(["ceiling", "reserve"]) }),
  /** `both`: joining the intro and outro failed, so the clip went out without either */
  "clip.bumper_skipped": event({ ...skipped, slot: z.enum(["intro", "outro", "both"]), assetIds: z.array(z.string()) }),
  /** the clip's overlay or music layers (`layerIds`) and their library assets that were left out */
  "clip.overlay_skipped": event({ ...skipped, layerIds: z.array(z.string()), assetIds: z.array(z.string()) }),
  "clip.cut_unverified": event({ clipId: z.string(), at: z.number(), reason: z.string() }),
  "clip.teaser_suggested": event({
    clipId: z.string(),
    reason: teaserReasonSchema,
    startSec: z.number().optional(),
    endSec: z.number().optional(),
    applied: z.boolean(),
  }),
  "clip.teaser_removed": event({ clipId: z.string(), startSec: z.number(), endSec: z.number() }),
  "source.section_fetched": event({
    clipId: z.string(),
    start: z.number(),
    end: z.number(),
    bytes: z.number().int(),
    height: z.number().int(),
    /** how the file's first frame was placed on the source clock: matched against the preview's audio, or taken as requested */
    aligned: z.enum(["audio", "nominal"]),
    /** seconds of video that came through the proxy for it (a stitched window reuses stored ones) */
    downloadedSec: z.number().optional(),
    /** clips the window covers when it was stored (nearby clips share one download) */
    clips: z.number().int().optional(),
    /** joined from stored windows and the stretches they missed */
    stitched: z.boolean().optional(),
  }),
  "clip.preview_source": event({ clipId: z.string(), height: z.number().int(), reason: z.string() }),
  /** `stage` is the registry's (captionFont, sentenceBoundaries, …); `reason` the sentence shown; clipId when one clip's render */
  "language.degraded": event({ stage: z.string(), language: z.string(), reason: z.string(), clipId: z.string().optional() }),
  "job.stalled": event({
    status: z.string(),
    idleMinutes: z.number(),
    lastEvent: z.string(),
    liveJobs: z.number().int(),
    jobIds: z.array(z.string()),
    clipIds: z.array(z.string()),
    stage: z.string().optional(),
    done: z.number().nullable().optional(),
    total: z.number().nullable().optional(),
    unitMs: z.number().nullable().optional(),
    lastStepAt: z.string().optional(),
    lastStepName: z.string().optional(),
    ticking: z.boolean().optional(),
    message: z.string(),
    reason: z.string().optional(),
    hint: z.string(),
  }),
  "source.expired": event({ days: z.number() }),
  "source.partial": event({ untilSec: z.number(), durationSec: z.number(), reason: z.enum(["first_video", "minutes"]) }),
  "project.extended": event({ fromSec: z.number(), untilSec: z.number(), durationSec: z.number(), automatic: z.boolean().optional() }),
  "clips.expired": event({ clips: z.number().int(), clipIds: z.array(z.string()), days: z.number() }),
  /** what the policy removes and when (the soonest of the items noticed); `clips` = rendered clips that go (0 = none) */
  "retention.notice": event({ expiresAt: z.string(), source: z.boolean(), clips: z.number().int(), project: z.boolean() }),
  /** `reason: "retention"`: the project was idle for `idleDays` (PROJECT_RETENTION_DAYS) and the retention sweep deleted it */
  "project.deleted": event({ days: z.number(), stopped: z.boolean(), reason: z.literal("retention").optional(), idleDays: z.number().optional() }),
  "project.restored": event({}),
  "clip.restored": event(clipRef),
  "clip.deleted": event({ ...clipRef, days: z.number() }),
  "project.updated": event({ changed: z.array(z.string()), framingCleared: z.number().int().optional() }),
  "clip.post_scheduled": event({ ...socialPostRef, at: z.string().nullable(), auto: z.boolean().optional() }),
  "clip.posted": event({ ...socialPostRef, platformPostId: z.string(), url: z.string().nullable() }),
  /** `uncertain`: the platform may have taken the post before the failure; Reelsaw does not post it again on its own */
  "clip.post_failed": event({ ...socialPostRef, error: z.string(), uncertain: z.boolean().optional() }),
  "clip.post_cancelled": event({ ...socialPostRef, reason: z.string().optional() }),
  "transcript.imported": event({
    uploadId: z.string().optional(),
    format: z.string(),
    cues: z.number().int(),
    words: z.number().int(),
    language: z.string().optional(),
    warnings: z.number().int(),
  }),
  "project.done": event({ clips: z.number().int(), failed: z.number().int(), ...runFactsSchema }),
  "project.failed": event({ stage: z.string(), error: z.string(), errorKind: z.string().optional(), cancelled: z.boolean().optional(), ...runFactsSchema }),
} satisfies { [T in ProjectEventType]: z.ZodType<Record<string, unknown>> };

export type ProjectEventPayload<T extends ProjectEventType> = z.infer<(typeof projectEventSchemas)[T]>;
/** An emit's payload argument: optional only for an event whose payload has no required keys. */
export type ProjectEventPayloadArg<T extends ProjectEventType> =
  {} extends Omit<ProjectEventPayload<T>, "projectId">
    ? [payload?: Omit<ProjectEventPayload<T>, "projectId">]
    : [payload: Omit<ProjectEventPayload<T>, "projectId">];

export interface ProjectEvent {
  id: number;
  projectId: string;
  type: ProjectEventType;
  payload: Record<string, unknown>;
  createdAt: string;
}

/**
 * First message of a project's event stream after the stored history has been replayed (progress ticks
 * never replay). `shown` events were sent out of `total` non-progress events the project has; when more exist,
 * `projects.eventsPage` pages back from `oldestId`.
 */
export interface EventsReplayed {
  type: "events.replayed";
  shown: number;
  total: number;
  oldestId: number | null;
  hasMore: boolean;
}
export const isEventsReplayed = (e: ProjectEvent | EventsReplayed): e is EventsReplayed => e.type === "events.replayed";

// ---------- captions (shared by the ASS renderer and the browser preview) ----------

/** Normalized form used to match emphasis words against transcript words. */
export const emphasisKey = (t: string) => t.toLowerCase().replace(/[^\p{L}\p{N}']+/gu, "");

/**
 * Group clip-relative words into caption lines. Readability rules (subtitle research, adapted for
 * narrow 9:16 frames): at most `maxWords` words and `maxChars` characters (≈ two short lines), at most
 * `maxSeconds` on screen, break after sentence ends and (for 3+ words) after commas, never across a
 * pause longer than 0.8 s. `lang` sets how words join and how wide they are (language-profile.ts): a script
 * written without spaces (Japanese, Thai) joins its words without them, where a word is a short token, so the
 * width of the text and the time decide; full-width characters count double; every script's full stop and comma
 * count (Unicode's Sentence_Terminal and Terminal_Punctuation, not just ". , ?").
 */
export function groupCaptionLines<W extends { text: string; start: number; end: number }>(
  words: W[],
  maxWords = 4,
  maxSeconds = 1.8,
  maxChars = 28,
  lang?: string | null,
): W[][] {
  const gapWidth = wordJoiner(lang).length;
  const wordCap = gapWidth ? maxWords : maxWords * 2;
  const lines: W[][] = [];
  let cur: W[] = [];
  let chars = 0;
  for (const w of words) {
    const first = cur[0];
    const width = textWidth(w.text);
    const tooLong = first && (cur.length >= wordCap || w.end - first.start > maxSeconds || chars + gapWidth + width > maxChars);
    const gap = cur.length && w.start - cur[cur.length - 1]!.end > 0.8;
    if (tooLong || gap) {
      lines.push(cur);
      cur = [];
      chars = 0;
    }
    cur.push(w);
    chars += (chars ? gapWidth : 0) + width;
    if ((endsSentence(w.text) && cur.length >= 2) || (endsClause(w.text) && cur.length >= 3)) {
      lines.push(cur);
      cur = [];
      chars = 0;
    }
  }
  if (cur.length) lines.push(cur);
  return lines;
}

/** Character budget per caption chunk (≈ two short lines), shrinking as the font grows. */
export const captionMaxChars = (size: number) => Math.max(10, Math.min(40, Math.round(28 / size)));

/** Floor for a caption line's display time (1-2 word lines). */
export const MIN_LINE_SECONDS = 0.7;
/** Reading pace: BBC subtitle guidance is about 0.3 s per word, Netflix caps at 20 characters per second. */
export const MIN_SECONDS_PER_WORD = 0.3;
export const MAX_CHARS_PER_SECOND = 20;

/** Minimum time a line of these words must stay up so it can be read: max(floor, words x 0.3 s, chars / 20). */
export function lineMinSeconds(line: Array<{ text?: string }>): number {
  const chars = line.reduce((n, w, i) => n + (w.text?.length ?? 0) + (i ? 1 : 0), 0);
  return Math.max(MIN_LINE_SECONDS, line.length * MIN_SECONDS_PER_WORD, chars / MAX_CHARS_PER_SECOND);
}

/**
 * Display end for line i: hold short lines up to `lineMinSeconds` (reading pace), and never past
 * the next line's start (a line is never delayed or shrunk to make room). Word timestamps often
 * overlap (the last word ends after the next line's first begins), so without the cap two lines are
 * drawn on top of each other at the same position.
 */
export function lineDisplayEnd<W extends { start: number; end: number; text?: string }>(lines: W[][], i: number): number {
  const line = lines[i]!;
  const start = line[0]!.start;
  const end = line[line.length - 1]!.end;
  const next = lines[i + 1]?.[0]?.start ?? Infinity;
  return Math.min(next, Math.max(end, start + lineMinSeconds(line)));
}

/** Words in spoken order with non-decreasing starts and positive durations (captions assume it). */
export function monotonicWords<W extends { start: number; end: number }>(words: W[]): W[] {
  let prev = -Infinity;
  return words.map((w) => {
    const start = Math.max(w.start, prev);
    prev = start;
    return { ...w, start, end: Math.max(w.end, start + 0.05) };
  });
}

/** Caption/hook font sizes as a fraction of frame height (renderer multiplies by output height). */
export const CAPTION_FONT_FRAC = 68 / 1920;
export const HOOK_FONT_FRAC = 60 / 1920;
/** Default max line seconds for a given words-per-line setting. */
export const lineSecondsFor = (wordsPerLine: number) => (wordsPerLine <= 2 ? 1.0 : 1.8);

/**
 * The 9:16 window cut from a source frame: full height and 9:16 wide, or the full width when the
 * source is already narrower. One definition for the renderer's crop and the editor preview.
 */
export function verticalCrop(srcW: number, srcH: number): { w: number; h: number } {
  return { w: Math.min(srcW, (srcH * 9) / 16), h: Math.min(srcH, (srcW * 16) / 9) };
}

/** Padding around detected text boxes before they are blurred, as fractions of source width / height. */
export const OVERLAY_PAD_X = 0.01;
export const OVERLAY_PAD_Y = 0.012;

// ---------- burned-in text + crop geometry (shared by the renderer and the editor preview) ----------

/** Text burned into the source (captions, watermarks), normalized source coordinates. */
/** How text-heavy the source is, from the overlay scan. */
export interface TextProfile {
  /** frames sampled */
  frames: number;
  /** frames that are mostly text: slides, documents, paragraphs of text */
  textHeavy: number;
  /** most of the video is text-heavy: on-screen text is the content, not something to hide */
  presentation: boolean;
}

/** Whether renders blur detected source text, given the project setting and the scan's profile. */
export function masksSourceText(sourceText: "hide" | "keep" | "always" | undefined, profile: TextProfile | null | undefined): boolean {
  if (sourceText === "keep") return false;
  if (sourceText === "always") return true;
  return !profile?.presentation;
}

export interface SourceOverlay {
  x1: number;
  y1: number;
  x2: number;
  y2: number;
  /** caption = changes over time (subtitles); watermark = always there (channel logo, handle) */
  kind: "caption" | "watermark";
  /** fraction of sampled frames showing text here */
  coverage: number;
  /** render-time only: clip-relative [start, end] windows when this text is on screen (absent = always) */
  windows?: Array<[number, number]> | undefined;
  /** render-time only: share of the clip this text is on screen */
  share?: number | undefined;
}

/**
 * Crop window for one speaker in a stacked/split layout, sized to the face instead of the full
 * source height: centres the speaker (a full-height 9:8 crop of a wide shot is ~60% of the frame and
 * cannot centre a face near the edge) and, when `avoid` bands are given, keeps burned-in captions out
 * of the crop. Returns source pixels; x is chosen per point by the caller (`cropX`).
 */
export function speakerCrop(
  srcW: number,
  srcH: number,
  aspect: number,
  face: { cy: number; size: number },
  avoid: Array<{ y1: number; y2: number }> = [],
): { w: number; h: number; y: number } {
  // ~3.2 face-heights tall: head and shoulders, the usual podcast-clip framing
  let h = clamp((face.size || 0.3) * 3.2, 0.42, 1) * srcH;
  let w = h * aspect;
  if (w > srcW) {
    w = srcW;
    h = w / aspect;
  }
  const faceY = face.cy * srcH;
  let y = clamp(faceY - 0.42 * h, 0, srcH - h);
  for (const b of avoid) {
    const b1 = b.y1 * srcH - 2;
    const b2 = b.y2 * srcH + 2;
    if (y + h <= b1 || y >= b2) continue; // no overlap
    if (faceY < b1) {
      // speaker above the band: end the crop just above it (shrink if needed, never below 35% of the source)
      const room = b1 - y;
      if (room >= 0.35 * srcH) h = Math.min(h, room);
      else {
        h = Math.max(0.35 * srcH, Math.min(h, b1));
        y = Math.max(0, b1 - h);
      }
    } else if (faceY > b2) {
      // speaker below: start just under it
      const ny = b2;
      if (srcH - ny >= 0.35 * srcH) {
        y = ny;
        h = Math.min(h, srcH - ny);
      }
    }
    w = h * aspect;
  }
  return { w: Math.round(w), h: Math.round(h), y: Math.round(clamp(y, 0, srcH - h)) };
}

/**
 * The part of the source frame a "stack" shows on top (normalized); the speaker is cropped below.
 * A corner webcam over a screen share shows the whole frame; an app screen or title card beside the
 * speaker is a full-height region on one side; an inset or a top strip are regions too.
 */
export interface ContentRegion {
  x1: number;
  y1: number;
  x2: number;
  y2: number;
}
export const FULL_FRAME: ContentRegion = { x1: 0, y1: 0, x2: 1, y2: 1 };
/** No region, or one covering the whole frame: the classic stack (frame on top, zoomed speaker below). */
export function isFullFrame(c: ContentRegion | undefined | null): boolean {
  return !c || (c.x1 <= 0.01 && c.y1 <= 0.01 && c.x2 >= 0.99 && c.y2 >= 0.99);
}

/**
 * Where the two panes of a split or stack meet, as a fraction of the 9:16 frame height (mirrors
 * `layoutFilter` in render.ts: a split and a content stack are two halves, a full-frame stack is the
 * source letterboxed to the frame width over the speaker). Null for one-pane layouts, and for a seam
 * too close to an edge to carry captions (a portrait source in a stack).
 */
export function layoutSeamY(
  layout: string,
  content: ContentRegion | undefined | null,
  srcW: number,
  srcH: number,
  out: { w: number; h: number } = { w: 1080, h: 1920 },
): number | null {
  if (layout === "split") return 0.5;
  if (layout !== "stack") return null;
  if (!isFullFrame(content)) return 0.5;
  const topH = Math.min(Math.round((out.w * srcH) / srcW / 2) * 2, out.h - 2);
  const y = topH / out.h;
  return y >= 0.15 && y <= 0.85 ? Number(y.toFixed(4)) : null;
}

/** A stretch of the clip and the seam its layout has (null = one pane), on the clock the captions use. */
export interface SeamRun {
  start: number;
  end: number;
  y: number | null;
}
/** Sections shorter than this keep captions at captionY, so the captions don't hop for a moment and back. */
export const CAPTION_SEAM_MIN_SEC = 2.5;

/** Neighbouring runs with the same seam merged (two split sections across a cut are one stretch). */
export function mergeSeamRuns(runs: SeamRun[]): SeamRun[] {
  const out: SeamRun[] = [];
  for (const r of runs.filter((x) => x.end > x.start).sort((a, b) => a.start - b.start)) {
    const last = out.at(-1);
    if (last && last.y === r.y && r.start <= last.end + 0.05) last.end = Math.max(last.end, r.end);
    else out.push({ ...r });
  }
  return out;
}

/**
 * Vertical caption centre for a caption line shown around time `t`: the seam of a split / stack that
 * lasts at least CAPTION_SEAM_MIN_SEC when `captionSeam` is on, else the style's captionY. The
 * renderer and the editor preview both place each line with this, at the line's midpoint.
 */
export function captionYAt(style: Pick<Style, "captionY" | "captionSeam">, runs: SeamRun[], t: number): number {
  if (!style.captionSeam) return style.captionY;
  const run = runs.find((r) => t >= r.start && t < r.end);
  return run?.y != null && run.end - run.start >= CAPTION_SEAM_MIN_SEC ? run.y : style.captionY;
}

/** Which edge a full-height region hugs, or null for any other shape. */
export function contentSide(c: ContentRegion): "left" | "right" | null {
  if (c.y1 > 0.01 || c.y2 < 0.99) return null;
  if (c.x1 <= 0.01 && c.x2 < 0.99) return "left";
  if (c.x2 >= 0.99 && c.x1 > 0.01) return "right";
  return null;
}
/** "Stack" for the whole frame, "Stack · content left 50%" for a region. */
export function contentLabel(c: ContentRegion | undefined | null, tile?: ContentRegion | null): string {
  const cam = tile ? " · webcam" : "";
  if (isFullFrame(c)) return `Stack${cam}`;
  const side = contentSide(c!);
  return `Stack · content ${side ?? "inset"} ${Math.round((c!.x2 - c!.x1) * 100)}%${cam}`;
}

/**
 * The speaker pane of a stack when the speaker is a webcam tile (a picture-in-picture box over a
 * screen share or in a meeting layout): the crop is the tile itself, nothing around it, and the pane
 * shows it at its own aspect over a blurred copy (the way `fit` and a content region are shown).
 * The tile is small, so a crop sized to the face (`speakerCrop`) would reach past it into the slide,
 * the black band or a name plate; a tile a quarter of the frame wide upscaled four times is soft,
 * but it is the speaker only. Source pixels, even sizes, kept inside the frame.
 */
/** `r` moved by (dx, dy) (normalized), as far as it stays inside the frame: a nudge of a tile pane. */
export function shiftRegion(r: ContentRegion, dx: number, dy: number): ContentRegion {
  const r3 = (v: number) => Number(v.toFixed(3));
  const mx = Math.max(-r.x1, Math.min(1 - r.x2, dx));
  const my = Math.max(-r.y1, Math.min(1 - r.y2, dy));
  return { x1: r3(r.x1 + mx), y1: r3(r.y1 + my), x2: r3(r.x2 + mx), y2: r3(r.y2 + my) };
}

export function tileCrop(srcW: number, srcH: number, tile: ContentRegion): { x: number; y: number; w: number; h: number } {
  const even = (v: number) => Math.max(2, Math.floor(v / 2) * 2);
  const x = Math.max(0, Math.floor(tile.x1 * srcW));
  const y = Math.max(0, Math.floor(tile.y1 * srcH));
  const w = even(Math.min(srcW - x, Math.ceil((tile.x2 - tile.x1) * srcW)));
  const h = even(Math.min(srcH - y, Math.ceil((tile.y2 - tile.y1) * srcH)));
  return { x, y, w, h };
}

/**
 * Geometry of a "stack" with a content region: the top half shows only the region, the bottom half
 * the speaker cropped from the part of the frame the region is not on. Source pixels, shared by the
 * renderer and the editor preview. Region bounds come from a probe on a 320 px wide frame (±1% of
 * the width), so both crops keep 1.2% of the width clear of a shared edge.
 */
export function contentStackGeometry(
  srcW: number,
  srcH: number,
  content: ContentRegion,
  face: { cy: number; size: number },
  halfAspect: number,
  avoid: Array<{ y1: number; y2: number }> = [],
): { content: { x: number; y: number; w: number; h: number }; free: { lo: number; hi: number }; zoom: { w: number; h: number; y: number } } {
  const gap = 0.012 * srcW;
  const side = contentSide(content);
  const x = side === "right" ? content.x1 * srcW + gap : side === "left" ? 0 : content.x1 * srcW;
  const w = side === "left" ? content.x2 * srcW - gap - x : content.x2 * srcW - x;
  const free = side === "right" ? { lo: 0, hi: content.x1 * srcW - gap } : side === "left" ? { lo: content.x2 * srcW + gap, hi: srcW } : { lo: 0, hi: srcW };
  let zoom = speakerCrop(srcW, srcH, halfAspect, face, avoid);
  if (zoom.w > free.hi - free.lo) {
    // the speaker's side of the frame is narrower than the usual crop: use all of it
    const zw = free.hi - free.lo;
    const h = Math.min(srcH, zw / halfAspect);
    zoom = { w: zw, h, y: Math.max(0, Math.min(srcH - h, face.cy * srcH - 0.42 * h)) };
  }
  return { content: { x, y: content.y1 * srcH, w, h: (content.y2 - content.y1) * srcH }, free, zoom };
}

/** Left edge of a crop of width `w` centred on normalized x `cx`, kept inside the frame. */
export function cropX(srcW: number, w: number, cx: number) {
  return Math.max(0, Math.min(srcW - w, cx * srcW - w / 2));
}

// ---------- issue reports ----------

/** Report zip format; the importer refuses newer major versions. */
export const REPORT_FORMAT = 1;

export const reportIncludeSchema = z.object({
  /** this project's log lines */
  logs: z.boolean().default(true),
  /** versions, machine resources, queue state, usage and the instance's recent errors */
  system: z.boolean().default(true),
  /**
   * Admin-only: unfinished work, failed jobs, usage and error logs across every account.
   * For problems that are not just the reporter's projects. Off unless the caller is an admin.
   */
  instance: z.boolean().default(false),
  /** thumbnails and the selected clip's rendered video */
  previews: z.boolean().default(true),
  /** every rendered clip */
  allClips: z.boolean().default(false),
  /** the source video file (can be large) */
  source: z.boolean().default(false),
});
export type ReportInclude = z.infer<typeof reportIncludeSchema>;

export const reportClientSchema = z
  .object({
    route: z.string().max(2000),
    userAgent: z.string().max(500),
    viewport: z.string().max(40),
    theme: z.string().max(20),
    errors: z
      .array(z.object({ at: z.string().max(40), kind: z.string().max(40), message: z.string().max(4000), stack: z.string().max(8000).optional() }))
      .max(100),
  })
  .partial();

export const reportRequestSchema = z.object({
  description: z.string().trim().min(3, "Describe what went wrong").max(10000),
  /** clips the report is about (their renders are included with previews) */
  clipIds: z.array(z.string().max(100)).max(50).default([]),
  include: reportIncludeSchema.default({ logs: true, system: true, instance: false, previews: true, allClips: false, source: false }),
  client: reportClientSchema.default({}),
});
export type ReportRequest = z.infer<typeof reportRequestSchema>;

// ---------- Clip boundaries ----------

/**
 * Words a thought cannot end on ("…and you're now so", "…the", "…to"). A pause or a capital letter
 * after one of these is a hesitation or a transcription artefact, not a sentence end. Deliberately
 * small: it only has to stop the common mid-sentence cuts, and a missing word costs a missed
 * extension, never a wrong cut. Lower-case, apostrophes normalised to "'".
 */
export const CONNECTOR_WORDS: ReadonlySet<string> = new Set([
  "and",
  "but",
  "or",
  "so",
  "nor",
  "yet",
  "that",
  "which",
  "who",
  "whose",
  "where",
  "because",
  "if",
  "when",
  "while",
  "as",
  "than",
  "then",
  "although",
  "though",
  "unless",
  "until",
  "since",
  "to",
  "of",
  "the",
  "a",
  "an",
  "with",
  "from",
  "by",
  "my",
  "your",
  "our",
  "their",
  "his",
  "her",
  "its",
  "is",
  "are",
  "was",
  "were",
  "be",
  "been",
  "am",
  "do",
  "does",
  "did",
  "not",
  "i'm",
  "i've",
  "i'll",
  "i'd",
  "you're",
  "you've",
  "you'll",
  "you'd",
  "we're",
  "we've",
  "we'll",
  "they're",
  "they've",
  "they'll",
  "he's",
  "she's",
  "it's",
  "that's",
  "there's",
  "what's",
  "let's",
  "don't",
  "can't",
  "won't",
]);

export * from "./tokens.js";
export * from "./billing.js";
export * from "./new-project.js";
export * from "./quota.js";
export * from "./accounts.js";
export * from "./list-sort.js";
export * from "./captions-format.js";
export * from "./releases.js";
export * from "./decisions.js";
export * from "./format.js";
export * from "./model-id.js";
export * from "./locale.js";
export * from "./partial.js";
export * from "./ranges.js";
export * from "./punch-in.js";
export * from "./teaser.js";
export * from "./layer-surfaces.js";
export * from "./hook-place.js";
export * from "./shape.js";
export * from "./fuzzy.js";
export * from "./fix-pairs.js";
export * from "./attribution.js";
export * from "./languages.js";
export * from "./whisper-languages.js";
export * from "./language-profile.js";
export * from "./social.js";
