/**
 * The cold open suggestion (docs/specs/cold-open.md): one prompt per clip asks whether opening on a short moment from
 * later in the clip would stop a scrolling viewer, and which words. The model quotes words; `locateQuote` turns them
 * into time and `voteTeaser` keeps a span only when most samples agree on it. Runs for the picks of an analysis and for
 * a clip a person made (prepare), before the clip's first render, so `auto` applies it to that render.
 */
import { z } from "zod";
import {
  TEASER,
  TEASER_SKIP_REASONS,
  TEASER_USE_REASONS,
  locateQuote,
  planTeaser,
  teaserReasonSchema,
  voteTeaser,
  type ColdOpenMode,
  type Teaser,
  type TeaserReason,
  type TeaserSample,
  type TeaserSuggestion,
  type TimedWord,
} from "@reelsaw/shared";
import { extractJson, llmJson, type LlmOpts } from "./select.js";

/** Bump when the teaser prompt changes: saved teaser steps (job_steps) are keyed on it. */
export const TEASER_PROMPT_VERSION = "teaser-4";

export const teaserAnswerSchema = z.object({
  use: z.boolean(),
  // required, not defaulted: a default makes it optional in the JSON schema, and small models then leave it out
  quote: z.string().max(400),
  reason: teaserReasonSchema,
});
export type TeaserAnswer = z.infer<typeof teaserAnswerSchema>;
export const teaserAnswersSchema = z.array(teaserAnswerSchema);

export interface TeaserClip {
  title: string;
  hook: string;
  /** the clip's words as spoken, source seconds */
  words: TimedWord[];
  startSec: number;
  endSec: number;
}

const REASON_LINES: Record<TeaserReason, string> = {
  payoff: "the moment the story or argument pays off, shown without resolving it",
  result_first: "the result or the surprising number, before how it was reached",
  reaction: "a strong reaction (laughing, shock, an outburst) that makes a viewer want the cause",
  bold_claim: "a bold or contrarian claim that the clip then backs up",
  opens_strong: "the clip's first seconds already stop a scrolling viewer",
  punchline: "the best moment is a joke's punchline: showing it first spoils it",
  needs_setup: "the best moment only makes sense after the setup",
  no_peak: "no single short moment stands out",
};

export function buildTeaserPrompt(c: TeaserClip): string {
  const text = c.words.map((w) => w.text).join(" ");
  const head = c.words
    .filter((w) => w.start < c.startSec + TEASER.pickerHeadSec)
    .map((w) => w.text)
    .join(" ");
  return `You edit short-form videos (TikTok, Shorts, Reels). A cold open plays ${TEASER.pickerMinSec}-${TEASER.pickerMaxSec} seconds from later in a clip first, then the clip from its start, so a scrolling viewer sees the best moment in the first second and stays for the setup. It helps some clips and hurts others.

Clip title: "${c.title}"
On-screen hook: "${c.hook}"
The clip opens with: "${head}"
The whole clip:
${text}

Decide whether this clip should open on a cold open.
Say "use": true only with one of these reasons:
${TEASER_USE_REASONS.map((r) => `- ${r}: ${REASON_LINES[r]}`).join("\n")}
Say "use": false with one of these reasons:
${TEASER_SKIP_REASONS.map((r) => `- ${r}: ${REASON_LINES[r]}`).join("\n")}

Rules:
- Tease the outcome, never resolve it: pick the line that makes a viewer ask "how?" or "why?", not the line that answers it.
- The quote must be ${TEASER.quoteMinWords}-${TEASER.quoteMaxWords} consecutive words copied exactly from the clip, from after its opening, and must make sense on its own.
- Say false when the clip's best moment is a joke's punchline or only makes sense after the setup, or when unsure.

Respond with JSON only: {"use":true|false,"quote":"exact words or empty","reason":"one reason from the lists"}`;
}

function salvageAnswer(text: string): TeaserAnswer | null {
  const parsed = extractJson(text);
  const r = Array.isArray(parsed) ? parsed[0] : parsed;
  if (!r || typeof r !== "object") return null;
  const o = r as Record<string, unknown>;
  const reason = teaserReasonSchema.safeParse(o["reason"]);
  if (!reason.success) return null;
  return { use: o["use"] === true || o["use"] === "true", quote: typeof o["quote"] === "string" ? o["quote"] : "", reason: reason.data };
}

/** What a failed call counts as: "no" (a wrong teaser costs more than a missing one). */
export const NO_TEASER_ANSWER: TeaserAnswer = { use: false, quote: "", reason: "no_peak" };

/** One sample; null when the call failed (the picker counts it as `NO_TEASER_ANSWER`, the eval as not run). */
export async function teaserSample(o: LlmOpts, c: TeaserClip, samples: number): Promise<TeaserAnswer | null> {
  const r = await llmJson(o, buildTeaserPrompt(c), teaserAnswerSchema, "teaser", samples > 1 ? 0.7 : 0.2, salvageAnswer).catch((err) => {
    if (o.signal?.aborted) throw err;
    o.log?.warn({ err }, "cold open suggestion failed");
    return null;
  });
  return r;
}

