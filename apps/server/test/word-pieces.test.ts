/** Whisper times sub-words and marks a new word with a leading space: pieces without one belong to the word before them.
 * Run: node --import tsx --test test/word-pieces.test.ts */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { findCandidates } from "../src/pipeline/entities.js";
import { hasSplitPieces, looksWordLevel, toWords } from "../src/pipeline/transcript.js";

/** Segments 0.1 s long, one after the other. */
const seg = (...texts: string[]) => texts.map((text, i) => ({ text, startSecond: i / 10, endSecond: (i + 1) / 10 }));
const texts = (s: ReturnType<typeof seg>, opts: Partial<Parameters<typeof toWords>[1]> = {}) =>
  toWords(s, { language: "en", collapseLoops: false, ...opts }).map((w) => w.text);

const address = seg(" Go", " to", " liquidiv", ".com", " and", " get", " 20", "%", " off");

describe("pieces of a word", () => {
  it("join the word before them, which then lasts as long as both", () => {
    const words = toWords(address, { language: "en" });
    assert.deepEqual(
      words.map((w) => w.text),
      ["Go", "to", "liquidiv.com", "and", "get", "20%", "off"],
    );
    assert.deepEqual([words[2]?.start, words[2]?.end], [0.2, 0.4]);
  });

  it("join more than one at a time", () => {
    assert.deepEqual(texts(seg(" a", " 25", "-year", "-old", " from", " the", " U", ".S", ".", " army")), ["a", "25-year-old", "from", "the", "U.S.", "army"]);
  });

  it("do not stretch a word over the pause after it when the piece is only a dash", () => {
    const words = toWords([...seg(" and", " so", " then", " I", " just"), { text: "-", startSecond: 0.5, endSecond: 2 }], { language: "en" });
    assert.deepEqual([words.at(-1)?.text, words.at(-1)?.end], ["just-", 0.5]);
  });

  it("stay apart in a decoder loop, so the loop is still collapsed", () => {
    const loop = [...seg(" and", " then", " it", " goes", " ro"), ...Array.from({ length: 60 }, () => ({ text: "-ro", startSecond: 0.5, endSecond: 0.5 }))];
    const words = toWords(loop, { language: "en" }).map((w) => w.text);
    assert.ok(words.length <= 9, words.join(" "));
    assert.ok(words.every((w) => w.length <= 4));
    assert.deepEqual(texts(seg(" la", "-da", "-da", "-da", " and", " so", " on")), ["la-da-da-da", "and", "so", "on"]);
  });

  it("keep the first segment when it has no space before it", () => {
    assert.deepEqual(texts(seg("-hour", " shifts.", " We", " have", " a")), ["-hour", "shifts.", "We", "have", "a"]);
  });

  it("are left alone when the model marks no words", () => {
    assert.equal(texts(seg("Go", "to", "liquidiv", ".com", "and", "get", "20", "%", "off")).length, 9);
  });

  it("are left alone in a language written without spaces", () => {
    const ja = seg(" 今日", "は", " とても", " いい", " 天気", " です");
    assert.equal(looksWordLevel(ja), true);
    assert.equal(texts(ja, { language: "ja" }).length, 6);
  });

  it("stay split when the caller compares with a transcript stored that way", () => {
    assert.equal(texts(address, { joinPieces: false }).length, 9);
  });
});

describe("a stored transcript with split pieces", () => {
  const w = (...t: string[]) => t.map((text, i) => ({ text, start: i, end: i + 1 }));
  it("is recognised by a word that starts with a mark", () => {
    for (const piece of ["%", ".com", "-hour", ",000", ".m."]) assert.equal(hasSplitPieces(w("so", piece, "then")), true, piece);
  });
  it("is not confused with whole words, or with a word that starts with an apostrophe", () => {
    assert.equal(hasSplitPieces(w("20%", "liquidiv.com", "'em", "'cause", "$5", "-", "…", "(so")), false);
  });
});

describe("a web address the transcriber split", () => {
  it("is not offered a name from the description", () => {
    const names = ["Liquid IV Tear"];
    assert.deepEqual(
      findCandidates(toWords(address, { language: "en", joinPieces: false }), names).map((c) => c.heard),
      ["liquidiv .com"],
    );
    assert.deepEqual(findCandidates(toWords(address, { language: "en" }), names), []);
  });
});
