/**
 * Cold open (docs/specs/cold-open.md): the planner every surface shares, the quote locator, the vote over samples and
 * the picker's decision. Pure. Run: node --import tsx --test test/teaser.test.ts
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { TEASER, locateQuote, planTeaser, teaserPieces, voteTeaser, type TeaserSample } from "@reelsaw/shared";
import {
  NO_TEASER_ANSWER,
  TeaserCallFailed,
  buildTeaserPrompt,
  decideTeaser,
  teaserAnswers,
  unsavedTeaserAnswers,
  type TeaserAnswer,
} from "../src/pipeline/teaser.js";

/** one word every 0.4 s from `from`, 0.3 s long */
const wordsOf = (text: string, from = 100) =>
  text.split(" ").map((t, i) => ({ text: t, start: Number((from + i * 0.4).toFixed(2)), end: Number((from + i * 0.4 + 0.3).toFixed(2)) }));
const clip = { clipStart: 100, clipEnd: 130 };
const text =
  "so I was sitting there and nobody believed me at all but then the numbers came back and we had made ten million dollars in one week and that changed everything about how we hire people today";
const words = wordsOf(text);

describe("planTeaser", () => {
  it("snaps out to whole words and pads up to the gap", () => {
    const f = planTeaser({ startSec: 108.1, endSec: 110.1 }, { ...clip, words, by: "person" });
    assert.ok(f.ok);
    // 108.1 is inside "made" (108.0-108.3): padded back to the end of "had" (107.9), never into it
    assert.equal(f.startSec, 107.9);
    // 110.1 is inside "in" (110.0-110.3): padded up to the start of "one" (110.4)
    assert.equal(f.endSec, 110.4);
  });
  it("refuses a span outside the clip, without words, or of the wrong length, with a reason", () => {
    assert.deepEqual(planTeaser({ startSec: 95, endSec: 98 }, { ...clip, words, by: "person" }), { ok: false, reason: "outside" });
    assert.deepEqual(planTeaser({ startSec: 105, endSec: 104 }, { ...clip, words, by: "person" }), { ok: false, reason: "order" });
    assert.deepEqual(planTeaser({ startSec: 100.31, endSec: 100.39 }, { ...clip, words, by: "person" }), { ok: false, reason: "no_words" });
    assert.deepEqual(planTeaser({ startSec: 104, endSec: 104.2 }, { ...clip, words, by: "person" }), { ok: false, reason: "too_short" });
    assert.deepEqual(planTeaser({ startSec: 104, endSec: 112 }, { ...clip, words, by: "person" }), { ok: false, reason: "too_long" });
  });
  it("holds the picker to its own rules: shorter, not the opening, a payoff not on the last word", () => {
    assert.deepEqual(planTeaser({ startSec: 104, endSec: 109 }, { ...clip, words, by: "picker" }), { ok: false, reason: "too_long" });
    assert.deepEqual(planTeaser({ startSec: 101, endSec: 103 }, { ...clip, words, by: "picker" }), { ok: false, reason: "opening" });
    const last = words[words.length - 1] ?? { start: 0, end: 0 };
    assert.deepEqual(planTeaser({ startSec: last.end - 2, endSec: last.end }, { ...clip, clipEnd: last.end + 1, words, by: "picker", reason: "payoff" }), {
      ok: false,
      reason: "ending",
    });
    assert.ok(planTeaser({ startSec: 110, endSec: 112 }, { ...clip, words, by: "picker" }).ok);
  });
});

describe("locateQuote", () => {
  it("finds the words whatever the punctuation and case, and numbers as digits", () => {
    const at = locateQuote("We had made TEN million dollars!", words);
    assert.ok(at);
    assert.equal(at.startSec, words[18]?.start);
    assert.equal(at.endSec, words[23]?.end);
  });
  it("takes the later of a phrase said twice, and null when it is not there", () => {
    const twice = wordsOf("it works it works");
    assert.equal(locateQuote("it works", twice)?.startSec, twice[2]?.start);
    assert.equal(locateQuote("words never spoken", words), null);
    assert.equal(locateQuote("   ", words), null);
  });
});

