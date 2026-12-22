/**
 * Text that fills the frame (a slide, a document) is shown whole; lettering in the scene is not a slide.
 * Run: pnpm --filter @reelsaw/server test
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { splitText, textFillsFrame } from "../src/pipeline/overlays.js";
import { fitTextHeavy, staticDecision, type ResolvedSegment } from "../src/pipeline/layout.js";
import { FULL_FRAME } from "@reelsaw/shared";

/** `n` lines stacked from (x, y), each `w` wide and `h` tall */
const lines = (n: number, x: number, y: number, w: number, h: number) =>
  Array.from({ length: n }, (_, i) => ({ x1: x, x2: x + w, y1: y + i * h * 1.4, y2: y + i * h * 1.4 + h }));

describe("text that fills the frame", () => {
  it("a small stack of lines (a sign, book spines, a printed hoodie) does not", () => {
    const sign = lines(4, 0.05, 0.6, 0.1, 0.03);
    // still a paragraph, so it is not taken for a burned-in caption
    assert.equal(splitText(sign).paragraphs.length, 4);
    assert.equal(textFillsFrame(sign), false);
  });

  it("a document or a card does", () => {
    assert.equal(textFillsFrame(lines(6, 0.1, 0.2, 0.45, 0.05)), true);
  });

  it("nothing on screen does not", () => {
    assert.equal(textFillsFrame([]), false);
  });
});

describe("fitTextHeavy", () => {
  const seg = (decision: Partial<ResolvedSegment["decision"]>): ResolvedSegment => ({
    start: 0,
    end: 10,
    manual: false,
    decision: { ...staticDecision("stack", "test"), content: FULL_FRAME, ...decision },
  });
  const layouts = (s: ResolvedSegment) => fitTextHeavy([s], [[0, 10]]).map((x) => x.decision.layout);

  it("keeps the speaker's pane under a screen share with a webcam tile", () => {
    assert.deepEqual(layouts(seg({ tile: { x1: 0.7, y1: 0.7, x2: 1, y2: 1 } })), ["stack"]);
  });

  it("shows a slide without a webcam tile whole", () => {
    assert.deepEqual(layouts(seg({})), ["fit"]);
    assert.deepEqual(layouts(seg({ layout: "face", content: undefined })), ["fit"]);
  });
});
