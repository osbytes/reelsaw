/**
 * A forced face crop ("Follow speaker", a project's `reframe: face`): decided shot by shot over everyone in the
 * shot, on the person talking (active speaker detection, else the talker of a neighbouring shot by looks), never
 * a bystander because they sit nearest the centre, and without hopping between faces. No database, no models.
 * Run: node --import tsx --test test/forced-face-seat.test.ts
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { forcedDecision, leadSeat, resolveSegments, shotSeats, shotSpans, trackCenter, type FaceSample, type ResolvedSegment } from "../src/pipeline/layout.js";
import { EASE_SEC, followTalker, followTurns, readsTalker, talkerTrack, type SpeakerTimeline } from "../src/pipeline/speaker.js";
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
/** 4 fps samples over [from, to) with the given boxes, sorted largest first as the sampler does */
function shot(to: number, boxes: FaceBox[] | ((t: number) => FaceBox[]), from = 0): FaceSample[] {
  const out: FaceSample[] = [];
  for (let t = from; t < to - 1e-9; t += 0.25) {
    const bs = (typeof boxes === "function" ? boxes(t) : boxes).slice().sort((a, b) => b.y2 - b.y1 - (a.y2 - a.y1));
    out.push({ t: Number(t.toFixed(2)), box: bs[0] ?? null, boxes: bs });
  }
  return out;
}
// the two Kill Tony shots that framed the drummer: drummer left and behind, comic at the mic in the middle
const drummerLow = box(0.225, 0.282, 0.167, 1);
const comicA = box(0.479, 0.219, 0.197, 2);
const drummerHigh = box(0.136, 0.114, 0.167, 1);
const comicB = box(0.496, 0.253, 0.172, 2);
const read = (t: Partial<SpeakerTimeline>): SpeakerTimeline => ({ runs: [], confidence: 0, talk: [0, 0], frames: 250, method: "model", speech: 0.8, ...t });
const segment = (samples: FaceSample[], start: number, end: number, adjust?: ResolvedSegment["adjust"]): ResolvedSegment => ({
  start,
  end,
  manual: true,
  adjust,
  decision: forcedDecision(
    samples.filter((s) => s.t >= start && s.t < end),
    "face",
    config,
    [],
  ),
});
const must = <T>(v: T | undefined | null): T => {
  assert.ok(v !== undefined && v !== null);
  return v;
};
const maxStep = (track: Array<{ x: number }>) => Math.max(0, ...track.slice(1).map((p, i) => Math.abs(p.x - (track[i]?.x ?? p.x))));
// looks: colour histograms, the comic's white shirt vs the panel's black t-shirts
const look = (bins: Record<number, number>) => Array.from({ length: 64 }, (_, i) => bins[i] ?? 0);
const white = look({ 63: 0.7, 42: 0.2, 0: 0.1 });
const black = look({ 0: 0.8, 21: 0.2 });
const camo = look({ 21: 0.5, 20: 0.3, 0: 0.2 });

describe("forced face crop: the people of a shot", () => {
  for (const [name, drummer, comic] of [
    ["drummer lower and smaller", drummerLow, comicA],
    ["drummer high in the frame, about the comic's size", drummerHigh, comicB],
  ] as const) {
    it(`starts on the comic at the centre, not the drummer on the left (${name})`, () => {
      const d = forcedDecision(shot(20, [drummer, comic]), "face", config, []);
      assert.equal(d.layout, "face");
      assert.ok(Math.abs(trackCenter(d.track).x - 0.5) < 0.05, `crop at ${trackCenter(d.track).x}`);
      assert.ok(d.reason.startsWith("manual"), d.reason);
      assert.equal(d.track2, undefined);
      assert.equal(d.seats?.length, 2, "both people are seats for active speaker detection");
      assert.ok(Math.abs(trackCenter(must(d.seats?.[1]).track).x - (drummer.x1 + drummer.x2) / 2) < 0.05, "the drummer is the second seat");
    });
  }

  it("a forced stack's speaker pane shows the comic too, with no second seat", () => {
    const d = forcedDecision(shot(20, [drummerHigh, comicB]), "stack", config, []);
    assert.equal(d.layout, "stack");
    assert.ok(Math.abs(trackCenter(d.track).x - 0.5) < 0.05);
    assert.equal(d.track2, undefined);
    assert.equal(d.seats, undefined);
  });

  it("in a seated two-shot at equal distance from the centre, the larger face leads", () => {
    const pair = { a: shot(10, [box(0.3, 0.4, 0.2, 1)]), b: shot(10, [box(0.7, 0.4, 0.28, 2)]) };
    assert.equal(leadSeat(pair), 1);
  });

  it("one face alone: one seat, plain manual reason", () => {
    const d = forcedDecision(shot(10, [comicA]), "face", config, []);
    assert.equal(d.reason, "manual");
    assert.equal(d.seats?.length, 1);
  });

  it("a panel of three about the same size is three seats, and the crop does not hop between them", () => {
    // the reported wide shot: host at left with the mic, a woman standing behind in the middle, a man at the desk;
    // the detector's largest face flips between them every few frames
    const wobble = (t: number) => 0.15 + 0.02 * Math.sin(t * 7);
    const samples = shot(20, (t) => [box(0.33, 0.42, wobble(t), 1), box(0.5, 0.25, 0.15, 2), box(0.64, 0.44, 0.3 - wobble(t), 3)]);
    assert.ok(new Set(samples.map((s) => must(s.box).track)).size > 1, "the largest face changes");
    const d = forcedDecision(samples, "face", config, []);
    assert.equal(d.seats?.length, 3);
    assert.ok(maxStep(d.track) < 0.03, `the crop jumps by ${maxStep(d.track)}`);
  });

  it("a person who blinks out of the detector for over a second is one seat, not two", () => {
    const samples = shot(12, (t) => (t >= 4 && t < 5.5 ? [] : [box(0.5, 0.4, 0.2, t < 4 ? 1 : 7)]));
    assert.equal(shotSeats(samples).length, 1);
  });
});

