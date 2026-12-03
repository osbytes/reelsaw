/**
 * Cold open (docs/specs/cold-open.md): a clip can open on a short span of its own best moment, then a join, then the
 * clip from its start. One planner (`planTeaser`) fits a span for the editor, `update_clip`, the picker and the render,
 * so a span one of them accepts is the span that renders. The picker quotes words; `locateQuote` turns them into time
 * and `voteTeaser` keeps a suggestion only when most samples agree on it.
 */
import { z } from "zod";
import { normalizeToken } from "./tokens.js";

export const TEASER = {
  /** what a person may choose, seconds */
  minSec: 1,
  maxSec: 6,
  /** what the picker may suggest, seconds */
  pickerMinSec: 1.2,
  pickerMaxSec: 4.5,
  /** the picker never suggests a span starting this early in the clip: that is the opening line, not a teaser */
  pickerHeadSec: 8,
  /** padding around the first and last word, at most the gap to the neighbouring word */
  padSec: 0.15,
  /** samples whose spans overlap at least this much agree */
  agreeIou: 0.5,
  /** quote length the prompt asks for */
  quoteMinWords: 4,
  quoteMaxWords: 12,
} as const;

export const TEASER_JOINS = ["cut", "flash", "dip"] as const;
export const teaserJoinSchema = z.enum(TEASER_JOINS).describe("Cold open join");
export type TeaserJoin = z.infer<typeof teaserJoinSchema>;
export const TEASER_JOIN_LABEL: Record<TeaserJoin, string> = { cut: "Cut", flash: "Flash", dip: "Dip to black" };

export const COLD_OPEN_MODES = ["off", "suggest", "auto"] as const;
export const coldOpenModeSchema = z.enum(COLD_OPEN_MODES).describe("Cold open: suggest, auto (applied) or off");
export type ColdOpenMode = z.infer<typeof coldOpenModeSchema>;

/** Why the picker suggested a teaser. */
export const TEASER_USE_REASONS = ["payoff", "result_first", "reaction", "bold_claim"] as const;
/** Why it did not. */
export const TEASER_SKIP_REASONS = ["opens_strong", "punchline", "needs_setup", "no_peak"] as const;
export const teaserReasonSchema = z.enum([...TEASER_USE_REASONS, ...TEASER_SKIP_REASONS]);
export type TeaserReason = z.infer<typeof teaserReasonSchema>;
export const TEASER_REASON_LABEL: Record<TeaserReason, string> = {
  payoff: "the payoff",
  result_first: "the result first",
  reaction: "a reaction",
  bold_claim: "a bold claim",
  opens_strong: "opens strong",
  punchline: "a punchline",
  needs_setup: "needs the setup",
  no_peak: "no single peak",
};

/** The applied teaser: a span of the clip's own source seconds. */
export const teaserSchema = z.object({
  startSec: z.number().min(0),
  endSec: z.number().min(0),
  source: z.enum(["picker", "person"]),
});
export type Teaser = z.infer<typeof teaserSchema>;

/** What the picker suggested, or why it suggested nothing (no span). */
export const teaserSuggestionSchema = z.object({
  startSec: z.number().min(0).optional(),
  endSec: z.number().min(0).optional(),
  quote: z.string().max(400).optional(),
  reason: teaserReasonSchema,
  /** share of samples that agreed (0-1) */
  agreement: z.number().min(0).max(1),
  version: z.string().max(40),
});
export type TeaserSuggestion = z.infer<typeof teaserSuggestionSchema>;

export interface TimedWord {
  text: string;
  start: number;
  end: number;
}

/** Why a span cannot be a cold open (`planTeaser`). */
export type TeaserUnfit = "order" | "outside" | "no_words" | "too_short" | "too_long" | "opening" | "ending";
export type TeaserFit = { ok: true; startSec: number; endSec: number } | { ok: false; reason: TeaserUnfit };

/**
 * Fits a span to the clip: snapped out to the words it touches, padded by up to `TEASER.padSec` (never into a
 * neighbouring word), inside the clip, and of an allowed length. `by: "picker"` adds the picker's rules: shorter
 * bounds, not in the clip's opening, and a payoff that does not end on the clip's last word (it would show the
 * ending and then repeat it). A span that does not fit is refused with the reason, never moved.
 */
export function planTeaser(
  span: { startSec: number; endSec: number },
  o: { clipStart: number; clipEnd: number; words: readonly { start: number; end: number }[]; by: "person" | "picker"; reason?: TeaserReason },
): TeaserFit {
  if (!(span.endSec > span.startSec)) return { ok: false, reason: "order" };
  if (span.startSec < o.clipStart - 0.05 || span.endSec > o.clipEnd + 0.05) return { ok: false, reason: "outside" };
  const words = o.words
    .filter((w) => w.end > o.clipStart && w.start < o.clipEnd)
    .slice()
    .sort((a, b) => a.start - b.start);
  const first = words.findIndex((w) => w.end > span.startSec + 0.01);
  let last = -1;
  for (let i = words.length - 1; i >= 0; i--)
    if ((words[i]?.start ?? Infinity) < span.endSec - 0.01) {
      last = i;
      break;
    }
  const fw = words[first];
  const lw = words[last];
  if (!fw || !lw || last < first) return { ok: false, reason: "no_words" };
  const prevEnd = words[first - 1]?.end ?? o.clipStart;
  const nextStart = words[last + 1]?.start ?? o.clipEnd;
  const startSec = round(Math.max(o.clipStart, prevEnd, fw.start - TEASER.padSec));
  const endSec = round(Math.min(o.clipEnd, nextStart, lw.end + TEASER.padSec));
  const len = endSec - startSec;
  const picker = o.by === "picker";
  const min = picker ? TEASER.pickerMinSec : TEASER.minSec;
  const max = picker ? TEASER.pickerMaxSec : TEASER.maxSec;
  if (len < min - 0.001) return { ok: false, reason: "too_short" };
  if (len > max + 0.001) return { ok: false, reason: "too_long" };
  if (picker && startSec - o.clipStart < TEASER.pickerHeadSec) return { ok: false, reason: "opening" };
  if (picker && o.reason === "payoff" && last === words.length - 1) return { ok: false, reason: "ending" };
  return { ok: true, startSec, endSec };
}

