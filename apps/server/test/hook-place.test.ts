/** Where the hook goes (`hookYAt`): off the faces on screen with it, unless the user placed it. */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { defaultStyle, drawnFaces, hookHalfHeight, hookYAt, outputSize, type FaceRun } from "@reelsaw/shared";
import { buildAss } from "../src/pipeline/captions.js";

const HOOK = "She set up her own surprise party";
const out = outputSize("9:16");
const half = hookHalfHeight(HOOK, out);
const split = { layout: "split", cy: 0.35, size: 0.2, cy2: 0.33, size2: 0.2 };
const seams = [{ start: 0, end: 10, y: 0.5 }];
/** the faces drawn, at least one of them */
function faces(f: Parameters<typeof drawnFaces>[0]) {
  const [first, ...rest] = drawnFaces(f, 1920, 1080, out);
  assert.ok(first, "a face is drawn");
  return [first, ...rest] as const;
}
const run = (f: Parameters<typeof drawnFaces>[0], start = 0, end = 10): FaceRun => ({ start, end, faces: drawnFaces(f, 1920, 1080, out) });

describe("the hook's place", () => {
  it("at its default place the hook is on the upper face of a split, whatever that face's size and height in the source", () => {
    for (const size of [0.12, 0.2, 0.3])
      for (const cy of [0.25, 0.4, 0.55]) {
        const [top] = faces({ ...split, cy, size });
        assert.ok(top.y1 < defaultStyle.hookY + half && top.y2 > defaultStyle.hookY - half, `face ${size} at ${cy}: ${top.y1}-${top.y2}`);
      }
  });
  it("moves below the upper face of a split and stays above the captions on the seam", () => {
    const r = run(split);
    const y = hookYAt(defaultStyle, HOOK, [r], seams, out);
    assert.ok(y - half > faces(split)[0].y2, `hook at ${y}`);
    assert.ok(y + half < 0.5 - 0.03, `hook at ${y}`);
  });
  it("stays when no face is in the way, and when no face is known", () => {
    assert.equal(hookYAt(defaultStyle, HOOK, [run({ layout: "face", cy: 0.4, size: 0.2 })], [], out), defaultStyle.hookY);
    assert.equal(hookYAt(defaultStyle, HOOK, [run({ layout: "fit", cy: 0.2, size: 0.2 })], [], out), defaultStyle.hookY);
    assert.equal(hookYAt(defaultStyle, HOOK, [], [], out), defaultStyle.hookY);
  });
  it("never moves a hook the user placed", () => {
    for (const style of [
      { ...defaultStyle, hookY: 0.2 },
      { ...defaultStyle, hookX: 0.4 },
    ])
      assert.equal(hookYAt(style, HOOK, [run(split)], seams, out), style.hookY);
  });
  it("counts only the faces shown while the hook is up", () => {
    const late = [run({ layout: "fit", cy: 0.4 }, 0, 4), run(split, 4, 10)];
    assert.equal(hookYAt(defaultStyle, HOOK, late, [], out), defaultStyle.hookY);
    assert.notEqual(hookYAt({ ...defaultStyle, hookSeconds: 6 }, HOOK, late, [], out), defaultStyle.hookY);
  });
  it("clears the faces of every shot it spans when it can, and else covers one for the shortest time", () => {
    const high = { layout: "face", cy: 0.18, size: 0.16 };
    const y = hookYAt(defaultStyle, HOOK, [run(high, 0, 2), run(split, 2, 10)], [], out);
    for (const f of [...run(high).faces, faces(split)[0]]) assert.ok(y - half > f.y2, `hook at ${y} on ${f.y1}-${f.y2}`);
    const wall: FaceRun = { start: 0, end: 3, faces: [{ y1: 0, y2: 1 }] };
    assert.equal(hookYAt(defaultStyle, HOOK, [wall], [], out), defaultStyle.hookY, "nowhere is better: it stays");
  });
  it("keeps clear of captions the user put in the upper half", () => {
    const y = hookYAt({ ...defaultStyle, captionY: 0.4, captionSeam: false }, HOOK, [run(split)], seams, out);
    assert.ok(Math.abs(y - 0.4) > half, `hook at ${y}`);
  });
  it("a nudged pane is judged where its face really is", () => {
    const f = { layout: "split", cy: 0.45, size: 0.2, offsetY: 0.1 };
    const nudged = faces(f)[0];
    const plain = faces({ ...f, cy: 0.35, offsetY: 0 })[0];
    assert.ok(nudged.y1 < plain.y1, "the crop moved down, so the face is drawn higher");
  });
  it("skips panes whose crop is not cut to the face", () => {
    const crop = { x1: 0, y1: 0, x2: 0.5, y2: 0.5 };
    assert.deepEqual(drawnFaces({ layout: "face", cy: 0.2, size: 0.2, crop }, 1920, 1080, out), []);
    assert.deepEqual(drawnFaces({ layout: "stack", cy: 0.2, size: 0.2, tile: crop }, 1920, 1080, out), []);
  });
  it("the caption file draws the hook where it was placed", () => {
    const base = { width: 1080, height: 1920, font: "DejaVu Sans", style: defaultStyle, hook: HOOK };
    assert.match(buildAss([], { ...base, hookY: 0.38 }), /Hook,,0,0,0,,\{\\an5\\pos\(540,730\)\}/);
    assert.match(buildAss([], base), /Hook,,0,0,0,,\{\\an5\\pos\(540,307\)\}/);
  });
});