describe("forced face crop: shot by shot", () => {
  it("cuts the section at the scene cuts, a flash cut folded into the shot before", () => {
    assert.deepEqual(shotSpans(0, 40, [6, 17.5, 18.2, 26.8]), [
      [0, 6],
      [6, 18.2],
      [18.2, 26.8],
      [26.8, 40],
    ]);
  });

  it("each shot gets its own people: the close-up's seats never mix with the wide shot's", () => {
    // 0-6 s: the panel shot (comic at the left edge, two men at the desk); 6-20 s: the comic alone at the centre
    const samples = [...shot(6, [box(0.08, 0.4, 0.2, 1), box(0.55, 0.45, 0.2, 2), box(0.76, 0.45, 0.2, 3)]), ...shot(20, [box(0.52, 0.3, 0.22, 4)], 6)];
    const segs = resolveSegments([{ start: 0, end: 20, mode: "face", manual: true }], samples, config, [6], true);
    assert.equal(segs.length, 2);
    assert.equal(must(segs[0]).decision.seats?.length, 3);
    assert.equal(must(segs[1]).decision.seats?.length, 1);
    assert.ok(Math.abs(trackCenter(must(segs[1]).decision.track).x - 0.52) < 0.03);
    assert.ok(segs.every(readsTalker));
  });

  it("a crop the user pointed or nudged is one section across the cuts, not read for a talker", () => {
    const samples = shot(20, [comicA]);
    const segs = resolveSegments([{ start: 0, end: 20, mode: "face", manual: true, adjust: { offsetX: 0.05 } }], samples, config, [6], true);
    assert.equal(segs.length, 1);
    assert.equal(readsTalker(must(segs[0])), false);
  });
});

describe("forced face crop: who it shows", () => {
  const panel = shot(10, [box(0.08, 0.4, 0.2, 1), box(0.55, 0.45, 0.2, 2), box(0.76, 0.45, 0.2, 3)]);
  const stage = shot(20, [box(0.52, 0.3, 0.22, 4)], 10);
  const all = [...panel, ...stage];
  // the panel shot's seats, lead first: 55% (nearest the centre), 76%, 8% (the comic, half out of frame)
  const comicSeat = (sg: ResolvedSegment) => must(sg.decision.seats).findIndex((s) => trackCenter(s.track).x < 0.2);

  it("follows the one talker active speaker detection names", () => {
    const sg = segment(all, 0, 10);
    const k = comicSeat(sg);
    const talk = [0, 0, 0];
    talk[k] = 0.6;
    const [out] = followTalker([sg], new Map([[sg, read({ talk, confidence: 0.6 })]]));
    assert.equal(must(out).decision.layout, "face");
    assert.ok(trackCenter(must(out).decision.track).x < 0.2);
    assert.ok(must(out).decision.reason.startsWith("manual; "), must(out).decision.reason);
    assert.equal(must(out).manual, true);
  });

  it("unsure in the panel shot: the comic talking in the stage shot after it, found by their looks, not the man nearest the centre", () => {
    const a = segment(all, 0, 10);
    const b = segment(all, 10, 20);
    const k = comicSeat(a);
    const looks = must(a.decision.seats).map((_, i) => (i === k ? white : i === 0 ? black : camo));
    const reads = new Map([
      [a, read({ talk: [0.05, 0.02, 0.08], confidence: 0.15, looks })],
      [b, read({ talk: [0.7], confidence: 0.7, looks: [white] })],
    ]);
    const [pa, pb] = followTalker([a, b], reads);
    assert.ok(trackCenter(must(pa).decision.track).x < 0.2, must(pa).decision.reason);
    assert.match(must(pa).decision.reason, /talking in the shot after/);
    assert.ok(Math.abs(trackCenter(must(pb).decision.track).x - 0.52) < 0.03);
  });

  it("unsure with no one to carry over: the whole shot, not a crop on a bystander", () => {
    const a = segment(all, 0, 10);
    const [out] = followTalker([a], new Map([[a, read({ talk: [0.05, 0.02, 0.08], confidence: 0.15 })]]));
    assert.equal(must(out).decision.layout, "fit");
    assert.match(must(out).decision.reason, /no clear talker among 3 people/);
  });

  it("unsure, but one person at the mic dominates the shot: keeps them", () => {
    const sg = segment(shot(10, [drummerHigh, comicB]), 0, 10);
    const [out] = followTalker([sg], new Map([[sg, read({ talk: [0, 0], confidence: 0 })]]));
    assert.equal(must(out).decision.layout, "face");
    assert.ok(Math.abs(trackCenter(must(out).decision.track).x - 0.5) < 0.05);
  });

  it("a lone face that is not talking while someone is (a reaction shot) is shown whole", () => {
    const sg = segment(shot(6, [box(0.5, 0.4, 0.3, 1)]), 0, 6);
    const [out] = followTalker([sg], new Map([[sg, read({ talk: [0.01], confidence: 0.01, speech: 0.9 })]]));
    assert.equal(must(out).decision.layout, "fit");
    const [quiet] = followTalker([sg], new Map([[sg, read({ talk: [0], confidence: 0, speech: 0.1 })]]));
    assert.equal(must(quiet).decision.layout, "face", "no speech to attribute: the face stays");
  });

  it("without a reading (no voice activity model) the shot keeps its lead seat", () => {
    const sg = segment(all, 0, 10);
    const [out] = followTalker([sg], new Map());
    assert.equal(out, sg);
  });
});

