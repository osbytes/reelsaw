/**
 * A clip whose shots all get the face crop: the crop must change place on the first frame of the new shot. A synthetic
 * video (a white block that jumps across the frame at each cut) goes through the real sampler, layout and ffmpeg crop,
 * and every output frame has to hold the whole block. Needs ffmpeg on PATH (skipped otherwise).
 * Run: node --import tsx --test test/cut-frames.test.ts
 */
import { describe, it, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { samplerFps, seekVideoArgs, CLIP_FPS } from "../src/media.js";
import { localTrack, sampleFaces, segmentLayouts } from "../src/pipeline/layout.js";
import { layoutFilter } from "../src/pipeline/render.js";
import type { FaceDetector } from "../src/vision/faces.js";

const ffmpeg = "ffmpeg";
const haveFfmpeg = spawnSync(ffmpeg, ["-version"], { stdio: "ignore" }).status === 0;
const [W, H] = [640, 360];
const BLOCK = 60;

/** Finds the white block, in place of the face model. */
const detector = {
  detect: async (px: Uint8Array, raster: { w: number; h: number }) => {
    let [x1, x2, y1, y2] = [raster.w, -1, raster.h, -1];
    for (let y = 0; y < raster.h; y++)
      for (let x = 0; x < raster.w; x++)
        if (px[(y * raster.w + x) * 3]! > 128) [x1, x2, y1, y2] = [Math.min(x1, x), Math.max(x2, x), Math.min(y1, y), Math.max(y2, y)];
    return x2 < 0 ? [] : [{ x1: x1 / raster.w, x2: (x2 + 1) / raster.w, y1: y1 / raster.h, y2: (y2 + 1) / raster.h, score: 0.9 }];
  },
  release: async () => {},
} as unknown as FaceDetector;

describe("crop at a cut, frame by frame", { skip: haveFfmpeg ? false : "ffmpeg not on PATH" }, () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "reelsaw-cut-frames-"));
  after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, "shots.mp4");
  // shots of 63, 70, 64 and 73 frames: the cuts fall at four different places between two samples
  const cutsAt = [63, 133, 197].map((n) => n / 30);
  const right = cutsAt.map((c, i) => `${i % 2 ? "-" : "+"}gte(t,${(c - 0.01).toFixed(4)})`).join("");
  const made = spawnSync(
    ffmpeg,
    // prettier-ignore
    [
      "-hide_banner",
      "-loglevel",
      "error",
      "-y",
      "-f",
      "lavfi",
      "-i",
      `color=c=black:s=${W}x${H}:r=30:d=9`,
      "-f",
      "lavfi",
      "-i",
      `color=c=white:s=${BLOCK}x100:r=30:d=9`,
      "-filter_complex",
      `[0:v][1:v]overlay=x='100+380*(${right.slice(1)})':y=80:eval=frame`,
      "-c:v",
      "libx264",
      "-pix_fmt",
      "yuv420p",
      file,
    ],
    { stdio: "inherit" },
  );
  assert.equal(made.status, 0, "ffmpeg could not make the fixture");

  it("samples the picture that is on screen at the sample's time", () => {
    // 4 frames a second: the first sample of the second shot (from 2.1 s) is the one at 2.25 s
    const r = spawnSync(ffmpeg, ["-v", "error", "-i", file, "-vf", `${samplerFps(4)},crop=2:2:120:100,format=gray`, "-f", "rawvideo", "pipe:1"]);
    const onLeft = Array.from({ length: r.stdout.length / 4 }, (_, i) => r.stdout[i * 4]! > 128);
    assert.deepEqual(onLeft.slice(6, 11), [true, true, true, false, false]);
  });

  for (const start of [0, 0.37, 1.005])
    it(`holds the block in every frame of a clip from ${start} s`, async () => {
      const duration = 7.6;
      const cuts = cutsAt.map((c) => Number((c - start).toFixed(3))).filter((c) => c > 0);
      const samples = await sampleFaces(detector, {
        ffmpegPath: ffmpeg,
        threads: 1,
        source: file,
        startSec: start,
        durationSec: duration,
        sampleFps: 4,
        srcAspect: W / H,
      });
      const segs = segmentLayouts(samples, { LAYOUT_MIN_FACE_RATIO: 0.35, LAYOUT_MIN_FACE_SIZE: 0.12, srcAspect: W / H }, cuts, duration);
      assert.deepEqual(
        segs.map((s) => s.decision.layout),
        ["face"],
      );
      const { chain } = layoutFilter("face", W, H, localTrack(segs[0]!.decision.track, 0, duration), [], {});
      const graph = `${chain.replace("[0:v]", `[0:v]fps=${CLIP_FPS},`)},scale=108:192,format=gray[v]`;
      const r = spawnSync(
        ffmpeg,
        ["-v", "error", ...seekVideoArgs(start, duration), "-i", file, "-filter_complex", graph, "-map", "[v]", "-f", "rawvideo", "pipe:1"],
        {
          maxBuffer: 1 << 28,
        },
      );
      assert.equal(r.status, 0, r.stderr.toString());
      const frames = Math.floor(r.stdout.length / (108 * 192));
      assert.ok(frames >= duration * CLIP_FPS - 2, `${frames} frames`);
      // the block is 60 of the crop's 202 source pixels wide: 32 of 108
      const width = (n: number) => r.stdout.subarray((n * 192 + 70) * 108, (n * 192 + 71) * 108).filter((v) => v > 128).length;
      const cutOff = Array.from({ length: frames }, (_, n) => n).filter((n) => width(n) < 30);
      assert.deepEqual(cutOff, [], "frames without the whole block");
    });
});
