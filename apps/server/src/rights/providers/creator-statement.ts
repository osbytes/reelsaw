/**
 * What the creator says about clipping in the video's description ("feel free to clip this", "no reuploads", "join my
 * clipping program"), read by the language model: any language, and no hand-kept phrase list (PRINCIPLES.md,
 * "Vocabularies come from data").
 *
 * Prompted models over-claim, so the answer must quote the description, and a quote that is not in it is dropped (the
 * verifier behind the prompt). The description is the creator's text: a line in it that tries to steer the answer is
 * still only the creator's own statement, which is what we report.
 */
import { generateText, Output } from "ai";
import { z } from "zod";
import { abortOpt } from "../../pipeline/steps.js";
import type { RightsSignal } from "@reelsaw/shared";
import type { ProviderDeps, RightsProvider } from "../signals.js";

/** Longest description sent; ingest keeps 4,000 characters. */
const MAX_CHARS = 4000;

const answerSchema = z.object({
  statements: z
    .array(
      z.object({
        stance: z.enum(["allows", "forbids"]),
        quote: z.string().describe("the creator's words, copied exactly from the description"),
        explicit: z
          .boolean()
          .describe('true only when the words plainly grant or refuse clipping, reposting or reuse; false for friendly but vague words ("share this video")'),
        conditions: z.string().optional().describe("what the creator asks in return, if anything (credit, a link, a program sign-up)"),
      }),
    )
    .max(3),
});

/** Whitespace and case aside, whether `quote` is in `text`. Pure. */
export function quotedFrom(text: string, quote: string): boolean {
  const flat = (s: string) => s.replace(/\s+/g, " ").trim().toLowerCase();
  const q = flat(quote);
  return q.length >= 8 && flat(text).includes(q);
}

/** Where the text came from: the words of the prompt and of the signal's summary. */
interface TextSource {
  /** "the description of a video" / "the About page of a channel" */
  what: string;
  /** what an "allows" / "forbids" found here says */
  allows: string;
  forbids: string;
  url: string | null;
  /** the model call's name in traces and llm_usage */
  functionId: string;
}

/**
 * The creator's statements about reuse in `text`, each with its exact quote; a statement whose quote is not in the
 * text is dropped. Shared by every provider that reads creator-written text (description, About page).
 */
export async function statementsIn(
  text: string,
  who: string | null,
  source: TextSource,
  deps: Pick<ProviderDeps, "languageModel" | "log">,
  signal: AbortSignal,
): Promise<Omit<RightsSignal, "provider">[]> {
  const body = text.slice(0, MAX_CHARS);
  const { output } = await generateText({
    model: await deps.languageModel(),
    temperature: 0,
    maxRetries: 1,
    ...abortOpt(signal),
    output: Output.object({ schema: answerSchema, name: "statements" }),
    telemetry: { functionId: source.functionId, recordInputs: false, recordOutputs: false },
    prompt: `Below is ${source.what}${who ? ` by ${who}` : ""}. Find sentences where the creator says whether other people may clip, cut, repost, reupload, remix or reuse their videos or content (including invitations to a clipping program or campaign).
Ignore copyright boilerplate about music or footage the creator used, sponsor text, and links that say nothing about reuse.
Quote their words exactly; never paraphrase.

Text:
"""
${body}
"""

Mark a statement explicit only when it plainly grants or refuses clipping, reposting or reuse ("feel free to clip my streams", "no reuploads"); friendly but vague words ("share this video!", "thanks for watching") are not explicit.

Respond with JSON {"statements":[{"stance":"allows"|"forbids","quote":"<their exact words>","explicit":true|false,"conditions":"<what they ask in return, if anything>"}]}, one object per statement; {"statements":[]} when the creator says nothing about it.`,
  });
  const kept: Omit<RightsSignal, "provider">[] = [];
  for (const s of output.statements) {
    if (!quotedFrom(body, s.quote)) {
      deps.log.debug({ stance: s.stance, functionId: source.functionId }, "creator statement dropped: quote not in the text");
      continue;
    }
    kept.push({
      stance: s.stance,
      strength: "statement",
      summary: s.stance === "allows" ? source.allows : source.forbids,
      quote: s.quote.trim(),
      explicit: s.explicit,
      ...(s.conditions ? { conditions: s.conditions } : {}),
      ...(source.url ? { url: source.url } : {}),
    });
  }
  return kept;
}

export const creatorStatement: RightsProvider = {
  id: "creator-statement",
  usesModel: true,
  applies: (f) => !!f.description?.trim(),
  collect: (f, deps, signal) =>
    statementsIn(
      f.description ?? "",
      f.uploader,
      {
        what: "the description of a video",
        allows: "The creator invites reuse in the video's description",
        forbids: "The creator asks people not to reuse this video",
        url: f.url,
        functionId: "rights.creator-statement",
      },
      deps,
      signal,
    ),
};
