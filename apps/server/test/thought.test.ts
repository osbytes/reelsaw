/** A clip ends on a complete thought and starts at the start of one. */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import type { Word } from "@reelsaw/shared";
import { finishThought, sentenceEndAfter, sentenceRules, isConnector } from "../src/pipeline/thought.js";

/** "text@gap" tokens: each word is 0.4 s long, `gap` seconds of silence follows it (default 0.05). */
function words(spec: string): Word[] {
  let t = 0;
  return spec.split(/\s+/).map((tok) => {
    const [text, gap] = tok.split("@");
    const w = { text: text!, start: t, end: t + 0.4 };
    t = w.end + (gap === undefined ? 0.05 : Number(gap));
    return w;
  });
}
const limits = { minSec: 2, maxSec: 30 };
const text = (ws: Word[], a: number, b: number) =>
  ws
    .filter((w) => (w.start + w.end) / 2 > a && (w.start + w.end) / 2 < b)
    .map((w) => w.text)
    .join(" ");

describe("sentenceEndAfter", () => {
  it("punctuation always ends a sentence, even before a lower-case word", () => {
    const ws = words("we left. then it rained");
    assert.equal(sentenceEndAfter(ws, 1), "punctuation");
  });
  it("a pause ends it, a pause after a connector does not", () => {
    const ws = words("it was fine@0.8 and then the@0.9 end");
    assert.equal(sentenceEndAfter(ws, 2), "pause");
    assert.equal(sentenceEndAfter(ws, 5), undefined);
  });
  it("a capital after a gap ends it when there is no punctuation; names and 'I' do not", () => {
    const ws = words("grow into@0.1 And this is it told Alex and I know");
    assert.equal(sentenceEndAfter(ws, 1), "capital");
    assert.equal(sentenceEndAfter(ws, 6), undefined); // "told | Alex": no gap, a name
    assert.equal(sentenceEndAfter(ws, 8), undefined); // "and | I"
  });
  it("lower-case continuation with no pause is inside the sentence", () => {
    assert.equal(sentenceEndAfter(words("different that you can"), 0), undefined);
  });
  it("connectors, with apostrophe variants", () => {
    assert.ok(isConnector("so") && isConnector("And,") && isConnector("You’re") && isConnector("the"));
    assert.ok(!isConnector("different"));
  });
});

describe("finishThought: end", () => {
  // 20 words ≈ 9 s; the clip ends after "so" (word 7), the sentence ends at "friends" (word 14)
  const ws = words("Growing up you change and you're now so different that you can no longer resonate with friends@0.7 And later it ends@1");
  it("extends forward to the next sentence end within budget", () => {
    const r = finishThought(ws, 0, ws[7]!.end, limits);
    assert.equal(text(ws, r.start, r.end).split(" ").at(-1), "friends");
    assert.equal(r.changes[0]!.action, "extend");
    assert.equal(r.changes[0]!.reason, "pause");
  });
  it("does not extend past maxExtendSec; pulls back when that keeps 70% of the clip", () => {
    const long = words("Sentence one runs for quite a while before it ends right here@0.7 then two goes on a bit more");
    const end = long[14]!.end;
    const r = finishThought(long, 0, end, { minSec: 2, maxSec: 30, maxExtendSec: 0.5 });
    assert.equal(r.changes[0]!.action, "pull-back");
    assert.equal(text(long, r.start, r.end).split(" ").at(-1), "here");
  });
  it("pulls back when extending would exceed the max length", () => {
    const w = words("One full thought here@0.7 and now we go on and on so different that it keeps going@0.7 Later it ends@1");
    const r = finishThought(w, 0, w[11]!.end, { minSec: 1, maxSec: 6, maxExtendSec: 20, keepFraction: 0.2 });
    assert.equal(r.changes[0]!.action, "pull-back");
    assert.equal(text(w, r.start, r.end).split(" ").at(-1), "here");
  });
  it("leaves the end alone when nothing is near, and says why", () => {
    const mono = words(Array.from({ length: 40 }, (_, i) => (i % 2 ? "on" : "and")).join(" "));
    const r = finishThought(mono, 0, mono[9]!.end, { minSec: 2, maxSec: 30 });
    assert.equal(r.end, mono[9]!.end);
    assert.equal(r.changes.at(-1)!.action, "left");
  });
  it("never pulls back below the minimum or the kept fraction", () => {
    const w = words("Short one@0.7 and this part is much longer than the start of it all really");
    const r = finishThought(w, 0, w.at(-1)!.end, { minSec: 2, maxSec: 30, maxExtendSec: 0 });
    assert.equal(r.end, w.at(-1)!.end);
  });
  it("a clip already ending on a sentence end is untouched", () => {
    const w = words("It was done. We left@0.3 Later it rained");
    const r = finishThought(w, 0, w[4]!.end, limits);
    assert.deepEqual(r.changes, []);
    assert.equal(r.end, w[4]!.end);
  });
  it("a connector end is extended even when a pause follows it", () => {
    const w = words("we were there and@0.8 then it was over@0.7 Next");
    const r = finishThought(w, 0, w[3]!.end, limits);
    assert.equal(text(w, r.start, r.end).split(" ").at(-1), "over");
  });
  it("respects the bounds of a user selection", () => {
    const r = finishThought(ws, 0, ws[7]!.end, { ...limits, bounds: [0, ws[9]!.end] });
    assert.notEqual(r.changes[0]!.action, "extend");
  });
});

