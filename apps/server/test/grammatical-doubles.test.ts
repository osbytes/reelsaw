/**
 * "had had" and "that that" can be correct English, so a double of them is offered for review, never cut on its own.
 * No stack needed: node --import tsx --test test/grammatical-doubles.test.ts
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import type { Word } from "@reelsaw/shared";
import { detectDisfluencies } from "../src/pipeline/disfluency.js";

const say = (text: string): Word[] => text.split(" ").map((t, i) => ({ text: t, start: i * 0.3, end: i * 0.3 + 0.25 }));
const flagsOf = async (text: string) => (await detectDisfluencies(null, say(text))).map((f) => [f.heard, f.status]);

describe("repeated words", () => {
  it("offers a double that grammar allows for review", async () => {
    assert.deepEqual(await flagsOf("if the crew had had more time they would have finished"), [["had", "pending"]]);
    assert.deepEqual(await flagsOf("we stay inside the limits that that allows for"), [["that", "pending"]]);
  });

  it("still cuts a plain stutter automatically", async () => {
    assert.deepEqual(await flagsOf("they put the the boxes in in the van"), [
      ["the", "auto"],
      ["in", "auto"],
    ]);
  });
});
