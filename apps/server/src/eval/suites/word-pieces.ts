/**
 * word-pieces: a transcriber that times sub-words ("20" "%", "o" "'clock", "liquidiv" ".com") gives whole words.
 *
 * The cases are windows of what faster-whisper returned for public videos, with its own leading spaces. The expected
 * text is that model's own text for the same stretch, so the label does not come from the code under test.
 */
import fs from "node:fs/promises";
import path from "node:path";
import { toWords, type RawSegment } from "../../pipeline/transcript.js";
import type { CaseResult, FixtureSource, Suite } from "../framework.js";

interface Case {
  id: string;
  note: string;
  source?: FixtureSource;
  segments: RawSegment[];
  expect: {
    /** the words, joined with single spaces */
    text: string;
    /** the time one word must end at */
    wordEnd?: { text: string; end: number };
  };
}

export const wordPiecesSuite: Suite = {
  name: "word-pieces",
  description: "sub-words a transcriber times separately (20 %, o 'clock, .com) come out as whole words; words of their own stay apart",
  needs: [],
  async run(ctx) {
    const { cases } = JSON.parse(await fs.readFile(path.join(ctx.fixtures("word-pieces"), "cases.json"), "utf8")) as { cases: Case[] };
    return cases.map(grade);
  },
};

function grade(c: Case): CaseResult {
  const words = toWords(c.segments, { collapseLoops: false, language: "en" });
  const text = words.map((w) => w.text).join(" ");
  const notes: string[] = [];
  if (text !== c.expect.text) notes.push(`text ${JSON.stringify(text)} ≠ ${JSON.stringify(c.expect.text)}`);
  const want = c.expect.wordEnd;
  const got = want && words.find((w) => w.text === want.text)?.end;
  if (want && got !== want.end) notes.push(`"${want.text}" ends at ${got}, want ${want.end}`);
  return { id: c.id, pass: !notes.length, metrics: { segments: c.segments.length, words: words.length }, notes: notes.join("; ") };
}