const round = (n: number) => Number(n.toFixed(2));

/**
 * Where a quoted run of words is spoken in `words` (exact after `normalizeToken`, so punctuation and case do not
 * matter). A phrase said twice resolves to the later one: the payoff comes after the setup. Null when not found.
 */
export function locateQuote(quote: string, words: readonly TimedWord[]): { startSec: number; endSec: number } | null {
  const q = quote
    .split(/\s+/)
    .map(normalizeToken)
    .filter((t) => t !== "");
  if (!q.length) return null;
  const w = words.map((x) => normalizeToken(x.text));
  for (let i = w.length - q.length; i >= 0; i--) {
    let k = 0;
    let j = i;
    // a transcript word may be empty after normalising ("—"): skip it inside the run
    while (k < q.length && j < w.length) {
      if (w[j] === "") {
        j++;
        continue;
      }
      if (w[j] !== q[k]) break;
      j++;
      k++;
    }
    const a = words[i];
    const b = words[j - 1];
    if (k === q.length && w[i] !== "" && a && b) return { startSec: a.start, endSec: b.end };
  }
  return null;
}

/** How much two spans overlap: intersection over union, 0-1. */
export const spanIou = (a: { startSec: number; endSec: number }, b: { startSec: number; endSec: number }) => {
  const inter = Math.max(0, Math.min(a.endSec, b.endSec) - Math.max(a.startSec, b.startSec));
  const union = Math.max(a.endSec, b.endSec) - Math.min(a.startSec, b.startSec);
  return union > 0 ? inter / union : 0;
};
const median = (xs: number[]) => {
  const s = [...xs].sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return s.length % 2 ? (s[m] ?? 0) : ((s[m - 1] ?? 0) + (s[m] ?? 0)) / 2;
};

export interface TeaserSample {
  use: boolean;
  reason: TeaserReason;
  /** the located quote; null when the sample said no or its quote was not found */
  span: { startSec: number; endSec: number } | null;
  quote?: string | undefined;
}

/**
 * One suggestion from several samples. A span only when a strict majority of all samples said use, found their quote,
 * and want the same moment: the largest group of spans that each overlap its first member at `TEASER.agreeIou`. The
 * span is that group's median start and end. Otherwise the most common reason against (or `no_peak` when the samples
 * that said use wanted different moments).
 */
export function voteTeaser(
  samples: readonly TeaserSample[],
):
  | { span: { startSec: number; endSec: number }; reason: TeaserReason; quote?: string; agreement: number }
  | { span: null; reason: TeaserReason; agreement: number } {
  const n = samples.length;
  if (!n) return { span: null, reason: "no_peak", agreement: 0 };
  const yes = samples.filter((s): s is TeaserSample & { span: { startSec: number; endSec: number } } => s.use && s.span !== null);
  if (yes.length * 2 > n) {
    const groups = yes.map((a) => yes.filter((b) => spanIou(a.span, b.span) >= TEASER.agreeIou));
    const group = groups.reduce((best, g) => (g.length > best.length ? g : best), [] as typeof yes);
    if (group.length * 2 > n) {
      const span = { startSec: median(group.map((s) => s.span.startSec)), endSec: median(group.map((s) => s.span.endSec)) };
      const reason = mostCommon(group.map((s) => s.reason));
      return { span, reason, ...(group[0]?.quote ? { quote: group[0].quote } : {}), agreement: group.length / n };
    }
    return { span: null, reason: "no_peak", agreement: 0 };
  }
  const no = samples.filter((s) => !s.use || s.span === null);
  const reasons = no.map((s) => (s.use ? ("no_peak" as const) : s.reason));
  return { span: null, reason: mostCommon(reasons), agreement: no.length / n };
}

function mostCommon<T>(xs: readonly T[]): T {
  const counts = new Map<T, number>();
  for (const x of xs) counts.set(x, (counts.get(x) ?? 0) + 1);
  let best = xs[0] as T;
  for (const [k, v] of counts) if (v > (counts.get(best) ?? 0)) best = k;
  return best;
}

/**
 * The cold open of a clip as it plays, for the editor's preview and the render: the teaser's pieces after the
 * project's cuts (source seconds), and its length. A teaser over a cut plays without the cut words, as the clip does.
 */
export function teaserPieces(
  teaser: { startSec: number; endSec: number },
  cuts: readonly { start: number; end: number }[],
): Array<{ start: number; end: number }> {
  let pieces = [{ start: teaser.startSec, end: teaser.endSec }];
  for (const c of cuts) {
    pieces = pieces.flatMap((p) => {
      if (c.end <= p.start || c.start >= p.end) return [p];
      return [...(c.start - p.start >= 0.1 ? [{ start: p.start, end: c.start }] : []), ...(p.end - c.end >= 0.1 ? [{ start: c.end, end: p.end }] : [])];
    });
  }
  return pieces;
}
