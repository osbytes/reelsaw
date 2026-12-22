/**
 * A straight vertical edge in the room (a flag, a shelf, a door frame) beside a speaker is not a content region.
 * Run: pnpm --filter @reelsaw/server test
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { segmentLayouts, type FaceSample } from "../src/pipeline/layout.js";

const config = { LAYOUT_MIN_FACE_RATIO: 0.5, LAYOUT_MIN_FACE_SIZE: 0.1, srcAspect: 16 / 9 };
const face = { x1: 0.44, x2: 0.56, y1: 0.24, y2: 0.47, score: 0.9 };
/** 20 s of a speaker with an edge at x 0.36 whose strength is `edge(i)`, and text beside them in the frames `text(i)` picks */
const clip = (edge: (i: number) => number, text: (i: number) => boolean = () => false): FaceSample[] =>
  Array.from({ length: 80 }, (_, i) => ({
    t: i / 4,
    box: face,
    boxes: [face],
    divider: { x: 0.36, s: edge(i) },
    text: text(i)
      ? [
          { x1: 0.05, x2: 0.3, y1: 0.2, y2: 0.3 },
          { x1: 0.05, x2: 0.3, y1: 0.5, y2: 0.6 },
        ]
      : [],
  }));
const layouts = (s: FaceSample[]) => segmentLayouts(s, config, [], 20).map((sg) => sg.decision.layout);

describe("an edge behind the speaker", () => {
  it("that only now and then is strong enough to stand on its own stays a face crop", () => {
    // strong in one frame of four between 5 and 12 s, there but weaker in the rest
    assert.deepEqual(layouts(clip((i) => (i >= 20 && i < 48 && i % 4 === 0 ? 0.42 : 0.35))), ["face"]);
  });

  it("that is strong throughout is still a panel's border", () => {
    assert.deepEqual(layouts(clip(() => 0.5)), ["stack"]);
  });

  it("with a title the text scan loses for a few seconds is still held through the gap", () => {
    // 2.5 s of title, 3.5 s without, 1 s of title: the title shows in half of the stretch
    const got = segmentLayouts(
      clip(
        () => 0.35,
        (i) => i < 10 || (i >= 24 && i < 28),
      ),
      config,
      [],
      20,
    );
    assert.equal(got[0]?.decision.layout, "stack");
    assert.match(got[0]?.decision.reason ?? "", /held through a gap/);
  });
});
