/**
 * Automatic framing with a bystander in the shot: a split (or a stack) is for two people who both talk. A
 * second face that never speaks (a band member behind a stand-up, a smaller face in the background) must
 * not keep a split, and one talker gets one steady face crop instead of layouts flipping every few seconds.
 * A real two-person conversation still splits (or follows clear turns). No database, no models.
 * Run: node --import tsx --test test/bystander-framing.test.ts
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  decideLayout,
  segmentLayouts,
  secondPerson,
  holdFaceThroughStacks,
  trackCenter,
  type FaceSample,
  type ResolvedSegment,
} from "../src/pipeline/layout.js";
import { speakerPlan, followSpeakers, type SpeakerTimeline } from "../src/pipeline/speaker.js";
import type { FaceBox } from "../src/vision/faces.js";

const config = { LAYOUT_MIN_FACE_RATIO: 0.6, LAYOUT_MIN_FACE_SIZE: 0.18, srcAspect: 16 / 9 };
const box = (cx: number, h: number, track?: number): FaceBox => ({
  x1: cx - h * 0.35,
  x2: cx + h * 0.35,
  y1: 0.2,
  y2: 0.2 + h,
  score: 0.99,
  ...(track === undefined ? {} : { track }),
});
/** 4 fps samples over [from, to) with the given boxes, largest first */
function shot(from: number, to: number, boxes: FaceBox[]): FaceSample[] {
  const out: FaceSample[] = [];
  for (let t = from; t < to - 1e-9; t += 0.25) out.push({ t: Number(t.toFixed(2)), box: boxes[0] ?? null, boxes });
  return out;
}
const timeline = (t: Partial<SpeakerTimeline>): SpeakerTimeline => ({ runs: [], confidence: 0, talk: [0, 0], frames: 250, method: "model", ...t });
const resolved = (segs: ReturnType<typeof segmentLayouts>): ResolvedSegment[] => segs.map((s) => ({ ...s, manual: false }));
const layouts = (segs: Array<{ start: number; end: number; decision: { layout: string } }>) =>
  segs.map((s) => `${s.decision.layout} ${Number(s.start.toFixed(2))}-${Number(s.end.toFixed(2))}`);

describe("speakerPlan: split only when both people talk", () => {
  it("follows the one talker when the second face never speaks, even with sparse leads (turn confidence under 0.5)", () => {
    // the comic holds the mic in front of the mouth: few clear frames, all theirs; the drummer behind barely leads
    const plan = speakerPlan(timeline({ confidence: 0.37, talk: [0.07, 0.3], runs: [{ start: 0, end: 10.3, who: 1 }] }));
    assert.equal(plan.kind, "solo");
    assert.equal(plan.kind === "solo" && plan.who, 1);
  });

  it("takes the synchrony heuristic's second opinion when the model is ambiguous, and only for the seat the model favours", () => {
    const ambiguous = {
      confidence: 0.39,
      talk: [0.16, 0.23] as [number, number],
      runs: [
        { start: 0, end: 2.92, who: 0 as const },
        { start: 2.92, end: 10.3, who: 1 as const },
      ],
    };
    assert.equal(speakerPlan(timeline(ambiguous)).kind, "split", "the model alone cannot tell");
    const agreed = speakerPlan(timeline({ ...ambiguous, check: { talk: [0.13, 0.62], confidence: 0.74, method: "heuristic" } }));
    assert.deepEqual([agreed.kind, agreed.kind === "solo" && agreed.who], ["solo", 1]);
    const disagreed = speakerPlan(timeline({ ...ambiguous, check: { talk: [0.62, 0.13], confidence: 0.74, method: "heuristic" } }));
    assert.equal(disagreed.kind, "split", "the detectors disagree on who talks: keep both on screen");
  });

  it("keeps a real two-person conversation: clear turns are followed, unclear ones stay split", () => {
    const runs = [
      { start: 0, end: 10.6, who: 0 as const },
      { start: 10.6, end: 18, who: 1 as const },
    ];
    assert.equal(speakerPlan(timeline({ confidence: 1, talk: [0.55, 0.45], runs })).kind, "turns");
    // an interviewer who talks a third of the time is a speaker, not a bystander
    assert.equal(speakerPlan(timeline({ confidence: 1, talk: [0.67, 0.33], runs })).kind, "turns");
    assert.equal(speakerPlan(timeline({ confidence: 0.4, talk: [0.22, 0.18], runs })).kind, "split");
    // the heuristic's sparser leads: the second speaker of a real handover led 0.17 against 0.37
    assert.equal(speakerPlan(timeline({ method: "heuristic", confidence: 0.4, talk: [0.37, 0.17], runs })).kind, "split");
  });

  it("keeps the split when the detector is unsure (a third person, too short)", () => {
    assert.equal(speakerPlan(timeline({})).kind, "split");
  });

  it("does not cut between crops when the clear turns stay on one person all along", () => {
    const plan = speakerPlan(timeline({ confidence: 0.9, talk: [0.5, 0.4], runs: [{ start: 0, end: 12, who: 0 }] }));
    assert.deepEqual([plan.kind, plan.kind === "solo" && plan.who], ["solo", 0]);
  });
});

