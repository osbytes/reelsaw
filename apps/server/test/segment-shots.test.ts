/**
 * Segmenting follows the source's cutting: a detected scene cut may bound a piece as short as
 * MIN_SHOT_SEC, smoothing never reads across a cut, and a shot with three or more people of comparable
 * size is shown whole (fit) rather than split between two of them. No database needed.
 * Run: node --import tsx --test test/segment-shots.test.ts
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  decideLayout,
  segmentLayouts,
  dropRepeatedPanes,
  fitTextHeavy,
  staticDecision,
  MIN_SHOT_SEC,
  type FaceSample,
  type ResolvedSegment,
} from "../src/pipeline/layout.js";
import type { FaceBox } from "../src/vision/faces.js";

const config = { LAYOUT_MIN_FACE_RATIO: 0.6, LAYOUT_MIN_FACE_SIZE: 0.18, srcAspect: 16 / 9 };
const box = (cx: number, h: number): FaceBox => ({ x1: cx - h * 0.35, x2: cx + h * 0.35, y1: 0.3, y2: 0.3 + h, score: 0.99 });
/** 4 fps samples over [from, to) with the given boxes (largest first, as the detector sorts them) */
function shot(from: number, to: number, boxes: FaceBox[]): FaceSample[] {
  const out: FaceSample[] = [];
  for (let t = from; t < to - 1e-9; t += 0.25) out.push({ t: Number(t.toFixed(2)), box: boxes[0] ?? null, boxes });
  return out;
}
const closeUp = [box(0.47, 0.36)];
const couch = [box(0.22, 0.14), box(0.73, 0.12), box(0.57, 0.11)];
const twoShot = [box(0.31, 0.2), box(0.67, 0.2)];
const layouts = (segs: ReturnType<typeof segmentLayouts>) => segs.map((s) => `${s.decision.layout} ${s.start}-${s.end}`);

describe("decideLayout with three or more people", () => {
  it("shows a couch shot whole instead of splitting two of the three", () => {
    const d = decideLayout(shot(0, 4, couch), config);
    assert.equal(d.layout, "fit");
    assert.match(d.reason, /3 people across the frame/);
  });
  it("still splits a two-shot, and a two-shot with a small onlooker", () => {
    assert.equal(decideLayout(shot(0, 4, twoShot), config).layout, "split");
    assert.equal(decideLayout(shot(0, 4, [...twoShot, box(0.5, 0.05)]), config).layout, "split");
  });
});

describe("two faces that share one side of the frame", () => {
  const at = (cx: number, cy: number, h: number): FaceBox => ({ x1: cx - h * 0.2, x2: cx + h * 0.2, y1: cy - h / 2, y2: cy + h / 2, score: 0.99 });

  it("shows a column of camera tiles beside a photo or a page whole: a split would leave one pane without a person", () => {
    const d = decideLayout(shot(0, 6, [at(0.85, 0.18, 0.18), at(0.85, 0.67, 0.16)]), config);
    assert.equal(d.layout, "fit");
    assert.match(d.reason, /camera tiles/);
    // the same column on the left
    assert.equal(decideLayout(shot(0, 6, [at(0.15, 0.22, 0.14), at(0.14, 0.5, 0.14)]), config).layout, "fit");
  });
  it("crops to the speaker when the second face is a picture right beside their head", () => {
    const d = decideLayout(shot(0, 6, [at(0.53, 0.44, 0.29), at(0.63, 0.37, 0.18)]), config);
    assert.equal(d.layout, "face");
    assert.equal(d.track2, undefined);
    assert.ok(Math.abs((d.track[0]?.x ?? 0) - 0.53) < 0.05);
  });
  it("still splits two people on either side, level or one higher than the other", () => {
    for (const cy of [0.4, 0.75]) {
      const d = decideLayout(shot(0, 6, [at(0.25, 0.35, 0.2), at(0.75, cy, 0.18)]), config);
      assert.equal(d.layout, "split");
      assert.ok(d.speakerSizes?.every((size) => size > 0));
    }
  });
});

describe("segmentLayouts at scene cuts", () => {
  // close-up 0-3, wide couch 3-4.2, close-up 4.2-8, hosts two-shot 8-9.1, close-up 9.1-12
  const samples = [...shot(0, 3, closeUp), ...shot(3, 4.25, couch), ...shot(4.25, 8, closeUp), ...shot(8, 9.25, twoShot), ...shot(9.25, 12, closeUp)];
  const cuts = [3, 4.2, 8, 9.1];

  it("cuts pieces at the edits, down to MIN_SHOT_SEC, and gives a shot too short for a layout of its own a neighbour's that can show it", () => {
    assert.ok(MIN_SHOT_SEC <= 1.2);
    const segs = segmentLayouts(samples, config, cuts, 12);
    // the 1.2 s couch stays whole (a face crop cannot show three people); the 1.1 s two-shot between two close-ups
    // takes their face crop (MIN_LAYOUT_SEC) instead of flipping to a split and back
    assert.deepEqual(layouts(segs), ["face 0-3", "fit 3-4.2", "face 4.2-12"]);
    assert.ok(segs.some((sg) => sg.decision.layout === "face" && sg.decision.track.some((p) => p.t >= 8 && p.t < 9.1)));
  });

  it("folds the same short shots into their neighbours when no cut is known (a flicker, not an edit)", () => {
    const segs = segmentLayouts(samples, config, [], 12);
    assert.deepEqual(layouts(segs), ["face 0-12"]);
  });

  it("does not hold a split across a cut into a one-person close-up", () => {
    // two-shot 0-4, cut, close-up 4-6 (shorter than minSeg but a real shot): the close-up is a face piece
    const s = [...shot(0, 4, twoShot), ...shot(4, 6, closeUp)];
    const segs = segmentLayouts(s, config, [4], 6);
    assert.deepEqual(layouts(segs), ["split 0-4", "face 4-6"]);
  });

  it("keeps a sub-second close-up before a cut as its own piece instead of framing it as the two-shot", () => {
    const s = [...shot(0, 0.75, closeUp), ...shot(0.75, 4, twoShot)];
    const segs = segmentLayouts(s, config, [0.75], 4);
    assert.deepEqual(layouts(segs), ["face 0-0.75", "split 0.75-4"]);
  });
});

