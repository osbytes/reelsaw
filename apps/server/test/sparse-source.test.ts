/**
 * A sparse source (pipeline/sparse.ts): the downloaded ranges laid on the source clock with filler between them, and
 * the probe facts a stream-copy join has to match.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { concatPlan, joinShape, keptPiece, markPiece, type PieceKey } from "../src/pipeline/sparse.js";

describe("concatPlan", () => {
  it("fills the gaps before, between and after the ranges, each part cut to its length", () => {
    assert.deepEqual(
      concatPlan(
        [
          { startSec: 100.5, endSec: 170.25 },
          { startSec: 300, endSec: 330 },
        ],
        636,
      ),
      [
        { kind: "filler", sec: 100.5 },
        { kind: "piece", index: 0, sec: 69.75 },
        { kind: "filler", sec: 129.75 },
        { kind: "piece", index: 1, sec: 30 },
        { kind: "filler", sec: 306 },
      ],
    );
  });
  it("needs no filler where a range starts at 0 or ends at the end", () => {
    assert.deepEqual(concatPlan([{ startSec: 0, endSec: 60 }], 60), [{ kind: "piece", index: 0, sec: 60 }]);
  });
});

describe("joinShape", () => {
  it("is what a stream-copy join must match, or null when the probe lacks it", () => {
    const full = {
      durationSec: 30,
      hasAudio: true,
      width: 640,
      height: 360,
      videoCodec: "h264",
      audioCodec: "aac",
      sampleRate: 44100,
      channels: 2,
      videoTimescale: 15360,
    };
    assert.deepEqual(joinShape(full), {
      width: 640,
      height: 360,
      videoCodec: "h264",
      audioCodec: "aac",
      sampleRate: 44100,
      channels: 2,
      videoTimescale: 15360,
    });
    const { audioCodec: _a, ...noAudio } = full;
    assert.equal(joinShape(noAudio), null);
  });
});

describe("keptPiece", () => {
  const key: PieceKey = { url: "https://www.youtube.com/watch?v=abc", span: [590, 720], format: "bv*[height<=1080]+ba" };
  const folder = () => fs.mkdtemp(path.join(os.tmpdir(), "reelsaw-piece-"));

  it("keeps a piece an earlier attempt finished, with its info line, so a retry resumes at the part that failed", async () => {
    const dir = await folder();
    await fs.writeFile(path.join(dir, "piece-0.mp4"), "video");
    await markPiece(dir, "piece-0", key, "piece-0.mp4", '{"title":"t"}');
    assert.deepEqual(await keptPiece(dir, "piece-0", key), { path: path.join(dir, "piece-0.mp4"), info: '{"title":"t"}' });
  });

  it("fetches again when the span, format or link changed, the mark is missing, or the file is gone or empty", async () => {
    const dir = await folder();
    assert.equal(await keptPiece(dir, "piece-0", key), null);
    await fs.writeFile(path.join(dir, "piece-0.mp4"), "video");
    await markPiece(dir, "piece-0", key, "piece-0.mp4", null);
    assert.equal(await keptPiece(dir, "piece-0", { ...key, span: [590, 721] }), null);
    assert.equal(await keptPiece(dir, "piece-0", { ...key, format: "worst" }), null);
    assert.equal(await keptPiece(dir, "piece-0", { ...key, url: "https://www.youtube.com/watch?v=other" }), null);
    await fs.writeFile(path.join(dir, "piece-0.mp4"), "");
    assert.equal(await keptPiece(dir, "piece-0", key), null);
    await fs.rm(path.join(dir, "piece-0.mp4"));
    assert.equal(await keptPiece(dir, "piece-0", key), null);
  });

  it("never follows a mark out of the project folder", async () => {
    const dir = await folder();
    await fs.writeFile(path.join(dir, "piece-0.done.json"), JSON.stringify({ key, file: "../elsewhere.mp4", info: null }));
    assert.equal(await keptPiece(dir, "piece-0", key), null);
  });
});
