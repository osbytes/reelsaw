/**
 * Cold open suggestions (docs/specs/cold-open.md): the real teaser prompt, sampled like the picker samples it, over
 * labelled clips (eval/fixtures/teaser/cases.json). A wrong teaser costs more than a missing one, so the headline
 * numbers are precision on "use" and how often a punchline or a payoff that needs its setup gets one anyway. The spec
 * gates switching the coldOpen default to auto on them.
 */
import fs from "node:fs/promises";
import path from "node:path";
import { locateQuote, type TeaserReason, type TimedWord } from "@reelsaw/shared";
import { decideTeaser, teaserSample, TEASER_PROMPT_VERSION, type TeaserClip } from "../../pipeline/teaser.js";
import type { LlmOpts } from "../../pipeline/select.js";
import { isUnavailable, type CaseResult, type Suite } from "../framework.js";
import { evalAi } from "../asr.js";

interface LabelledCase {
  id: string;
  title: string;
  hook: string;
  text: string;
  label: { use: boolean; reason: TeaserReason; quote?: string };
}

/** Even word timings for a text fixture: 0.35 s a word, so a 4-14 word quote is a 1.4-4.9 s span. */
const timed = (text: string): TimedWord[] =>
  text.split(/\s+/).map((t, i) => ({ text: t, start: Number((i * 0.35).toFixed(2)), end: Number((i * 0.35 + 0.3).toFixed(2)) }));

const iou = (a: { startSec: number; endSec: number }, b: { startSec: number; endSec: number }) => {
  const inter = Math.max(0, Math.min(a.endSec, b.endSec) - Math.max(a.startSec, b.startSec));
  const union = Math.max(a.endSec, b.endSec) - Math.min(a.startSec, b.startSec);
  return union > 0 ? inter / union : 0;
};

export const teaserSuite: Suite = {
  name: "teaser",
  description: "cold open suggestions on labelled clips: precision on use, false positives on punchlines and setups, span overlap",
  needs: ["models"],
  async run(ctx) {
    const file = path.join(ctx.fixtures("teaser"), "cases.json");
    const { cases } = JSON.parse(await fs.readFile(file, "utf8")) as { cases: LabelledCase[] };
    let o: LlmOpts;
    try {
      o = { model: await evalAi(ctx).languageModel(), telemetry: false };
    } catch (err) {
      return [{ id: "(model)", pass: false, skipped: (err as Error).message.slice(0, 120) }];
    }
    const samples = Number(ctx.opt("teaser-samples") ?? 3);
    const model = ctx.config().AI_MODEL;
    const out: CaseResult[] = [];
    for (const c of cases) {
      const words = timed(c.text);
      const tc: TeaserClip = { title: c.title, hook: c.hook, words, startSec: 0, endSec: (words.at(-1)?.end ?? 0) + 0.2 };
      try {
        const answers = [];
        for (let k = 0; k < samples; k++)
          answers.push(
            await ctx.cached(["teaser", TEASER_PROMPT_VERSION, model, tc, samples, k], async () => {
              // a failed call is not an answer: the case is not run, and nothing is cached
              const a = await teaserSample(o, tc, samples);
              if (!a) throw Object.assign(new Error("the model call failed"), { unavailable: true });
              return a;
            }),
          );
        const d = decideTeaser(answers, tc, "auto");
        const predicted = d.teaser !== null;
        const want = c.label.quote ? locateQuote(c.label.quote, words) : null;
        const overlap = d.teaser && want ? Number(iou(d.teaser, want).toFixed(2)) : null;
        const harmful = !c.label.use && predicted && (c.label.reason === "punchline" || c.label.reason === "needs_setup");
        out.push({
          id: c.id,
          // right decision, and on a "use" a moment that overlaps the labelled one (how well: spanIou)
          pass: predicted === c.label.use && (!predicted || (overlap ?? 0) > 0),
          metrics: {
            labelUse: c.label.use,
            labelReason: c.label.reason,
            predictedUse: predicted,
            reason: d.suggestion.reason,
            agreement: d.suggestion.agreement,
            ...(overlap !== null ? { iou: overlap } : {}),
            harmful,
          },
          // every sample's own answer, so a "no" can be told from a quote that was not found or did not fit
          notes: answers.map((x) => (x.use ? `${x.reason} "${x.quote}"` : x.reason)).join(" | "),
        });
      } catch (err) {
        if (isUnavailable(err) || (err as { unavailable?: boolean }).unavailable)
          out.push({ id: c.id, pass: false, skipped: `model unavailable: ${(err as Error).message.slice(0, 100)}` });
        else out.push({ id: c.id, pass: false, notes: (err as Error).message.slice(0, 160) });
      }
    }
    return out;
  },
  summarize(results) {
    const ran = results.filter((r) => !r.skipped);
    const predictedYes = ran.filter((r) => r.metrics?.["predictedUse"] === true);
    const labelYes = ran.filter((r) => r.metrics?.["labelUse"] === true);
    const trueYes = predictedYes.filter((r) => r.metrics?.["labelUse"] === true);
    // the clips a cold open spoils: a punchline, or a payoff that needs its setup
    const risky = ran.filter((r) => ["punchline", "needs_setup"].includes(String(r.metrics?.["labelReason"])));
    const harmful = ran.filter((r) => r.metrics?.["harmful"] === true).length;
    const ious = ran.map((r) => r.metrics?.["iou"]).filter((v): v is number => typeof v === "number");
    const ratio = (a: number, b: number) => Number((b ? a / b : 0).toFixed(2));
    return {
      passRate: { value: ratio(ran.filter((r) => r.pass).length, ran.length), better: "higher" },
      precision: { value: predictedYes.length ? ratio(trueYes.length, predictedYes.length) : 1, better: "higher", tolerance: 0.1 },
      recall: { value: ratio(trueYes.length, labelYes.length), better: "higher", tolerance: 0.15 },
      harmfulRate: { value: ratio(harmful, risky.length), better: "lower", tolerance: 0.1 },
      spanIou: { value: ious.length ? Number((ious.reduce((a, b) => a + b, 0) / ious.length).toFixed(2)) : 0, better: "higher", tolerance: 0.1 },
    };
  },
};