describe("fitTextHeavy keeps one-shot pieces", () => {
  const seg = (layout: "fit" | "split" | "face", start: number, end: number): ResolvedSegment => ({
    start,
    end,
    manual: false,
    decision: staticDecision(layout, layout),
  });
  it("leaves a short piece that no text run touches alone", () => {
    const out = fitTextHeavy([seg("face", 0, 3.5), seg("split", 3.5, 4.6), seg("fit", 4.6, 6)], [[0, 1.6]]);
    assert.deepEqual(
      out.map((s) => `${s.decision.layout} ${s.start}-${s.end}`),
      ["fit 0-1.6", "face 1.6-3.5", "split 3.5-4.6", "fit 4.6-6"],
    );
  });
  it("still folds the sliver left after a run into that run", () => {
    const out = fitTextHeavy([seg("face", 0, 6), seg("face", 6, 10)], [[2, 5]]);
    assert.deepEqual(
      out.map((s) => `${s.decision.layout} ${s.start}-${s.end}`),
      ["face 0-2", "fit 2-6", "face 6-10"],
    );
  });
});

describe("dropRepeatedPanes: a split whose one pane holds both faces", () => {
  const at = (cx: number, h: number, cy = 0.4): FaceBox => ({ x1: cx - h * 0.2, x2: cx + h * 0.2, y1: cy - h / 2, y2: cy + h / 2, score: 0.99 });
  const speaker = at(0.5, 0.32);
  const portrait = at(0.24, 0.21);
  const drop = (samples: FaceSample[], cuts: number[], end: number, manual = false) =>
    dropRepeatedPanes(
      segmentLayouts(samples, config, cuts, end).map((sg) => ({ ...sg, manual })),
      samples,
      config,
      cuts,
    );

  it("shows a speaker beside a portrait, on either side, as one crop on the speaker", () => {
    for (const cx of [0.24, 0.76]) {
      const samples = shot(0, 6, [speaker, at(cx, 0.21)]);
      assert.deepEqual(layouts(segmentLayouts(samples, config, [], 6)), ["split 0-6"]);
      const [only, ...rest] = drop(samples, [], 6);
      assert.equal(rest.length, 0);
      assert.equal(only?.decision.layout, "face");
      assert.equal(only?.decision.track2, undefined);
      assert.equal(only?.decision.faceSize, 0.32);
      for (const p of only?.decision.track ?? []) assert.ok(Math.abs(p.x - 0.5) < 0.05, `the crop sits at ${p.x}`);
    }
  });

  it("keeps a split whose panes each hold one person, however big the faces", () => {
    assert.deepEqual(layouts(drop(shot(0, 6, twoShot), [], 6)), ["split 0-6"]);
    assert.deepEqual(layouts(drop(shot(0, 6, [at(0.3, 0.43), at(0.7, 0.42)]), [], 6)), ["split 0-6"]);
  });

  it("keeps two faces that share the width of a pane but not its height", () => {
    const samples = shot(0, 6, [at(0.35, 0.14, 0.15), at(0.57, 0.14, 0.85)]);
    const split = [
      {
        start: 0,
        end: 6,
        decision: {
          ...decideLayout(shot(0, 6, [at(0.35, 0.14, 0.15), at(0.57, 0.14, 0.15)]), config),
          track: [{ t: 0, x: 0.35, y: 0.15 }],
          track2: [{ t: 0, x: 0.57, y: 0.85 }],
        },
      },
    ];
    assert.equal(split[0]?.decision.layout, "split");
    assert.deepEqual(layouts(dropRepeatedPanes(split, samples, config, [])), ["split 0-6"]);
  });

  it("keeps the split the user asked for", () => {
    assert.deepEqual(layouts(drop(shot(0, 6, [speaker, portrait]), [], 6, true)), ["split 0-6"]);
  });

  it("decides shot by shot, and joins the crop to the close-up beside it", () => {
    const samples = [...shot(0, 4, twoShot), ...shot(4, 8, [speaker, portrait]), ...shot(8, 12, closeUp)];
    assert.deepEqual(layouts(segmentLayouts(samples, config, [4, 8], 12)), ["split 0-8", "face 8-12"]);
    const segs = drop(samples, [4, 8], 12);
    assert.deepEqual(layouts(segs), ["split 0-4", "face 4-12"]);
    const xs = segs[1]?.decision.track ?? [];
    assert.ok(xs.some((p) => p.t < 8 && Math.abs(p.x - 0.5) < 0.02) && xs.some((p) => p.t > 8 && Math.abs(p.x - 0.47) < 0.02));
  });
});