describe("finishThought: start", () => {
  const ws = words("Something happened@0.7 and then you realise@0.1 Because the thing is simple and it ends here@1");
  it("moves earlier to the sentence start within 3 s", () => {
    const from = ws[4]!.start + 0.1; // inside "and then you realise"
    const r = finishThought(ws, from, ws.at(-1)!.end, limits);
    assert.equal(r.start, ws[2]!.start);
    assert.equal(r.changes[0]!.action, "earlier");
  });
  it("moves later when earlier is out of reach but the clip keeps 70%", () => {
    const w = words("a b c d e f g h i j k l m n o p q r s t u v w x y z@0.7 Fresh start here and it goes on for a good while longer yes@1");
    const r = finishThought(w, w[25]!.start - 0.1, w.at(-1)!.end, { minSec: 2, maxSec: 30, maxStartShiftSec: 3 });
    assert.equal(r.start, w[26]!.start);
    assert.equal(r.changes[0]!.action, "later");
  });
  it("leaves a start with no sentence start in reach", () => {
    const w = words("one two three four five six seven eight nine ten eleven twelve thirteen fourteen fifteen sixteen");
    const r = finishThought(w, w[8]!.start, w.at(-1)!.end, limits);
    assert.equal(r.start, w[8]!.start);
    assert.equal(r.changes[0]!.action, "left");
  });
});

describe("a pause after a comma", () => {
  const tail = (ws: Word[], r: { start: number; end: number }) => text(ws, r.start, r.end).split(" ").at(-1);
  const at = (w: Word[], i: number, edge: "start" | "end") => w[i]?.[edge] ?? Number.NaN;
  // word 8 is "hat,"; a second of silence follows it
  const ws = words("It quit. He looked and put on his hat,@1.2 then started to sing. Nobody knew it.");
  it("does not end the sentence in a punctuated transcript, however long, nor does a capital after it", () => {
    assert.equal(sentenceEndAfter(ws, 8), undefined);
    assert.equal(sentenceEndAfter(words("come on,@0.1 Santino. Yes"), 1), undefined);
  });
  it("ends it on pauses alone when the transcript marks no sentence ends", () => {
    const bare = words("a b c d e f g h i j k l m n o p q r s t on his hat,@1.2 then he sang");
    const rules = sentenceRules(bare, "en");
    assert.equal(rules.punctuated, false);
    assert.equal(sentenceEndAfter(bare, 22, rules), "pause");
  });
  it("counts every script's comma", () => {
    for (const [spec, lang] of [
      ["今日は、@1 晴れです。 はい。", "ja"],
      ["نعم،@1 هذا صحيح. شكرا.", "ar"],
    ] as const) {
      const w = words(spec);
      assert.equal(sentenceEndAfter(w, 0, sentenceRules(w, lang)), undefined, lang);
    }
  });
  it("a clip ending in it runs on to the end of the sentence", () => {
    const r = finishThought(ws, 0, at(ws, 8, "end"), limits);
    assert.equal(tail(ws, r), "sing.");
    assert.equal(r.changes[0]?.action, "extend");
  });
  it("or goes back to the sentence before when the rest is too long", () => {
    const r = finishThought(ws, 0, at(ws, 8, "end"), { ...limits, minSec: 0.5, maxExtendSec: 1, keepFraction: 0.1 });
    assert.equal(tail(ws, r), "quit.");
  });
  it("a clip starting after it starts at the sentence's start", () => {
    const w = words("It quit. He sat down,@1.2 then started to sing. Nobody knew the song at all but him.");
    const r = finishThought(w, at(w, 5, "start"), at(w, w.length - 1, "end"), { ...limits, maxStartShiftSec: 4 });
    assert.equal(r.start, at(w, 2, "start"));
  });
  it("is not left for a bare pause in the middle of another phrase", () => {
    const w = words("One. Two went out for all of the seventy five bolts,@1 spoons with rusty@1 handles everywhere you looked");
    const r = finishThought(w, 0, at(w, 10, "end"), { ...limits, maxExtendSec: 2 });
    assert.equal(r.end, at(w, 10, "end"));
    assert.equal(r.changes.at(-1)?.action, "left");
  });
  it("is where a clip cut mid-phrase ends when no sentence end is in reach", () => {
    const w = words("One. Two went out for all of the seventy five bolts,@1 spoons with rusty handles everywhere you looked");
    const r = finishThought(w, 0, at(w, 8, "end"), { ...limits, maxExtendSec: 2 });
    assert.equal(tail(w, r), "bolts,");
    assert.equal(r.changes.at(-1)?.reason, "clause");
  });
});

