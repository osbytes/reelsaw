/**
 * A video whose speech is shorter than the shortest clip allowed fails before the model is asked, with a reason the
 * user can act on. The check must never refuse a transcript that `snapCandidate` could still make a clip from.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { defaultProjectSettings, type TranscriptSegment } from "@reelsaw/shared";
import { snapCandidate, speechFitsShortestClip } from "../src/pipeline/analyze.js";

const candidate = (startSec: number, endSec: number) => ({ title: "t", hook: "h", startSec, endSec, score: 80, reasoning: "", caption: "", hashtags: [] });

/** sentences from `from` to `to`, each `len` s long with a 0.5 s pause between them */
function sentences(from: number, to: number, len: number): TranscriptSegment[] {
  const out: TranscriptSegment[] = [];
  for (let t = from; t + len <= to + 1e-9; t += len + 0.5) out.push({ start: t, end: t + len, text: "" });
  return out;
}

describe("speech shorter than the shortest clip", () => {
  it("a 90 s video with 37 s of speech cannot fill a 45 s clip", () => {
    const segs = [
      { start: 6, end: 24, text: "" },
      { start: 24, end: 38.6, text: "" },
      { start: 39.6, end: 43, text: "" },
    ];
    const r = speechFitsShortestClip(segs, 45);
    assert.equal(r.fits, false);
    assert.equal(Math.round(r.speechSec), 37);
  });

  it("a 19 s video cannot fill a 20 s clip", () => {
    const segs = [
      { start: 0.3, end: 2.1, text: "" },
      { start: 4.7, end: 7.2, text: "" },
      { start: 16.8, end: 17.2, text: "" },
    ];
    assert.equal(speechFitsShortestClip(segs, 20).fits, false);
  });

  it("fits once the speech reaches the minimum", () => {
    assert.equal(speechFitsShortestClip(sentences(0, 30, 4), 20).fits, true);
  });

  it("no speech never fits", () => {
    assert.deepEqual(speechFitsShortestClip([], 5), { fits: false, speechSec: 0 });
  });

  it("whenever it says no, snapCandidate makes no clip from any candidate, even with scene cuts at every edge", () => {
    for (const minClipSeconds of [10, 20, 45, 60]) {
      const settings = { ...defaultProjectSettings, minClipSeconds, maxClipSeconds: minClipSeconds * 2 };
      for (let span = minClipSeconds - 6; span <= minClipSeconds + 1; span += 0.25) {
        for (const len of [0.8, 3, 7]) {
          const offset = 5;
          const segs = sentences(offset, offset + span, len);
          if (!segs.length) continue;
          const verdict = speechFitsShortestClip(segs, minClipSeconds);
          if (verdict.fits) continue;
          // scene cuts just outside every sentence edge: the most room padding and scene snapping can add
          const cuts = segs.flatMap((s) => [s.start - 0.55, s.end + 0.55]);
          const duration = offset + span + 30;
          for (const sg of segs)
            for (const eg of segs) {
              if (eg.end <= sg.start) continue;
              const c = snapCandidate(candidate(sg.start, eg.end), segs, cuts, settings, duration);
              assert.equal(c, null, `min ${minClipSeconds} s, speech ${verdict.speechSec.toFixed(2)} s: snapped ${c?.startSec}–${c?.endSec}`);
            }
        }
      }
    }
  });
});
