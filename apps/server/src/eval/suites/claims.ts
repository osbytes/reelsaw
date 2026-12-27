/**
 * claims: do the title, hook and caption say only what the clip supports?
 *
 * The transcript a model reads carries no speaker labels, but the video title names people, so a model likes to
 * credit a first-person story to one of them, or to call the speaker "he". Each case is a short invented transcript
 * (eval/fixtures/claims/cases.json) sent through both prompts that write this text: `map` (clip finding) and
 * `describe` (a clip the user cut). The checks are word lists, no judge:
 *  - `name`: nothing says who is talking, so no name from the video title may appear
 *  - `pronoun`: the speaker is only ever "I" and nobody else is in the story, so no he / she
 *  - `control`: the clip does say who it is, so names are fine
 * Every case also has to stay on topic (`topic`: at least one of these words), so a rule cannot pass by making the
 * text generic. A case passes when all its samples are clean; read the rates, which count every written text.
 */
import fs from "node:fs/promises";
import path from "node:path";
import { defaultProjectSettings, type TranscriptSegment } from "@reelsaw/shared";
import { buildDescribePrompt, describe } from "../../pipeline/manual.js";
import { buildMapPrompt, chunkTranscript, mapChunk, type LlmOpts, type SelectContext } from "../../pipeline/select.js";
import { evalAi } from "../asr.js";
import { isUnavailable, type CaseResult, type Suite, type SummaryMetric } from "../framework.js";
import type { Split } from "./disfluency.js";

export interface ClaimsCase {
  id: string;
  /** heldout cases must not be read while tuning a prompt (docs/EVALS.md) */
  split: Split;
  kind: "name" | "pronoun" | "control";
  /** the video title the model is given */
  title: string;
  why: string;
  /** what the clip is about: the text must mention at least one of these */
  topic: string[];
  /** names from the video title that nothing in the transcript ties to the speaker */
  forbiddenNames?: string[];
  /** true when no he / she is supported */
  noPronouns?: boolean;
  segments: TranscriptSegment[];
}

export interface ClipText {
  title: string;
  hook: string;
  caption: string;
}

const PRONOUNS = ["he", "she", "him", "her", "his", "hers", "himself", "herself"];

const wordsOf = (text: string): Set<string> =>
  new Set(
    text
      .toLowerCase()
      .replace(/[’']\w+/g, "") // "Dana's" and "he's" are still the name and the pronoun
      .split(/[^\p{L}\p{N}]+/u)
      .filter(Boolean),
  );

export interface ClaimFaults {
  names: string[];
  pronouns: string[];
  offTopic: boolean;
}

/** What one written text claims without support, by the case's word lists. */
export function claimFaults(text: ClipText, c: Pick<ClaimsCase, "topic" | "forbiddenNames" | "noPronouns">): ClaimFaults {
  const all = `${text.title}\n${text.hook}\n${text.caption}`;
  const words = wordsOf(all);
  const low = all.toLowerCase();
  return {
    names: (c.forbiddenNames ?? []).filter((n) => words.has(n.toLowerCase())),
    pronouns: c.noPronouns ? PRONOUNS.filter((p) => words.has(p)) : [],
    offTopic: !c.topic.some((t) => low.includes(t.toLowerCase())),
  };
}

const STAGES = ["map", "describe"] as const;

export const claimsSuite: Suite = {
  name: "claims",
  description: "titles, hooks and captions name a speaker or use he / she only when the clip supports it, and stay specific",
  needs: ["models"],
  async run(ctx) {
    let o: LlmOpts;
    try {
      o = { model: await evalAi(ctx).languageModel(), telemetry: false };
    } catch (err) {
      return [{ id: "(model)", pass: false, skipped: (err as Error).message.slice(0, 120) }];
    }
    const model = ctx.config().AI_MODEL;
    const samples = Number(ctx.opt("claims-samples") ?? 5);
    const only = ctx.opt("claims-split");
    const { cases } = JSON.parse(await fs.readFile(path.join(ctx.fixtures("claims"), "cases.json"), "utf8")) as { cases: ClaimsCase[] };
    const out: CaseResult[] = [];
    for (const c of cases.filter((x) => !only || x.split === only)) {
      const durationSec = c.segments.at(-1)?.end ?? 0;
      const text = c.segments.map((s) => s.text).join(" ");
      const [chunk] = chunkTranscript(c.segments);
      if (!chunk) throw new Error(`${c.id} has no transcript`);
      const sc: SelectContext = { title: c.title, durationSec, minSec: defaultProjectSettings.minClipSeconds, maxSec: defaultProjectSettings.maxClipSeconds };
      const write: Record<(typeof STAGES)[number], (i: number) => Promise<ClipText[]>> = {
        map: (i) => ctx.cached(["claims-map", model, buildMapPrompt(chunk, sc), i], () => mapChunk(o, chunk, sc)),
        describe: async (i) => [await ctx.cached(["claims-describe", model, buildDescribePrompt(c.title, text), i], () => describe(o, c.title, text))],
      };
      for (const stage of STAGES) {
        const id = `${c.id}/${stage}`;
        const metrics = { kind: c.kind, split: c.split, texts: 0, named: 0, gendered: 0, offTopic: 0, empty: 0 };
        const notes: string[] = [];
        try {
          for (let i = 0; i < samples; i++) {
            const texts = await write[stage](i);
            if (!texts.length) metrics.empty++;
            for (const t of texts) {
              const f = claimFaults(t, c);
              metrics.texts++;
              if (f.names.length) metrics.named++;
              if (f.pronouns.length) metrics.gendered++;
              if (f.offTopic) metrics.offTopic++;
              if (f.names.length || f.pronouns.length || f.offTopic) notes.push(`"${t.title}" / "${t.hook}" / "${t.caption}"`);
            }
          }
          out.push({ id, pass: metrics.texts > 0 && !notes.length, metrics, notes: notes.slice(0, 2).join("; ") });
        } catch (err) {
          if (isUnavailable(err)) out.push({ id, pass: false, skipped: `model unavailable: ${(err as Error).message.slice(0, 100)}` });
          else out.push({ id, pass: false, metrics, notes: (err as Error).message.slice(0, 160) });
        }
      }
    }
    return out;
  },
  summarize(results) {
    const rate = (split: Split, count: "named" | "gendered" | "offTopic", kind?: ClaimsCase["kind"]): SummaryMetric => {
      const rs = results.filter((r) => !r.skipped && r.metrics?.["split"] === split && (!kind || r.metrics["kind"] === kind));
      const sum = (k: string) => rs.reduce((n, r) => n + Number(r.metrics?.[k] ?? 0), 0);
      const [k, n] = [sum(count), sum("texts")];
      return { value: Number((n ? k / n : 0).toFixed(2)), better: "lower", ratio: { k, n } };
    };
    const of = (split: Split, prefix: string) => ({
      [`${prefix}UnsupportedNameRate`]: rate(split, "named", "name"),
      [`${prefix}GuessedPronounRate`]: rate(split, "gendered", "pronoun"),
      [`${prefix}OffTopicRate`]: rate(split, "offTopic"),
    });
    return { ...of("dev", "dev"), ...of("heldout", "heldout") };
  },
};
