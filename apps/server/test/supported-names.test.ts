/** Names in titles, hooks and captions come from the clip, not the video title. Run: node --import tsx --test test/supported-names.test.ts (no stack needed) */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { claimFaults } from "../src/eval/suites/claims.js";
import { buildDescribePrompt } from "../src/pipeline/manual.js";
import { buildMapPrompt, unsaidTitleWords, type Chunk } from "../src/pipeline/select.js";

const TITLE = "Dana Whitlock & Marcus Reed | Night Shift Podcast Ep 12";

describe("unsaidTitleWords", () => {
  it("lists the capitalised title words the transcript never says", () => {
    assert.deepEqual(unsaidTitleWords(TITLE, "Marcus, you ate the whole cake on the night shift."), ["Dana", "Whitlock", "Reed", "Podcast", "Ep"]);
  });
  it("reads a possessive as the name, on either side and with either apostrophe", () => {
    assert.deepEqual(unsaidTitleWords("Dana's Worst Night", "the worst night"), ["Dana"]);
    assert.deepEqual(unsaidTitleWords("Dana", "That was Dana’s idea"), []);
  });
  it("keeps names with other letters and inner apostrophes whole", () => {
    assert.deepEqual(unsaidTitleWords("Zoë O'Brien and Žofia", "hello"), ["Zoë", "O'Brien", "Žofia"]);
  });
  it("finds nothing in a script without capitals", () => {
    assert.deepEqual(unsaidTitleWords("今日のポッドキャスト", "こんにちは"), []);
  });
});

describe("the prompts that write a clip's text", () => {
  const chunk = { start: 0, end: 5, lines: ["[00:00.0 - 00:05.0] Marcus, you ate my cake"] } as unknown as Chunk;
  const prompts = {
    map: buildMapPrompt(chunk, { title: TITLE, durationSec: 600, minSec: 15, maxSec: 60 }),
    describe: buildDescribePrompt(TITLE, "Marcus, you ate my cake"),
  };
  for (const [name, prompt] of Object.entries(prompts))
    it(`${name}: says names must be in the transcript, and lists the ones that are not`, () => {
      assert.match(prompt, /Never write a person's name in "title", "hook" and "caption" unless the transcript says that name/);
      assert.match(prompt, /leave out any that is a person's name: Dana, Whitlock, Reed,/);
    });
  it("leaves the list out when the transcript says every name", () => {
    assert.doesNotMatch(buildDescribePrompt("Marcus", "Marcus, you ate my cake"), /leave out any/);
  });
});

describe("claims eval checks", () => {
  const c = { topic: ["cake"], forbiddenNames: ["Dana", "Al"], noPronouns: true };
  const text = (title: string) => ({ title, hook: "", caption: "" });
  it("finds a name and a pronoun as whole words, possessives and contractions included", () => {
    assert.deepEqual(claimFaults(text("Dana's cake: she’s sorry"), c), { names: ["Dana"], pronouns: ["she"], offTopic: false });
  });
  it("does not take part of a word for a name or a pronoun", () => {
    assert.deepEqual(claimFaults(text("Also there: the usual cake"), c), { names: [], pronouns: [], offTopic: false });
  });
  it("reports text that never says what the clip is about", () => {
    assert.equal(claimFaults(text("A wild story"), c).offTopic, true);
  });
});
