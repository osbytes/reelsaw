/**
 * Freeze layers (docs/specs/freeze.md): the body holds the frame it had when a freeze window opens, the
 * banner plays over it, and the body continues where it stopped — the window's content is delayed, never
 * dropped. Pure piece-plan and graph-shape checks; no media files needed.
 * Run: node --import tsx --test test/freeze-overlay.test.ts
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { freezePieces, jumpCutGraph, HOLD_SRC_SEC } from "../src/pipeline/render.js";
import { freezeLayerIdle, freezeWindows, renderedSec } from "@reelsaw/shared";

const piece = (start: number, end: number, holdSec?: number) => ({ start, end, ...(holdSec ? { holdSec } : {}) });

/** Every kept second the plan shows, in order (holds expand to their length). */
const spans = (pieces: Array<{ start: number; end: number; holdSec?: number }>): string[] =>
  pieces.flatMap((pc) => (pc.holdSec ? [`hold@${pc.start.toFixed(2)}x${pc.holdSec.toFixed(2)}`] : [`${pc.start.toFixed(2)}-${pc.end.toFixed(2)}`]));

describe("freezePieces", () => {
  it("holds mid-piece: the window's content follows the hold, nothing is dropped", () => {
    const { pieces, holds } = freezePieces([piece(0, 10)], [{ start: 4, end: 6 }], null);
    assert.deepEqual(spans(pieces), ["0.00-4.00", `hold@4.00x2.00`, "4.00-6.00", "6.00-10.00"]);
    assert.deepEqual(holds, [{ at: 4, end: 6, sec: 2 }]);
    // output length = the body plus the hold
    const len = pieces.reduce((n, pc) => n + (pc.holdSec ?? pc.end - pc.start), 0);
    assert.equal(len, 12);
  });

  it("splits at layout boundaries inside the window and keeps every fragment", () => {
    const { pieces, holds } = freezePieces([piece(0, 3), piece(3, 6), piece(6, 10)], [{ start: 2.5, end: 6.5 }], null);
    assert.deepEqual(spans(pieces), ["0.00-2.50", `hold@2.50x4.00`, "2.50-3.00", "3.00-6.00", "6.00-6.50", "6.50-10.00"]);
    assert.equal(holds[0]?.sec, 4);
    const kept = pieces.filter((pc) => !pc.holdSec).reduce((n, pc) => n + pc.end - pc.start, 0);
    assert.equal(kept, 10);
  });

  it("a window opening inside a cut stops at the next kept piece and holds there", () => {
    // keep = [0, 2) ∪ [5, 10): a window at [3, 7) opens on the frame at 5
    const { pieces, holds } = freezePieces([piece(0, 2), piece(5, 10)], [{ start: 3, end: 7 }], null);
    assert.deepEqual(spans(pieces), ["0.00-2.00", `hold@5.00x2.00`, "5.00-7.00", "7.00-10.00"]);
    assert.deepEqual(holds, [{ at: 5, end: 7, sec: 2 }]);
  });

  it("a window shorter than the hold minimum renders as an ordinary overlay, not a freeze", () => {
    const { pieces, holds } = freezePieces([piece(0, 10)], [{ start: 4, end: 4.15 }], null);
    assert.deepEqual(pieces, [piece(0, 10)]);
    assert.deepEqual(holds, []);
  });

  it("a window inside the cold open's span is skipped", () => {
    const teaser = { start: 0, end: 3 };
    const { pieces, holds } = freezePieces(
      [piece(0, 10)],
      [
        { start: 1, end: 4 },
        { start: 5, end: 7 },
      ],
      teaser,
    );
    assert.equal(holds.length, 1);
    assert.deepEqual(holds, [{ at: 5, end: 7, sec: 2 }]);
    assert.ok(!pieces.some((pc) => pc.holdSec && pc.start < 3));
  });

  it("overlapping windows merge into one hold through mergeRanges upstream; two sequential holds shift the second", () => {
    const { pieces, holds } = freezePieces(
      [piece(0, 10)],
      [
        { start: 1, end: 3 },
        { start: 6, end: 8 },
      ],
      null,
    );
    assert.deepEqual(spans(pieces), ["0.00-1.00", `hold@1.00x2.00`, "1.00-3.00", "3.00-6.00", `hold@6.00x2.00`, "6.00-8.00", "8.00-10.00"]);
    assert.equal(holds.length, 2);
    const len = pieces.reduce((n, pc) => n + (pc.holdSec ?? pc.end - pc.start), 0);
    assert.equal(len, 14);
  });

  it("a window past the body's end does nothing", () => {
    const { pieces, holds } = freezePieces([piece(0, 10)], [{ start: 10, end: 14 }], null);
    assert.deepEqual(pieces, [piece(0, 10)]);
    assert.deepEqual(holds, []);
  });
});

