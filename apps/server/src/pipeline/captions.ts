import {
  CAPTION_FONT_FRAC,
  HOOK_FONT_FRAC,
  frameScale,
  lineSecondsFor,
  captionMaxChars,
  lineDisplayEnd,
  monotonicWords,
  emphasisKey,
  captionYAt,
  languageProfile,
  upperCase,
  wordJoiner,
  type Word,
  type Style,
  type RenderedCaptions,
  type SeamRun,
} from "@reelsaw/shared";

export interface CaptionOptions {
  /** the spoken language (a code; undefined = detected as nothing): how words join, upper-case and line direction */
  language?: string | null | undefined;
  /** burned-in text for accounts whose plan or instance asks for it (quota.ts `watermarkFor`); bottom centre, above the platform UI zone */
  watermark?: string;
  /** the logo is composited above the text (render.ts `watermarkLogo`): the text goes smaller and sits right under it */
  watermarkUnderLogo?: boolean;
  width: number;
  height: number;
  /** captions, hooks and text layers without their own font (fonts.ts `pickFont`: clip, project, instance) */
  font: string;
  /** the watermark's font: the instance caption font, whatever the clip picked; absent = `font` */
  watermarkFont?: string;
  style: Style;
  /** Hook text; omitted or style.showHook=false → no hook. */
  hook?: string;
  /** Key words to colour (matched case/punctuation-insensitively). */
  emphasis?: string[];
  maxLineSeconds?: number;
  /** text overlays (clip overlays of kind "text"), in the body's own seconds; drawn above the captions */
  texts?: TextOverlayEvent[];
  /** split / stack stretches in the body's own seconds: caption lines there sit on the seam (`captionYAt`) */
  seams?: SeamRun[];
  /** the hook's vertical centre, kept off the faces on screen (`hookYAt`); absent = the style's hookY */
  hookY?: number;
}

/** One text overlay as the ASS file draws it: centre position and size as fractions of the frame. */
export interface TextOverlayEvent {
  text: string;
  start: number;
  end: number;
  x: number;
  y: number;
  /** font size as a fraction of the frame height */
  size: number;
  /** #RRGGBB */
  color: string;
  /** dark plate behind the text instead of an outline */
  box: boolean;
  opacity: number;
  /** seconds it fades in and out (ASS `\fad`); absent = appears and goes at once */
  fade?: number;
  /** font family (fonts.ts, already resolved to an available one); absent = the caption font */
  font?: string;
}

/**
 * Where the logo watermark sits (fractions of the 9:16 frame): top-left, just under the platform's
 * top band (TikTok, Shorts and Reels all keep that corner clear; the bottom fifth is their username
 * and description, the right edge their buttons). The text line sits tight under the logo. Shared
 * by the compositor (render.ts) and the caption file.
 */
export const WATERMARK_LOGO = {
  /** centre of the logo */
  x: 0.15,
  y: 0.095,
  /** width as a fraction of the frame width; the file is 900x240 */
  w: 0.18,
  aspect: 900 / 240,
  opacity: 0.95,
  /** text size as a fraction of the frame height */
  textSize: 0.017,
  /** gap between the logo's bottom edge and the text, fraction of the frame height */
  gap: 0.004,
} as const;
/**
 * Where the watermark logo and its text go in a frame of any shape: `WATERMARK_LOGO` is laid out on a 1080x1920 frame,
 * kept the same size and distance from the top-left corner in pixels of the short side (`frameScale`), as fractions of
 * this frame. `textPx` is the text's font size.
 */
