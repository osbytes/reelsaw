/**
 * A forced face crop ("Follow speaker", a project's `reframe: face`) over a two-person shot: the crop shows the
 * person at the centre of the stage, not whichever face sits on the left (a drummer behind a stand-up), and
 * active speaker detection may still move it to the one talking. No database, no models.
 * Run: node --import tsx --test test/forced-face-seat.test.ts
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { forcedDecision, leadSeat, trackCenter, type FaceSample, type ResolvedSegment } from "../src/pipeline/layout.js";
import { asksWhoTalks, followSpeakers, speakerPlan, type SpeakerTimeline } from "../src/pipeline/speaker.js";
import type { FaceBox } from "../src/vision/faces.js";

const config = { LAYOUT_MIN_FACE_RATIO: 0.6, LAYOUT_MIN_FACE_SIZE: 0.18, srcAspect: 16 / 9 };
const box = (cx: number, cy: number, h: number, track: number): FaceBox => ({
  x1: cx - h * 0.35,
  x2: cx + h * 0.35,
  y1: cy - h / 2,
  y2: cy + h / 2,
  score: 0.99,
  track,
});
/** 4 fps samples over [0, to) with the given boxes, sorted largest first as the sampler does */
function shot(to: number, boxes: FaceBox[]): FaceSample[] {
  const sorted = boxes.slice().sort((a, b) => b.y2 - b.y1 - (a.y2 - a.y1));
  const out: FaceSample[] = [];
  for (let t = 0; t < to - 1e-9; t += 0.25) out.push({ t: Number(t.toFixed(2)), box: sorted[0] ?? null, boxes: sorted });
  return out;
}
// the two Kill Tony shots that framed the drummer: drummer left and behind, comic at the mic in the middle
const drummerLow = box(0.225, 0.282, 0.167, 1);
const comicA = box(0.479, 0.219, 0.197, 2);
const drummerHigh = box(0.136, 0.114, 0.167, 1);
const comicB = box(0.496, 0.253, 0.172, 2);
const timeline = (t: Partial<SpeakerTimeline>): SpeakerTimeline => ({ runs: [], confidence: 0, talk: [0, 0], frames: 250, method: "model", ...t });
const forcedSegment = (samples: FaceSample[], manual = false, adjust?: ResolvedSegment["adjust"]): ResolvedSegment => ({
  start: 0,
  end: 20,
  manual,
  adjust,
  decision: forcedDecision(samples, "face", config, []),
});

describe("forced face crop over two people", () => {
  for (const [name, drummer, comic] of [
    ["drummer lower and smaller", drummerLow, comicA],
    ["drummer high in the frame, about the comic's size", drummerHigh, comicB],
  ] as const) {
    it(`shows the comic at the centre, not the drummer on the left (${name})`, () => {
      const d = forcedDecision(shot(20, [drummer, comic]), "face", config, []);
      assert.equal(d.layout, "face");
      assert.ok(Math.abs(trackCenter(d.track).x - 0.5) < 0.05, `crop at ${trackCenter(d.track).x}`);
      assert.ok(d.reason.startsWith("manual"), d.reason);
      assert.ok(d.track2 && Math.abs(trackCenter(d.track2).x - (drummer.x1 + drummer.x2) / 2) < 0.05, "the drummer is kept as the other seat");
    });
  }

  it("a forced stack's speaker pane shows the comic too, with no second seat", () => {
    const d = forcedDecision(shot(20, [drummerHigh, comicB]), "stack", config, []);
    assert.equal(d.layout, "stack");
    assert.ok(Math.abs(trackCenter(d.track).x - 0.5) < 0.05);
    assert.equal(d.track2, undefined);
  });

  it("in a seated two-shot at equal distance from the centre, the larger face leads", () => {
    const pair = { a: shot(10, [box(0.3, 0.4, 0.2, 1)]), b: shot(10, [box(0.7, 0.4, 0.28, 2)]) };
    assert.equal(leadSeat(pair), 1);
  });

  it("one face alone is untouched: no second seat, plain manual reason", () => {
    const d = forcedDecision(shot(10, [comicA]), "face", config, []);
    assert.equal(d.reason, "manual");
    assert.equal(d.track2, undefined);
  });
});

describe("active speaker detection on a forced face crop", () => {
  const samples = shot(20, [drummerLow, comicA]);

  it("runs for a forced face over two people, not when the user pointed or nudged the crop", () => {
    assert.equal(asksWhoTalks(forcedSegment(samples)), true);
    assert.equal(asksWhoTalks(forcedSegment(samples, true)), true, "a section set to Follow speaker in the editor follows the talker too");
    assert.equal(asksWhoTalks(forcedSegment(samples, false, { subjectX: 0.2 })), false);
    assert.equal(asksWhoTalks(forcedSegment(samples, false, { offsetX: 0.05 })), false);
    assert.equal(asksWhoTalks(forcedSegment(shot(20, [comicA]))), false, "one face: nothing to ask");
  });

  it("follows the talker: the seat that talks gets the crop, the section stays manual", () => {
    const sg = forcedSegment(samples, true);
    // seats are [lead (comic), other (drummer)]; detection says the drummer's seat does all the talking
    const out = followSpeakers(sg, speakerPlan(timeline({ talk: [0.02, 0.5], confidence: 0.6 })));
    assert.equal(out.length, 1);
    const [seg] = out;
    assert.ok(seg);
    assert.equal(seg.decision.layout, "face");
    assert.equal(seg.manual, true);
    assert.equal(seg.decision.track2, undefined);
    assert.ok(Math.abs(trackCenter(seg.decision.track).x - 0.225) < 0.05);
    assert.ok(seg.decision.reason.startsWith("manual; "), seg.decision.reason);
  });

  it("keeps the lead seat (the comic) when detection cannot tell, and drops the other seat", () => {
    const out = followSpeakers(forcedSegment(samples), speakerPlan(timeline({ talk: [0.16, 0.23], confidence: 0.39, runs: [{ start: 0, end: 20, who: 1 }] })));
    assert.equal(out.length, 1);
    const [seg] = out;
    assert.ok(seg);
    assert.equal(seg.decision.layout, "face");
    assert.equal(seg.decision.track2, undefined);
    assert.ok(Math.abs(trackCenter(seg.decision.track).x - 0.479) < 0.05);
  });
});
