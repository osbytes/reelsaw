/**
 * Text printed on clothes in a fixed camera has no baseline of its own; burned-in text does (`floats`).
 * No stack needed: node --import tsx --test test/overlay-baselines.test.ts
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { baselineShare, floats } from "../src/pipeline/overlays.js";

const line = (cx: number, cy: number, w: number, h = 0.05) => ({ x1: cx - w / 2, x2: cx + w / 2, y1: cy - h / 2, y2: cy + h / 2 });
const frames = Array.from({ length: 30 }, (_, i) => i);
/** the detector's own jitter, under half a percent of the height */
const jitter = (i: number) => 0.003 * Math.sin(i * 2.1);
const region = { x1: 0.2, x2: 0.8, y1: 0.45, y2: 0.95 };

describe("floats", () => {
  it("a two-line shirt print that rides up and down with the wearer", () => {
    // the wearer leans and sits back: 0.06 of the height, a little over one line
    const shirt = frames.flatMap((i) => {
      const y = 0.54 + 0.032 * Math.sin(i * 0.9);
      return [line(0.465, y, 0.09), line(0.46, y + 0.06, 0.05)];
    });
    assert.ok((baselineShare(region, shirt) ?? 1) < 0.75);
    assert.equal(floats(region, shirt), true);
  });

  it("not captions of one and two lines, whatever their length", () => {
    const captions = frames.flatMap((i) => {
      const w = 0.15 + 0.4 * Math.abs(Math.sin(i));
      return i % 2 ? [line(0.5, 0.8 + jitter(i), w)] : [line(0.5, 0.77 + jitter(i), w), line(0.5, 0.83 + jitter(i), w * 0.7)];
    });
    assert.equal(baselineShare(region, captions), 1);
    assert.equal(floats(region, captions), false);
  });

  it("not a logo, nor captions with a few stray boxes", () => {
    assert.equal(
      floats(
        region,
        frames.map((i) => line(0.3, 0.9 + jitter(i), 0.08)),
      ),
      false,
    );
    const stray = [line(0.4, 0.5, 0.05), line(0.6, 0.62, 0.05), line(0.5, 0.7, 0.05)];
    assert.equal(floats(region, [...frames.map((i) => line(0.5, 0.88 + jitter(i), 0.4)), ...stray]), false);
  });

  it("says nothing about a handful of lines", () => {
    const few = [0.5, 0.55, 0.6, 0.65, 0.7].map((y) => line(0.5, y, 0.1));
    assert.equal(baselineShare(region, few), undefined);
    assert.equal(floats(region, few), false);
  });
});