describe("forced face crop: no jitter", () => {
  it("a challenger takes the turn only after leading FACE_SWITCH_SEC, not for a one-second interjection", () => {
    const fps = 25;
    const frames = (sec: number) => Math.round(sec * fps);
    // seat 0 talks, seat 1 leads for 1 s, seat 0 again, then seat 1 for 4 s
    const leader = [...Array(frames(5)).fill(0), ...Array(frames(1)).fill(1), ...Array(frames(4)).fill(0), ...Array(frames(4)).fill(1)] as number[];
    const speech = leader.map(() => true);
    const { runs } = followTurns(leader, speech, fps, leader.length / fps, 2.5, 0, 2, 1.5);
    assert.equal(runs.length, 2, JSON.stringify(runs));
    assert.equal(must(runs[1]).who, 1);
    assert.ok(must(runs[1]).start > 11, `switched at ${must(runs[1]).start}`);
    const quick = followTurns(leader, speech, fps, leader.length / fps, 0.5, 0, 2, 0.6).runs;
    assert.ok(quick.length > 2, "the old 0.6 s switch would have cut to the interjection");
  });

  it("three seats: two challengers taking turns at leading do not add up to a switch", () => {
    const leader = Array.from({ length: 100 }, (_, i) => (i % 2 ? 1 : 2));
    const { runs } = followTurns(
      leader,
      leader.map(() => true),
      25,
      4,
      2.5,
      0,
      3,
      1.5,
    );
    assert.deepEqual(
      runs.map((r) => r.who),
      [0],
    );
  });

  it("a change of talker within a shot eases across instead of jumping", () => {
    const seats = forcedDecision(shot(10, [box(0.3, 0.4, 0.2, 1), box(0.7, 0.4, 0.2, 2)]), "face", config, []).seats ?? [];
    const left = seats.findIndex((s) => trackCenter(s.track).x < 0.5);
    const runs = [
      { start: 0, end: 5, who: left },
      { start: 5, end: 10, who: 1 - left },
    ];
    const track = talkerTrack(seats, runs, 0, 10);
    const at = (t: number) => track.reduce((best, p) => (Math.abs(p.t - t) < Math.abs(best.t - t) ? p : best)).x;
    assert.ok(Math.abs(at(4.9) - 0.3) < 0.02);
    assert.ok(at(5 + EASE_SEC / 2) > 0.4 && at(5 + EASE_SEC / 2) < 0.6, "halfway across mid-ease");
    assert.ok(Math.abs(at(5 + EASE_SEC + 0.1) - 0.7) < 0.02);
    assert.ok(maxStep(track) < 0.15, `largest step ${maxStep(track)}`);
  });

  it("turns over a shot become one section on one eased path", () => {
    const samples = shot(10, [box(0.3, 0.4, 0.2, 1), box(0.7, 0.4, 0.2, 2)]);
    const sg = segment(samples, 0, 10);
    const runs = [
      { start: 0, end: 5, who: 0 },
      { start: 5, end: 10, who: 1 },
    ];
    const out = followTalker([sg], new Map([[sg, read({ runs, talk: [0.4, 0.4], confidence: 0.8 })]]));
    assert.equal(out.length, 1);
    assert.equal(must(out[0]).decision.layout, "face");
    assert.ok(maxStep(must(out[0]).decision.track) < 0.15);
  });
});