describe("voteTeaser", () => {
  const span = (a: number, b: number) => ({ startSec: a, endSec: b });
  const yes = (a: number, b: number): TeaserSample => ({ use: true, reason: "payoff", span: span(a, b), quote: "q" });
  const no = (reason: TeaserSample["reason"]): TeaserSample => ({ use: false, reason, span: null });
  it("suggests the median span when most samples agree", () => {
    const v = voteTeaser([yes(10, 13), yes(10.2, 13.1), no("punchline")]);
    assert.deepEqual(v.span, span(10.1, 13.05));
    assert.equal(v.reason, "payoff");
    assert.equal(Number(v.agreement.toFixed(2)), 0.67);
  });
  it("goes with the majority that wants the same moment, and suggests nothing when no majority does", () => {
    assert.deepEqual(voteTeaser([yes(10, 13), yes(20, 23), yes(10, 13)]).span, span(10, 13));
    assert.deepEqual(voteTeaser([yes(10, 13), yes(20, 23), yes(30, 33)]), { span: null, reason: "no_peak", agreement: 0 });
    const v = voteTeaser([yes(10, 13), no("punchline"), no("punchline")]);
    assert.equal(v.span, null);
    assert.equal(v.reason, "punchline");
  });
  it("counts a yes whose quote was not found as a no", () => {
    const v = voteTeaser([{ use: true, reason: "payoff", span: null }, yes(10, 13), no("opens_strong")]);
    assert.equal(v.span, null);
  });
});

describe("decideTeaser", () => {
  const tc = { title: "Ten million in a week", hook: "Nobody believed me", words, startSec: 100, endSec: 130 };
  const say = (quote: string): TeaserAnswer => ({ use: true, quote, reason: "result_first" });
  it("suggests a fitted span, and applies it only in auto", () => {
    const answers = [
      say("in one week and that changed everything"),
      say("in one week and that changed everything"),
      { use: false, quote: "", reason: "needs_setup" as const },
    ];
    const s = decideTeaser(answers, tc, "suggest");
    assert.equal(s.suggestion.reason, "result_first");
    assert.ok(s.suggestion.startSec !== undefined && s.suggestion.endSec !== undefined);
    assert.ok(s.suggestion.endSec - s.suggestion.startSec <= TEASER.pickerMaxSec);
    assert.equal(s.teaser, null);
    const a = decideTeaser(answers, tc, "auto");
    assert.deepEqual(a.teaser, { startSec: s.suggestion.startSec, endSec: s.suggestion.endSec, source: "picker" });
  });
  it("suggests nothing for a quote from the opening, or a use answer with a reason against", () => {
    const opening = decideTeaser([say("so I was sitting there and nobody"), say("so I was sitting there and nobody")], tc, "auto");
    assert.equal(opening.suggestion.startSec, undefined);
    assert.equal(opening.teaser, null);
    const mixed = decideTeaser([{ use: true, quote: "in one week and that", reason: "punchline" }], tc, "auto");
    assert.equal(mixed.teaser, null);
    assert.equal(mixed.suggestion.reason, "punchline");
  });
  it("puts the clip's text, its opening and the closed reason lists in the prompt", () => {
    const p = buildTeaserPrompt(tc);
    assert.match(p, /The clip opens with: "so I was sitting/);
    for (const r of ["payoff", "result_first", "punchline", "needs_setup", "opens_strong", "no_peak"]) assert.ok(p.includes(`- ${r}:`), r);
  });
});

describe("teaserPieces", () => {
  it("leaves out the project's cuts inside the cold open", () => {
    assert.deepEqual(teaserPieces({ startSec: 10, endSec: 14 }, [{ start: 11, end: 11.5 }]), [
      { start: 10, end: 11 },
      { start: 11.5, end: 14 },
    ]);
    assert.deepEqual(teaserPieces({ startSec: 10, endSec: 14 }, [{ start: 9, end: 10.05 }]), [{ start: 10.05, end: 14 }]);
  });
});

describe("teaserAnswers", () => {
  it("throws the answers it has when a call failed, so the step is not saved, and unsavedTeaserAnswers hands them on", async () => {
    // no model: every call fails, and each failed sample counts as a no
    const o = { model: { doGenerate: () => Promise.reject(new Error("down")) } as never, telemetry: false };
    const err = await teaserAnswers(o, { title: "t", hook: "h", words, startSec: 100, endSec: 130 }, 2).then(
      () => null,
      (e: unknown) => e,
    );
    assert.ok(err instanceof TeaserCallFailed);
    assert.deepEqual(unsavedTeaserAnswers(err), [NO_TEASER_ANSWER, NO_TEASER_ANSWER]);
    assert.throws(() => unsavedTeaserAnswers(new Error("other")), /other/);
  });
});