describe("clip padding stays between words", () => {
  // "…and you succeed. If you…" spoken without a pause; the 0.35 s end pad took "If you" along
  it("the end pad never reaches the next sentence's first word", async () => {
    const { snapCandidate } = await import("../src/pipeline/analyze.js");
    const { defaultProjectSettings } = await import("@reelsaw/shared");
    const ws = words(Array.from({ length: 50 }, (_, i) => (i === 49 ? "succeed.@0.1" : i % 10 === 9 ? "again.@0.1" : "word")).join(" ") + " If you want more");
    const sentenceEnds = ws.flatMap((w, i) => (/\.$/.test(w.text) ? [i] : []));
    const segments = sentenceEnds.map((e, k) => ({ start: ws[k ? sentenceEnds[k - 1]! + 1 : 0]!.start, end: ws[e]!.end, text: "" }));
    const lastEnd = ws[49]!.end;
    const c = snapCandidate(
      { title: "t", hook: "h", startSec: 0, endSec: lastEnd, score: 80, reason: "" },
      segments,
      [],
      { ...defaultProjectSettings, minClipSeconds: 10, maxClipSeconds: 60 },
      ws.at(-1)!.end,
      { words: ws },
    );
    assert.ok(c);
    const next = ws[50]!;
    assert.ok(c.endSec < next.start, `clip ends at ${c.endSec}, "If" starts at ${next.start}`);
    assert.ok(c.endSec >= lastEnd, "the sentence itself is kept whole");
    assert.equal(text(ws, c.startSec, c.endSec).split(" ").at(-1), "succeed.");
  });
});

describe("sentenceRules: the transcript's language and punctuation", () => {
  it("ends a sentence on any script's full stop", () => {
    const ws = words("यह@0.05 बात@0.05 है।@0.05 और@0.05 यह");
    assert.equal(sentenceEndAfter(ws, 2, sentenceRules(ws, "hi")), "punctuation");
    const ja = words("今日は@0.05 晴れです。@0.05 明日は");
    assert.equal(sentenceEndAfter(ja, 1, sentenceRules(ja, "ja")), "punctuation");
  });
  it("keeps English connectors and capitals to English and cased scripts", () => {
    const hi = sentenceRules(words("यह बात"), "hi");
    assert.equal(hi.connectors, false);
    assert.equal(hi.capitals, false);
    const de = sentenceRules(words("Das ist"), "de");
    assert.equal(de.connectors, false);
    assert.equal(de.capitals, true);
    const en = sentenceRules(words("this is"), undefined);
    assert.equal(en.connectors && en.capitals, true);
  });
  it("tells a transcript without punctuation from one with it", () => {
    assert.equal(sentenceRules(words("a b c d e f g h i j k l m n o p q r s t"), "en").punctuated, false);
    assert.equal(sentenceRules(words("a b c. d e f g h i j k l m n o p q r s t"), "en").punctuated, true);
  });
});