describe("secondPerson: a much smaller or edge-cut face is a bystander", () => {
  it("ignores a background face much smaller than the main one", () => {
    // a stand-up (0.3 tall) with a band member behind at 0.13: above the absolute second-face floor, under 0.6 of the main face
    const samples = shot(0, 6, [box(0.52, 0.3), box(0.25, 0.13)]);
    assert.equal(secondPerson({ t: 0, box: null, boxes: [box(0.52, 0.3), box(0.25, 0.13)] }, config), undefined);
    assert.equal(decideLayout(samples, config).layout, "face");
  });

  it("ignores a face cut off at the side edge unless it is nearly as big", () => {
    assert.equal(secondPerson({ t: 0, box: null, boxes: [box(0.5, 0.3), box(0.97, 0.2)] }, config), undefined);
    assert.ok(secondPerson({ t: 0, box: null, boxes: [box(0.5, 0.3), box(0.97, 0.26)] }, config));
  });

  it("still splits a two-shot of comparable faces", () => {
    const samples = shot(0, 6, [box(0.31, 0.2), box(0.67, 0.18)]);
    assert.ok(secondPerson({ t: 0, box: null, boxes: [box(0.31, 0.2), box(0.67, 0.18)] }, config));
    assert.equal(decideLayout(samples, config).layout, "split");
  });

  it("picks the largest box as the main face even when `box` is a copy (samples read back from JSON)", () => {
    const s: FaceSample = JSON.parse(JSON.stringify({ t: 0, box: box(0.5, 0.17), boxes: [box(0.5, 0.17)] }));
    assert.equal(secondPerson(s, config), undefined);
  });
});

describe("a stand-up with the drummer behind (the reported Kill Tony clip)", () => {
  // comic (x 0.5, 0.17 tall) and drummer (x 0.27, 0.15: about as big, so geometry cannot tell them apart)
  // for 10 s, then the comic alone and a little smaller (0.16, under the 0.18 face-size floor) to 16 s
  const comic = (h: number) => box(0.5, h, 1);
  const samples = [...shot(0, 10, [comic(0.17), box(0.27, 0.15, 2)]), ...shot(10, 16, [comic(0.16)])];

  it("plans split then stack from the faces alone (the v0.57 result before speaker detection)", () => {
    // the split holds about a second into the one-face stretch (the ±3 s window that bridges a missed face)
    assert.deepEqual(layouts(segmentLayouts(samples, config, [], 16)), ["split 0-11", "stack 11-16"]);
  });

  it("becomes one steady face crop on the comic once speaker detection finds one talker", () => {
    const segs = resolved(segmentLayouts(samples, config, [], 16));
    const plan = speakerPlan(timeline({ confidence: 0.37, talk: [0.07, 0.3], runs: [{ start: 0, end: 10, who: 1 }] }));
    const followed = segs.flatMap((sg) => (sg.decision.layout === "split" ? followSpeakers(sg, plan) : [sg]));
    const out = holdFaceThroughStacks(followed, []);
    assert.deepEqual(layouts(out), ["face 0-16"]);
    const [held] = out;
    assert.ok(held && Math.abs(trackCenter(held.decision.track).x - 0.5) < 0.03, "the crop follows the comic, not the drummer");
  });

  it("keeps the stack across a scene cut (another shot, not the comic stepping back)", () => {
    const segs = resolved(segmentLayouts(samples, config, [10], 16));
    const plan = speakerPlan(timeline({ confidence: 0.37, talk: [0.07, 0.3], runs: [{ start: 0, end: 10, who: 1 }] }));
    const followed = segs.flatMap((sg) => (sg.decision.layout === "split" ? followSpeakers(sg, plan) : [sg]));
    assert.deepEqual(layouts(holdFaceThroughStacks(followed, [10])), ["face 0-10", "stack 10-16"]);
  });

  it("keeps a real two-person conversation split when both talk but turns are unclear", () => {
    const two = resolved(segmentLayouts(shot(0, 12, [box(0.31, 0.2, 1), box(0.67, 0.19, 2)]), config, [], 12));
    assert.deepEqual(layouts(two), ["split 0-12"]);
    const plan = speakerPlan(
      timeline({
        confidence: 0.4,
        talk: [0.22, 0.18],
        runs: [
          { start: 0, end: 6, who: 0 },
          { start: 6, end: 12, who: 1 },
        ],
      }),
    );
    const out = holdFaceThroughStacks(
      two.flatMap((sg) => followSpeakers(sg, plan)),
      [],
    );
    assert.deepEqual(layouts(out), ["split 0-12"]);
  });
});

describe("holdFaceThroughStacks", () => {
  it("does not take over a stack whose face is someone else (another place in the frame)", () => {
    const samples = [...shot(0, 8, [box(0.5, 0.3)]), ...shot(8, 14, [box(0.15, 0.12)])];
    const segs = segmentLayouts(samples, config, [], 14);
    assert.deepEqual(layouts(segs), ["face 0-8", "stack 8-14"]);
  });

  it("leaves a manual stack alone", () => {
    const face: ResolvedSegment = {
      start: 0,
      end: 8,
      manual: false,
      decision: { layout: "face", reason: "", faceRatio: 1, faceSize: 0.17, faceCount: 1, track: [{ t: 0, x: 0.5, y: 0.3 }] },
    };
    const stack: ResolvedSegment = { ...face, start: 8, end: 12, manual: true, decision: { ...face.decision, layout: "stack", faceSize: 0.16 } };
    assert.deepEqual(layouts(holdFaceThroughStacks([face, stack], [])), ["face 0-8", "stack 8-12"]);
  });
});