/**
 * Thrown from inside a teaser step when a sample's call failed, so the step is not saved and a retry asks the model
 * again; the caller goes on with `answers`, the failed samples counted as `NO_TEASER_ANSWER` (`unsavedTeaserAnswers`).
 */
export class TeaserCallFailed extends Error {
  constructor(readonly answers: TeaserAnswer[]) {
    super("a cold open suggestion call failed");
  }
}

/** Every sample's answer for a teaser step; throws `TeaserCallFailed` when any call failed (see above). */
export async function teaserAnswers(o: LlmOpts, c: TeaserClip, samples: number): Promise<TeaserAnswer[]> {
  const out: TeaserAnswer[] = [];
  let failed = false;
  for (let k = 0; k < samples; k++) {
    const a = await teaserSample(o, c, samples);
    if (!a) failed = true;
    out.push(a ?? NO_TEASER_ANSWER);
  }
  if (failed) throw new TeaserCallFailed(out);
  return out;
}

/** The `.catch` of a teaser step: the answers of a step whose call failed (not saved), any other error rethrown. */
export function unsavedTeaserAnswers(err: unknown): TeaserAnswer[] {
  if (err instanceof TeaserCallFailed) return err.answers;
  throw err;
}

/**
 * The suggestion from the samples' answers, and the teaser to apply (only in `auto`). Each "use" answer's quote is
 * located in the clip's words; the vote needs a majority on overlapping spans; the result must pass the picker's rules
 * in `planTeaser`, or nothing is suggested.
 */
export function decideTeaser(answers: readonly TeaserAnswer[], c: TeaserClip, mode: ColdOpenMode): { suggestion: TeaserSuggestion; teaser: Teaser | null } {
  const samples: TeaserSample[] = answers.map((a) => {
    const use = a.use && (TEASER_USE_REASONS as readonly string[]).includes(a.reason);
    const inClip = c.words.filter((w) => w.start >= c.startSec - 0.05 && w.end <= c.endSec + 0.05);
    const span = use ? fitQuote(locateQuote(a.quote, inClip), inClip) : null;
    return { use, reason: use ? a.reason : (TEASER_SKIP_REASONS as readonly string[]).includes(a.reason) ? a.reason : "no_peak", span, quote: a.quote };
  });
  const v = voteTeaser(samples);
  const agreement = Number(v.agreement.toFixed(2));
  if (!v.span) return { suggestion: { reason: v.reason, agreement, version: TEASER_PROMPT_VERSION }, teaser: null };
  const fit = planTeaser(v.span, { clipStart: c.startSec, clipEnd: c.endSec, words: c.words, by: "picker", reason: v.reason });
  if (!fit.ok) return { suggestion: { reason: "no_peak", agreement: 0, version: TEASER_PROMPT_VERSION }, teaser: null };
  const suggestion: TeaserSuggestion = {
    startSec: fit.startSec,
    endSec: fit.endSec,
    ...("quote" in v && v.quote ? { quote: v.quote.slice(0, 400) } : {}),
    reason: v.reason,
    agreement,
    version: TEASER_PROMPT_VERSION,
  };
  return { suggestion, teaser: mode === "auto" ? { startSec: fit.startSec, endSec: fit.endSec, source: "picker" } : null };
}

/**
 * A located quote longer than the picker may suggest keeps its first words, up to the last one that ends inside
 * `TEASER.pickerMaxSec`: the start of a line is what makes a viewer stop. A shorter one is left as it is.
 */
function fitQuote(span: { startSec: number; endSec: number } | null, words: readonly TimedWord[]): { startSec: number; endSec: number } | null {
  if (!span || span.endSec - span.startSec <= TEASER.pickerMaxSec - 2 * TEASER.padSec) return span;
  const limit = span.startSec + TEASER.pickerMaxSec - 2 * TEASER.padSec;
  const last = words.filter((w) => w.start >= span.startSec - 0.001 && w.end <= limit).at(-1);
  return last ? { startSec: span.startSec, endSec: last.end } : null;
}

/** The `clip.teaser_suggested` payload for a decision. */
export function teaserEvent(projectId: string, clipId: string, s: TeaserSuggestion, applied: Teaser | null) {
  return {
    projectId,
    clipId,
    reason: s.reason,
    ...(s.startSec !== undefined && s.endSec !== undefined ? { startSec: s.startSec, endSec: s.endSec } : {}),
    applied: applied !== null,
  };
}

/** The clip's words as spoken (source seconds), for the prompt and for locating the quote. */
export function clipWords(words: readonly TimedWord[], startSec: number, endSec: number): TimedWord[] {
  return words.filter((w) => w.end > startSec && w.start < endSec).map((w) => ({ text: w.text, start: w.start, end: w.end }));
}