export function watermarkPlacement(width: number, height: number) {
  const u = frameScale(width, height);
  const logoW = WATERMARK_LOGO.w * 1080 * u;
  const cx = WATERMARK_LOGO.x * 1080 * u;
  const cy = WATERMARK_LOGO.y * 1920 * u;
  const textPx = WATERMARK_LOGO.textSize * 1920 * u;
  const textY = cy + logoW / WATERMARK_LOGO.aspect / 2 + WATERMARK_LOGO.gap * 1920 * u + textPx / 2;
  return { x: cx / width, y: cy / height, w: logoW / width, textY: textY / height, textPx };
}
/** Centre y of the text line under the logo in a 9:16 frame (logo height = w × 9/16 ÷ aspect of the frame height). */
export const watermarkTextY = () => watermarkPlacement(1080, 1920).textY;

/**
 * The caption lines a render burns in, grouped exactly as `buildAss` groups them, shifted by the
 * intro so the times match the rendered video. Stored on the clip for SRT / VTT export.
 */
export function renderedCaptions(words: Word[], style: Style, introSec: number, maxLineSeconds?: number, language?: string | null): RenderedCaptions {
  const r3 = (n: number) => Number((n + introSec).toFixed(3));
  const lines =
    style.captions === "none"
      ? []
      : groupLines(
          monotonicWords(words),
          style.wordsPerLine,
          maxLineSeconds ?? lineSecondsFor(style.wordsPerLine),
          captionMaxChars(style.captionSize),
          language,
        );
  return {
    introSec: Number(introSec.toFixed(3)),
    ...(language ? { language } : {}),
    captions: style.captions,
    lines: lines.map((line, i) => ({
      start: r3(line[0]!.start),
      end: r3(lineDisplayEnd(lines, i)),
      words: line.map((w) => ({ text: w.text, start: r3(w.start), end: r3(w.end) })),
    })),
  };
}

/** "#RRGGBB" → ASS "&HBBGGRR&" */
export function assColor(hex: string): string {
  const m = /^#?([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})$/i.exec(hex);
  if (!m) return "&H00D7FF&";
  return `&H${m[3]}${m[2]}${m[1]}&`.toUpperCase();
}

function assTime(sec: number): string {
  const s = Math.max(0, sec);
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const r = s % 60;
  return `${h}:${String(m).padStart(2, "0")}:${r.toFixed(2).padStart(5, "0")}`;
}

/**
 * Text as one ASS event field. Every line break (CR, LF, CRLF, NEL, the Unicode separators) becomes libass's \N: a raw
 * CR or LF would end the Dialogue line, and what follows would be read as a new line of the script (another event, a
 * style). Other control characters are dropped, a tab becomes a space; braces (override blocks) and backslashes go too.
 */
export function esc(text: string): string {
  const flat = text
    .replace(/[{}]/g, "")
    .replace(/\\/g, "/")
    .replace(/\r\n|[\r\n\u0085\u2028\u2029]/g, "\\N")
    .replace(/\t/g, " ");
  let out = "";
  for (const ch of flat) {
    const c = ch.charCodeAt(0);
    if (c >= 0x20 && c !== 0x7f) out += ch;
  }
  return out;
}

/** A language for the script's `Language:` header: a well-formed BCP 47 tag, canonicalised, or none. */
export function assLanguage(lang: string | undefined): string | undefined {
  if (!lang || !/^[A-Za-z]{2,3}(-[A-Za-z0-9]{1,8}){0,6}$/.test(lang)) return undefined;
  try {
    return Intl.getCanonicalLocales(lang)[0];
  } catch {
    return undefined;
  }
}

export { groupCaptionLines as groupLines } from "@reelsaw/shared";
import { groupCaptionLines as groupLines } from "@reelsaw/shared";

/** Caption font size in output pixels for a frame of the given height (mirrors the web preview). */
export function captionFontPx(width: number, height: number, size: number) {
  return Math.round(CAPTION_FONT_FRAC * 1920 * frameScale(width, height) * size);
}
export function hookFontPx(width: number, height: number) {
  return Math.round(HOOK_FONT_FRAC * 1920 * frameScale(width, height));
}

/**
 * Build an ASS subtitle file. `words` must already be relative to the clip start.
 * Text blocks are centred on (captionX, captionY) / (hookX, hookY) of the frame via \an5\pos.
 */
