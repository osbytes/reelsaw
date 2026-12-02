/**
 * Faces that are not people (printed on a shirt, a painting on the wall) and layout hysteresis across short shots
 * (`liveFaces`, `onTorso`, `settleLayouts` via `segmentLayouts`).
 * Run: pnpm --filter @reelsaw/server test
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { trackFaces } from "../src/vision/tracker.js";
import type { FaceBox } from "../src/vision/faces.js";
import { liveFaces, onTorso, segmentLayouts, MIN_LAYOUT_SEC, type FaceSample } from "../src/pipeline/layout.js";

const box = (cx: number, cy: number, h: number, w = h * 0.45): FaceBox => ({ x1: cx - w / 2, x2: cx + w / 2, y1: cy - h / 2, y2: cy + h / 2, score: 0.9 });
const frame = (t: number, boxes: FaceBox[]): FaceSample => ({ t, box: boxes[0] ?? null, boxes });
const config = { LAYOUT_MIN_FACE_RATIO: 0.5, LAYOUT_MIN_FACE_SIZE: 0.1, srcAspect: 16 / 9 };

/** A host's close-up: the face, and the faces printed on their shirt 2 face heights under it, moving with them. */
const closeUp = (dx = 0) => [box(0.54 + dx, 0.38, 0.22), box(0.46 + dx, 0.88, 0.15), box(0.54 + dx, 0.86, 0.14), box(0.61 + dx, 0.84, 0.08)];
/** The guests' couch: two people of comparable size, one in a printed shirt. */
const couch = (dx = 0) => [box(0.75 + dx, 0.32, 0.24), box(0.32 - dx, 0.34, 0.19), box(0.73 + dx, 0.78, 0.12), box(0.79 + dx, 0.77, 0.08)];
const wiggle = (i: number) => 0.004 * Math.sin(i * 1.7);

describe("faces that are not people", () => {
  it("a face on the torso under a bigger face is printed; one beside it, or bigger, is a person", () => {
    const face = box(0.54, 0.38, 0.22);
    const prints = closeUp().slice(1);
    for (const p of prints) assert.ok(onTorso(p, [face, p]));
    assert.ok(!onTorso(face, prints.concat(face)));
    // a second person beside the first, at the same height
    assert.ok(!onTorso(box(0.75, 0.4, 0.2), [face, box(0.75, 0.4, 0.2)]));
    // someone in front, lower in the frame and bigger (nearer the camera)
    assert.ok(!onTorso(box(0.54, 0.85, 0.25), [face, box(0.54, 0.85, 0.25)]));
  });

  it("liveFaces drops the shirt prints, so a close-up stays one person and the couch is a two-shot", () => {
    const s = [
      ...Array.from({ length: 16 }, (_, i) => frame(i / 4, closeUp(wiggle(i)))),
      ...Array.from({ length: 16 }, (_, i) => frame(4 + i / 4, couch(wiggle(i)))),
    ];
    trackFaces(s);
    const { samples, printed } = liveFaces(s);
    assert.equal(printed.length, 5);
    assert.ok(samples.slice(0, 16).every((f) => f.boxes.length === 1 && (f.box?.y1 ?? 1) < 0.5));
    assert.ok(samples.slice(16).every((f) => f.boxes.length === 2 && f.boxes.every((b) => b.y1 < 0.5)));
    const segs = segmentLayouts(samples, config, [4], 8);
    assert.deepEqual(
      segs.map((sg) => sg.decision.layout),
      ["face", "split"],
    );
    // no pane on a print: every crop point is up at the faces
    for (const sg of segs) for (const p of [...sg.decision.track, ...(sg.decision.track2 ?? [])]) assert.ok(p.y < 0.5, `${sg.decision.layout} at y ${p.y}`);
  });

  it("a print is dropped in the frames where its wearer's face was missed", () => {
    const s = Array.from({ length: 16 }, (_, i) => frame(i / 4, i % 5 === 4 ? closeUp(wiggle(i)).slice(1) : closeUp(wiggle(i))));
    trackFaces(s);
    const { samples } = liveFaces(s);
    assert.ok(samples.every((f) => f.boxes.every((b) => b.y1 < 0.5)));
  });
});

describe("layout hysteresis across short shots", () => {
  /** close-ups 3 s each, with a 1 s couch shot between every two */
  const cutaways = () => {
    const s: FaceSample[] = [];
    const cuts: number[] = [];
    let t = 0;
    for (let k = 0; k < 4; k++) {
      for (let i = 0; i < 12; i++) s.push(frame(t + i / 4, closeUp(wiggle(i))));
      t += 3;
      cuts.push(t);
      for (let i = 0; i < 4; i++) s.push(frame(t + i / 4, couch(wiggle(i))));
      t += 1;
      cuts.push(t);
    }
    // end on a close-up: a short piece at the clip's edge may be a longer shot cut by the clip, and is left alone
    for (let i = 0; i < 12; i++) s.push(frame(t + i / 4, closeUp(wiggle(i))));
    t += 3;
    trackFaces(s);
    return { samples: liveFaces(s).samples, cuts, duration: t };
  };

  it("a 1 s two-shot between close-ups takes the close-ups' face crop, on the lead guest", () => {
    const { samples, cuts, duration } = cutaways();
    const segs = segmentLayouts(samples, config, cuts, duration);
    assert.equal(segs.length, 1, segs.map((sg) => `${sg.decision.layout}@${sg.start}`).join(","));
    const [only] = segs;
    assert.equal(only?.decision.layout, "face");
    // during a couch shot the crop is on the bigger, nearer-the-middle guest, not between them
    const during = (only?.decision.track ?? []).filter((p) => p.t >= 3.25 && p.t < 4);
    assert.ok(during.length && during.every((p) => Math.abs(p.x - 0.75) < 0.05 || Math.abs(p.x - 0.32) < 0.05));
  });

  it("a two-shot that lasts keeps its split", () => {
    const s: FaceSample[] = [];
    for (let i = 0; i < 16; i++) s.push(frame(i / 4, closeUp(wiggle(i))));
    for (let i = 0; i < 24; i++) s.push(frame(4 + i / 4, couch(wiggle(i))));
    for (let i = 0; i < 16; i++) s.push(frame(10 + i / 4, closeUp(wiggle(i))));
    trackFaces(s);
    const segs = segmentLayouts(liveFaces(s).samples, config, [4, 10], 14);
    assert.deepEqual(
      segs.map((sg) => [sg.decision.layout, sg.start, sg.end]),
      [
        ["face", 0, 4],
        ["split", 4, 10],
        ["face", 10, 14],
      ],
    );
  });

  it("a close-up too short for its own layout is not forced into a split", () => {
    const s: FaceSample[] = [];
    for (let i = 0; i < 16; i++) s.push(frame(i / 4, couch(wiggle(i))));
    for (let i = 0; i < 4; i++) s.push(frame(4 + i / 4, closeUp(wiggle(i))));
    for (let i = 0; i < 16; i++) s.push(frame(5 + i / 4, couch(wiggle(i))));
    trackFaces(s);
    const segs = segmentLayouts(liveFaces(s).samples, config, [4, 5], 9);
    assert.ok(MIN_LAYOUT_SEC > 1);
    assert.deepEqual(
      segs.map((sg) => sg.decision.layout),
      ["split", "face", "split"],
    );
  });
});
