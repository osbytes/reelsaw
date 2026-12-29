/**
 * Tripod camera: it cuts, never pans, across a scene cut or a face that jumps (a cut the detector missed), holds still
 * while a sway keeps the face inside the 9:16 window and its margin, and covers an excursion with one eased move.
 * Run: pnpm --filter @reelsaw/server test
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  tripodTrack,
  trackBreaks,
  localTrack,
  segmentLayouts,
  sparseTrack,
  piecewiseExpr,
  cropView,
  cropMotion,
  trackAt,
  TRIPOD,
  type FaceSample,
} from "../src/pipeline/layout.js";

const at = (t: number, cx: number): FaceSample => {
  const box = { x1: cx - 0.08, x2: cx + 0.08, y1: 0.2, y2: 0.55, score: 0.9 };
  return { t, box, boxes: [box] };
};
const run = (fn: (t: number) => number, n = 60) => Array.from({ length: n }, (_, i) => at(i / 4, fn(i / 4)));

describe("tripod", () => {
  it("snaps to the face after a jump instead of panning there", () => {
    const s = run((t) => (t < 7.5 ? 0.76 : 0.51));
    const tr = tripodTrack(s, []);
    const after = tr.find((p) => p.t >= 7.5)!;
    assert.ok(Math.abs(after.x - 0.51) < 0.02, `x ${after.x}`);
    assert.ok(tr.every((p) => p.t < 7.4 || Math.abs(p.x - 0.51) < 0.02 || p.t > 7.6 || Math.abs(p.t - 7.497) < 0.005)); // the hold point just before the cut
  });

  it("does not average across a scene cut", () => {
    const s = run((t) => (t < 7.4 ? 0.76 : 0.51));
    const tr = tripodTrack(s, [7.4]);
    assert.ok(tr.filter((p) => p.t >= 7.5).every((p) => Math.abs(p.x - 0.51) < 0.02));
  });

  it("a one-frame flip to another box is not a cut", () => {
    const s = run((t) => (t === 5 ? 0.3 : 0.6));
    assert.deepEqual(trackBreaks(s, []), []);
  });

  it("a slow drift is followed in a few eased moves, never letting the face out of the window", () => {
    const s = run((t) => 0.4 + 0.016 * t);
    const tr = tripodTrack(s, []);
    const m = cropMotion(tr, s, cropView("face", 0.35));
    assert.equal(m.inView, 1);
    assert.ok(m.movesPerMin <= 16, `${m.movesPerMin} moves a minute`); // 0.24 of the width in 15 s: a handful of moves, not one per sample
    assert.ok(m.maxSpeed <= 0.4, `top speed ${m.maxSpeed}`);
  });

  it("a piece starts at its own first position and holds back to t=0", () => {
    const s = run((t) => (t < 7.5 ? 0.76 : 0.51));
    const tr = tripodTrack(s, []);
    const local = localTrack(tr, 7.5, 15);
    assert.equal(local[0]!.t, 0);
    assert.ok(Math.abs(local[0]!.x - 0.51) < 0.02);
  });

  it("keeps both ends of a hard cut in the crop expression", () => {
    const expr = piecewiseExpr(
      [
        { t: 0, v: 100 },
        { t: 1, v: 100 },
        { t: 1.998, v: 100 },
        { t: 2, v: 600 },
        { t: 3, v: 600 },
        { t: 4, v: 600 },
      ],
      2,
    );
    assert.match(expr, /600/);
    assert.match(expr, /1\.99/);
  });
});

describe("tripod at a cut", () => {
  const cutAt = (cut: number) => run((t) => (t < cut ? 0.3 : 0.7), 24);

  it("steps at the scene cut, not at the first sample after it", () => {
    for (const cut of [2.02, 2.1, 2.249, 2.25]) {
      const tr = tripodTrack(cutAt(cut), [cut]);
      assert.ok(Math.abs(trackAt(tr, cut - 0.01).x - 0.3) < 0.02, `before ${cut}`);
      assert.ok(Math.abs(trackAt(tr, cut).x - 0.7) < 0.02, `at ${cut}`);
    }
  });

  it("takes a face jump right before a scene cut as that cut", () => {
    // the sample at 2.0 already shows the next shot: the detector timed the cut 30 ms late
    const s = cutAt(2);
    assert.deepEqual(trackBreaks(s, [2.03]), [{ from: 2, cut: 2.03 }]);
    assert.ok(Math.abs(trackAt(tripodTrack(s, [2.03]), 2.02).x - 0.3) < 0.02);
    // with no scene cut near, the cut is somewhere between the two samples
    assert.deepEqual(trackBreaks(s, [4]).at(0), { from: 2, cut: 1.875 });
  });

  it("draws the step between output frames, on the clip's clock and on a piece's", () => {
    const tr = tripodTrack(cutAt(2.24), [2.24]);
    // the source frame at 2.24 s goes to output frame 67 (2.2333 s)
    for (const start of [0, 1.013]) {
      const zero = Math.round(start * 30) / 30;
      const local = localTrack(tr, start, 5);
      assert.ok(Math.abs(trackAt(local, 66 / 30 - zero).x - 0.3) < 0.02, `frame 66 from ${start}`);
      assert.ok(Math.abs(trackAt(local, 67 / 30 - zero).x - 0.7) < 0.02, `frame 67 from ${start}`);
    }
  });

  it("joins shots of one layout with a step, not a slide", () => {
    const s = cutAt(3.1);
    const segs = segmentLayouts(s, { LAYOUT_MIN_FACE_RATIO: 0.35, LAYOUT_MIN_FACE_SIZE: 0.12 }, [3.1], 6);
    assert.equal(segs.length, 1);
    const track = segs[0]!.decision.track;
    assert.ok(Math.abs(trackAt(track, 3.09).x - 0.3) < 0.02);
    assert.ok(Math.abs(trackAt(track, 3.1).x - 0.7) < 0.02);
  });

  it("keeps every step in the editor preview's track", () => {
    const tr = tripodTrack(cutAt(3.1), [3.1]);
    const preview = sparseTrack(tr, 0, 6, 100).map(([t, x]) => ({ t, x, y: 0 }));
    assert.ok(Math.abs(trackAt(preview, 103.09).x - 0.3) < 0.02);
    assert.ok(Math.abs(trackAt(preview, 103.1).x - 0.7) < 0.02);
  });

  it("never thins a hard cut out of a long crop expression, nor nests past what ffmpeg parses", () => {
    // 80 cuts, a point every quarter second in between
    const pts = Array.from({ length: 80 }, (_, k) => [0, 0.25, 0.5, 0.75, 0.997].map((d) => ({ t: k + d, v: k % 2 ? 600 : 100 + d * 20 }))).flat();
    const expr = piecewiseExpr(pts, 2).replaceAll("\\,", ",");
    let depth = 0;
    let deepest = 0;
    for (const ch of expr) {
      if (ch === "(") deepest = Math.max(deepest, ++depth);
      if (ch === ")") depth--;
    }
    assert.ok(deepest < 40, `${deepest} deep`);
    const at = new Function("t", `const lt=(a,b)=>a<b?1:0, iff=(c,a,b)=>c?a:b; return ${expr.replaceAll("if(", "iff(")}`) as (t: number) => number;
    for (let k = 1; k < 80; k++) {
      assert.ok(Math.abs(at(k - 0.004) - pts[k * 5 - 1]!.v) < 1, `before cut ${k}`);
      assert.ok(Math.abs(at(k) - pts[k * 5]!.v) < 1, `at cut ${k}`);
    }
  });
});

describe("tripod dead zone", () => {
  const view = cropView("face", 0.35); // ~0.316 of a 16:9 source
  const monotonic = (tr: Array<{ t: number }>) => tr.every((p, i) => p.t >= (tr[i - 1]?.t ?? p.t));

  it("sizes the window from the frame: 9:16 of a 16:9 or 4:3 source, the whole of a vertical one", () => {
    assert.ok(Math.abs(cropView("face", 0.2) - 0.316) < 0.001);
    assert.ok(Math.abs(cropView("face", 0.2, 4 / 3) - 0.422) < 0.001);
    assert.equal(cropView("face", 0.2, 9 / 16), 1);
    // a split pane is sized to the face: small faces get a narrower window than the face crop
    assert.ok(cropView("split", 0.1) < cropView("face", 0.1));
  });

  it("holds still while a head and body sway keeps the face inside the margin", () => {
    // +-0.04 of the width, twice a second, around 0.5: the reported podcast sway
    const s = run((t) => 0.5 + 0.04 * Math.sin(t * Math.PI), 120);
    const tr = tripodTrack(s, []);
    const xs = new Set(tr.map((p) => p.x));
    assert.equal(xs.size, 1, `moved through ${[...xs].join(", ")}`);
    const m = cropMotion(tr, s, view);
    assert.equal(m.movesPerMin, 0);
    assert.equal(m.inMargin, 1);
  });

  it("covers an excursion out of the margin with one move, started before the face reaches it", () => {
    // the face sits at 0.4, steps over to 0.52 at 5 s for four seconds (rocking +-0.015 there), then comes back
    // (walking there and back over half a second instead of jumping: a jump would be a cut)
    const s = run((t) => {
      if (t >= 4.5 && t < 5) return 0.4 + (0.12 * (t - 4.5)) / 0.5;
      if (t >= 9 && t < 9.5) return 0.52 - (0.12 * (t - 9)) / 0.5;
      return t >= 5 && t < 9 ? 0.52 + 0.015 * Math.sin(t * 6) : 0.4;
    }, 60);
    const tr = tripodTrack(s, []);
    const m = cropMotion(tr, s, view);
    assert.equal(m.inView, 1);
    assert.equal(Math.round((m.movesPerMin * 14.75) / 60), 2, `${m.movesPerMin} moves a minute`); // out and back: two moves
    // the camera is already under way when the face leaves the margin
    const home = tr[0]?.x ?? NaN;
    const firstMove = tr.find((p) => p.x !== home)?.t ?? Infinity;
    const leaves = s.find((q) => q.box && Math.abs((q.box.x1 + q.box.x2) / 2 - home) > view / 2 - TRIPOD.margin * view - 0.08)?.t ?? -Infinity;
    assert.ok(firstMove <= leaves, `moves at ${firstMove}, face leaves the margin at ${leaves}`);
    // and does not creep while the face rocks at the far side
    const mid = tr.filter((p) => p.t >= 6.5 && p.t <= 8.5);
    assert.equal(new Set(mid.map((p) => p.x)).size, 1);
  });

  it("keeps points in time order when a move runs into a cut", () => {
    // the face steps over the margin just before a scene cut: the move is cut short, the next shot starts on time
    const s = run((t) => (t < 4 ? 0.4 + (t > 3.5 ? 0.06 : 0) : 0.7), 40);
    const tr = tripodTrack(s, [4]);
    assert.ok(monotonic(tr));
    assert.ok(Math.abs(trackAt(tr, 4.25).x - 0.7) < 0.03);
  });

  it("measures a still path as no motion", () => {
    const s = run(() => 0.5, 40);
    const m = cropMotion(tripodTrack(s, []), s, view);
    assert.deepEqual([m.panPerMin, m.movesPerMin, m.inView, m.inMargin], [0, 0, 1, 1]);
  });
});

describe("tripod chase", () => {
  const view = cropView("face", 0.35);
  // stands at `from`, walks to `to` at `speed` source widths a second from 5 s, then stands there
  const walk = (from: number, to: number, speed: number) =>
    run((t) => {
      const gone = Math.max(0, t - 5) * speed;
      return gone >= Math.abs(to - from) ? to : from + Math.sign(to - from) * gone;
    }, 60).map((s) => {
      // one person: the same face track all the way, so a step is never read as a cut
      const boxes = s.boxes.map((b) => ({ ...b, track: 1 }));
      return { ...s, box: boxes[0] ?? null, boxes };
    });

  for (const [from, to, speed] of [
    [0.75, 0.25, 0.4],
    [0.25, 0.75, 0.4],
    [0.6, 0.3, 0.5],
  ] as const)
    it(`keeps someone walking from ${from} to ${to} at ${speed} widths a second in the window`, () => {
      const s = walk(from, to, speed);
      const m = cropMotion(tripodTrack(s, []), s, view);
      assert.equal(m.inView, 1);
      assert.ok(m.maxSpeed <= 0.625, `top speed ${m.maxSpeed}`);
    });

  it("does not hurry a move that keeps the face in the window", () => {
    const s = walk(0.4, 0.55, 0.15);
    const m = cropMotion(tripodTrack(s, []), s, view);
    assert.equal(m.inView, 1);
    assert.ok(m.maxSpeed <= TRIPOD.panSpeed * 1.5 + 0.01, `top speed ${m.maxSpeed}`); // a smoothstep peaks at 1.5x its average
  });
});
