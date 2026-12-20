/**
 * A whole video shorter than the project's shortest clip can give no clip. createProject refuses it when the link
 * announces its length and ingest fails it once the file is probed, both with this reason, before the video is
 * transcribed (it used to fail at analyze, after the download and the transcription).
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { SHORTEST_CLIP_FLOOR_SECONDS } from "@reelsaw/shared";
import { sourceShorterThanShortestClip } from "../src/projects/ranges.js";
import { t } from "../src/i18n.js";

const reason = (durationSec: number, minClipSeconds: number) => {
  const d = sourceShorterThanShortestClip(durationSec, minClipSeconds);
  return d ? t(d) : null;
};

describe("a video shorter than the shortest clip", () => {
  it("a 12.7 s video with the default 20 s shortest clip is refused, naming a length that fits", () => {
    assert.equal(reason(12.7, 20), "This video is 12.7 s long, shorter than the shortest clip allowed (20 s). Set the shortest clip to 12 s or less.");
  });

  it("the length it names is one the settings accept and the video can fill", () => {
    for (const durationSec of [5, 5.4, 12.7, 16.1, 19.99, 44.5]) {
      const text = reason(durationSec, 45) ?? "";
      const fit = Number(/Set the shortest clip to (\d+) s/.exec(text)?.[1]);
      assert.ok(fit >= SHORTEST_CLIP_FLOOR_SECONDS && fit <= durationSec, `${durationSec} → ${fit}`);
      assert.equal(sourceShorterThanShortestClip(durationSec, fit), null);
    }
  });

  it("a video shorter than any shortest clip the settings allow says so, without a length to choose", () => {
    assert.equal(reason(3.2, 20), `This video is 3.2 s long, shorter than the shortest clip Reelsaw makes (${SHORTEST_CLIP_FLOOR_SECONDS} s).`);
  });

  it("a video as long as the shortest clip, or longer, is not refused", () => {
    assert.equal(sourceShorterThanShortestClip(20, 20), null);
    assert.equal(sourceShorterThanShortestClip(600, 20), null);
  });

  it("an unknown or empty length is not refused here (other checks own it)", () => {
    assert.equal(sourceShorterThanShortestClip(0, 20), null);
    assert.equal(sourceShorterThanShortestClip(Number.NaN, 20), null);
  });
});