export function buildAss(input: Word[], opts: CaptionOptions): string {
  const words = monotonicWords(input);
  const { width, height, font, style } = opts;
  // sizes are pixels of a 1080x1920 frame, scaled by the short side: a square or landscape frame keeps the same text
  const scale = frameScale(width, height);
  const captionSize = captionFontPx(width, height, style.captionSize);
  const hookSize = hookFontPx(width, height);
  const outline = Math.max(2, Math.round(4 * scale));
  const margin = Math.round(1080 * scale * 0.06);
  const mark = watermarkPlacement(width, height);
  const pos = (x: number, y: number) => `{\\an5\\pos(${Math.round(x * width)},${Math.round(y * height)})}`;
  // each line is placed once, at its midpoint, so a line never moves while it is on screen
  const capPosAt = (start: number, end: number) => pos(style.captionX, captionYAt(style, opts.seams ?? [], (start + end) / 2));
  const hookPos = pos(style.hookX, opts.hookY ?? style.hookY);
  const hi = assColor(style.highlightColor);
  // the language's own capitals (Turkish "i" → "İ"); a script without case is drawn as written
  const lang = opts.language ?? undefined;
  const tx = (t: string) => esc(style.uppercase ? upperCase(t, lang) : t);
  const joiner = wordJoiner(lang);
  // libass lays a line out left to right unless the style's Encoding is -1 (base direction from the text): right-to-left
  // scripts need it, or punctuation and numbers land on the wrong side of an Arabic or Hebrew line
  const encoding = lang && languageProfile(lang).direction === "rtl" ? -1 : 1;
  // "box" = opaque box behind the line (BorderStyle 3), the look most clip tools default to
  const captionStyle =
    style.captions === "box"
      ? `Style: Caption,${font},${captionSize},&H00FFFFFF,&H00FFFFFF,&H00000000,&HA0000000,-1,0,0,0,100,100,0,0,3,${Math.round(12 * scale)},0,5,${margin},${margin},0,${encoding}`
      : `Style: Caption,${font},${captionSize},&H00FFFFFF,&H00FFFFFF,&H00000000,&H80000000,-1,0,0,0,100,100,0,0,1,${outline},1,5,${margin},${margin},0,${encoding}`;

  const header = `[Script Info]
ScriptType: v4.00+
PlayResX: ${width}
PlayResY: ${height}
WrapStyle: 0
ScaledBorderAndShadow: yes
${assLanguage(lang) ? `Language: ${assLanguage(lang)}\n` : ""}
[V4+ Styles]
Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding
${captionStyle}
Style: Hook,${font},${hookSize},&H00000000,&H00000000,&H00FFFFFF,&H00FFFFFF,-1,0,0,0,100,100,0,0,3,${Math.round(14 * scale)},0,5,${margin},${margin},0,${encoding}
Style: Watermark,${opts.watermarkFont ?? font},${Math.round(1920 * scale * 0.024)},&H50FFFFFF,&H50FFFFFF,&H70000000,&H70000000,-1,0,0,0,100,100,${Math.round(1.5 * scale)},0,1,${Math.max(1, Math.round(1.5 * scale))},0,5,${margin},${margin},0,${encoding}
Style: Text,${font},${captionSize},&H00FFFFFF,&H00FFFFFF,&H00000000,&H80000000,-1,0,0,0,100,100,0,0,1,${outline},1,5,${margin},${margin},0,${encoding}
Style: TextBox,${font},${captionSize},&H00FFFFFF,&H00FFFFFF,&H00000000,&HA0000000,-1,0,0,0,100,100,0,0,3,${Math.round(12 * scale)},0,5,${margin},${margin},0,${encoding}

[Events]
Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text
`;

  const events: string[] = [];
  const clipEnd = words.length ? words[words.length - 1]!.end : 0;

  // text overlays: above the captions (layer 1), below the watermark; size, colour and alpha per event
  for (const t of opts.texts ?? []) {
    if (t.end - t.start < 0.05) continue;
    const alpha = Math.round((1 - Math.max(0.1, Math.min(1, t.opacity))) * 255);
    const a = alpha ? `\\alpha&H${alpha.toString(16).toUpperCase().padStart(2, "0")}&` : "";
    const fs = Math.max(8, Math.round(t.size * 1920 * scale));
    const fn = t.font && t.font !== font ? `\\fn${esc(t.font).replace(/[\\,]/g, "")}` : "";
    const fadeMs = t.fade ? Math.round(t.fade * 1000) : 0;
    const fad = fadeMs ? `\\fad(${fadeMs},${fadeMs})` : "";
    events.push(
      `Dialogue: 1,${assTime(t.start)},${assTime(t.end)},${t.box ? "TextBox" : "Text"},,0,0,0,,${pos(t.x, t.y)}{${fn}\\fs${fs}\\c${assColor(t.color)}${a}${fad}}${esc(t.text)}`,
    );
  }

  // the whole clip, on its own layer; libass renders it from the ASS file, so no extra ffmpeg filter is needed
  if (opts.watermark) {
    // under the logo: a bit smaller, just below the logo's bottom edge (WATERMARK_LOGO in render.ts)
    const place = opts.watermarkUnderLogo ? `${pos(mark.x, mark.textY)}{\\fs${Math.round(mark.textPx)}}` : pos(0.5, 0.91);
    events.push(`Dialogue: 2,${assTime(0)},${assTime(Math.max(clipEnd, 1) + 3600)},Watermark,,0,0,0,,${place}${esc(opts.watermark)}`);
  }

  if (style.showHook && opts.hook && style.hookSeconds > 0) {
    const end = Math.min(style.hookSeconds, Math.max(clipEnd, style.hookSeconds));
    events.push(`Dialogue: 1,${assTime(0)},${assTime(end)},Hook,,0,0,0,,${hookPos}${esc(upperCase(opts.hook, lang))}`);
  }

  if (style.captions !== "none" && words.length) {
    const lines = groupLines(words, style.wordsPerLine, opts.maxLineSeconds ?? lineSecondsFor(style.wordsPerLine), captionMaxChars(style.captionSize), lang);
    const em = style.emphasis ? new Set((opts.emphasis ?? []).map(emphasisKey).filter(Boolean)) : new Set<string>();
    const emColor = assColor(style.emphasisColor);
    const isEm = (w: Word) => em.has(emphasisKey(w.text));
    // emphasised (not active) word: own colour, slightly larger
    const plainWord = (w: Word) => (isEm(w) ? `{\\c${emColor}\\fscx112\\fscy112}${tx(w.text)}{\\c&HFFFFFF&\\fscx100\\fscy100}` : tx(w.text));
    lines.forEach((line, li) => {
      const start = line[0]!.start;
      const end = lineDisplayEnd(lines, li);
      const capPos = capPosAt(start, end);
      if (style.captions === "plain" || style.captions === "box") {
        events.push(`Dialogue: 0,${assTime(start)},${assTime(end)},Caption,,0,0,0,,${capPos}${line.map(plainWord).join(joiner)}`);
        return;
      }
      // karaoke: one event per word, the active word highlighted and slightly bigger
      for (let i = 0; i < line.length; i++) {
        const w = line[i]!;
        const wStart = i === 0 ? start : w.start;
        const wEnd = i === line.length - 1 ? end : line[i + 1]!.start;
        if (wEnd <= wStart) continue;
        const text = line.map((x, j) => (j === i ? `{\\c${hi}\\fscx112\\fscy112}${tx(x.text)}{\\c&HFFFFFF&\\fscx100\\fscy100}` : plainWord(x))).join(joiner);
        events.push(`Dialogue: 0,${assTime(wStart)},${assTime(wEnd)},Caption,,0,0,0,,${capPos}${text}`);
      }
    });
  }

  return header + events.join("\n") + "\n";
}