describe("jumpCutGraph with a hold piece", () => {
  const chainOf = () => "null";
  it("holds one cloned frame for the window and plays silence of the same length", () => {
    const graph = jumpCutGraph([piece(0, 4), piece(4, 4 + HOLD_SRC_SEC, 2), piece(4, 10)], 10, ["[0:v]", "[0:v]", "[0:v]"], chainOf, "", {
      rate: 44100,
      channels: 1,
    });
    // the held frame: one frame trimmed, cloned for the rest of the hold, clamped to the hold's length
    assert.match(graph, /trim=start=4\.000:end=4\.033,setpts=PTS-STARTPTS,tpad=stop_mode=clone:stop_duration=1\.967,trim=duration=2\.000/);
    // the hold's audio is silence shaped like the source's, XF longer for the crossfade (not the last piece)
    assert.match(graph, /anullsrc=r=44100:cl=mono,atrim=end=2\.020/);
    // the window's own content still plays, after the hold
    assert.match(graph, /trim=start=4\.000:end=10\.000/);
    // three video pieces still concat
    assert.match(graph, /concat=n=3:v=1:a=0/);
  });

  it("keeps the sound as long as the picture across holds (crossfades consume the overlaps)", () => {
    const XF = 0.02;
    for (const plan of [
      [piece(0, 4), piece(4, 4 + HOLD_SRC_SEC, 2), piece(4, 10)],
      [piece(0, 3), piece(3, 3 + HOLD_SRC_SEC, 1.5), piece(3, 6), piece(6, 6 + HOLD_SRC_SEC, 2.5)],
    ]) {
      const graph = jumpCutGraph(
        plan,
        10,
        plan.map(() => "[0:v]"),
        chainOf,
      );
      const audio = graph
        .split(";")
        .map((p) => /atrim=(?:start=([\d.]+):)?end=([\d.]+),asetpts=PTS-STARTPTS\[a\d+\]$/.exec(p))
        .filter((m): m is RegExpExecArray => !!m)
        .reduce((n, m) => n + Number(m[2]) - Number(m[1] ?? 0), 0);
      const video = plan.reduce((n, pc) => n + (pc.holdSec ?? pc.end - pc.start), 0);
      assert.ok(Math.abs(audio - XF * (plan.length - 1) - video) < 0.002, `audio ${audio} vs video ${video}`);
    }
  });

  it("a normal piece is unchanged when no hold is present", () => {
    const graph = jumpCutGraph([piece(0, 10)], 10, ["[0:v]"], chainOf);
    assert.doesNotMatch(graph, /tpad/);
    assert.match(graph, /\[0:a\]atrim=start=0\.000:end=10\.000/);
  });
});

describe("freezeWindows (shared: the render and the editor preview hold the same spans)", () => {
  const asset = (id: string, start: number, end: number, freeze?: boolean) => ({
    kind: "asset" as const,
    id,
    assetId: "a",
    start,
    end,
    x: 0.5,
    y: 0.5,
    ...(freeze ? { freeze } : {}),
  });
  const clip = { startSec: 100, endSec: 130 };

  it("clamps to the clip, merges overlaps and ignores layers that do not freeze", () => {
    const ws = freezeWindows([asset("a", 95, 102, true), asset("b", 101.5, 104, true), asset("c", 110, 112), asset("d", 120, 125, true)], clip);
    assert.deepEqual(ws, [
      { start: 100, end: 104 },
      { start: 120, end: 125 },
    ]);
  });

  it("drops a window that reaches into the cold open", () => {
    const ws = freezeWindows([asset("a", 101, 103, true), asset("b", 120, 122, true)], clip, { startSec: 102, endSec: 108 });
    assert.deepEqual(ws, [{ start: 120, end: 122 }]);
  });

  it("says why a freeze layer pauses nothing: too short in the clip, or in the cold open", () => {
    const teaser = { startSec: 102, endSec: 108 };
    const holds = asset("a", 120, 122, true);
    const short = asset("b", 125, 125.1, true);
    const outside = asset("c", 131, 135, true);
    const cold = asset("d", 101, 103, true);
    const off = asset("e", 110, 112);
    const all = [holds, short, outside, cold, off];
    assert.equal(freezeLayerIdle(holds, all, clip, teaser), null);
    assert.equal(freezeLayerIdle(off, all, clip, teaser), null);
    assert.equal(freezeLayerIdle(short, all, clip, teaser), "short");
    assert.equal(freezeLayerIdle(outside, all, clip, teaser), "short");
    assert.equal(freezeLayerIdle(cold, all, clip, teaser), "cold-open");
    // without a cold open the same layer holds
    assert.equal(freezeLayerIdle(cold, all, clip, null), null);
    // a short layer merged into a long window holds with it
    const joined = asset("f", 121.9, 122.0, true);
    assert.equal(freezeLayerIdle(joined, [...all, joined], clip, teaser), null);
  });
});

describe("renderedSec", () => {
  it("is the source span before a render, and the file's own length after", () => {
    assert.equal(renderedSec({ startSec: 10, endSec: 70 }), 60);
    const diagnostics = { outDurationSec: 62.5, bumpers: { introSec: 2, outroSec: 3 }, teaser: { sec: 4 } } as Parameters<typeof renderedSec>[0]["diagnostics"];
    assert.equal(renderedSec({ startSec: 10, endSec: 70, diagnostics }), 71.5);
  });
});
