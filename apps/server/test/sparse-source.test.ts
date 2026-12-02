/**
 * A sparse source (pipeline/sparse.ts): the downloaded ranges laid on the source clock with filler between them, and
 * the probe facts a stream-copy join has to match.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { probeInfo } from "../src/media.js";
import type { StageContext } from "../src/pipeline/common.js";
import { buildSparseSource, concatPlan, fillerCuts, joinShape, keptPiece, markPiece, type PieceKey } from "../src/pipeline/sparse.js";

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
      frameRate: "30000/1001",
    };
    assert.deepEqual(joinShape(full), {
      width: 640,
      height: 360,
      videoCodec: "h264",
      audioCodec: "aac",
      sampleRate: 44100,
      channels: 2,
      videoTimescale: 15360,
      frameRate: "30000/1001",
    });
    const { audioCodec: _a, ...noAudio } = full;
    assert.equal(joinShape(noAudio), null);
  });
});

describe("fillerCuts", () => {
  it("covers a gap with whole blocks and the rest", () => {
    assert.deepEqual(fillerCuts(100.5, 30), [30, 30, 30, 10.5]);
    assert.deepEqual(fillerCuts(60, 30), [30, 30]);
    assert.deepEqual(fillerCuts(12, 30), [12]);
  });
});

const hasFfmpeg = spawnSync("ffmpeg", ["-version"]).status === 0 && spawnSync("ffprobe", ["-version"]).status === 0;
const run = (bin: string, args: string[]) => execFileSync(bin, args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], maxBuffer: 1 << 26 });
const probeFile = (file: string) => probeInfo(JSON.parse(run("ffprobe", ["-v", "error", "-print_format", "json", "-show_format", "-show_streams", file])));
// the services buildSparseSource uses, run straight on the machine's ffmpeg
const stageContext = (): StageContext =>
  ({
    projectId: "p",
    signal: new AbortController().signal,
    svc: {
      media: {
        ffprobe: async (file: string) => probeFile(file),
        ffmpeg: async (argv: string[]) => run("ffmpeg", ["-v", "error", ...argv]),
      },
      resources: { withCpu: (_: unknown, fn: (threads: number) => unknown) => fn(1) },
    },
  }) as unknown as StageContext;
// where the picture leaves black and the sound leaves silence: the flash and the beep
const flashAndBeep = (file: string) => {
  const err = spawnSync(
    "ffmpeg",
    ["-hide_banner", "-nostats", "-i", file, "-vf", "blackdetect=d=0.01:pix_th=0.1", "-af", "silencedetect=n=-40dB:d=0.05", "-f", "null", "-"],
    { encoding: "utf8" },
  ).stderr;
  const flash = Number(/black_end:([\d.]+)/.exec(err)?.[1]);
  const beep = Number(/silence_end: ([\d.]+)/.exec(err)?.[1]);
  return { flash, beep };
};

describe("buildSparseSource", { skip: !hasFfmpeg && "needs ffmpeg and ffprobe" }, () => {
  it("joins a piece with lead-in video on the source clock, in sync, at the piece's frame rate", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "reelsaw-sparse-"));
    // a 29.97 fps video, black and silent but for a flash and a beep at 20 s, keyframes 10 s apart
    const v = path.join(dir, "v.mp4");
    const a = path.join(dir, "a.m4a");
    run("ffmpeg", [
      ...["-v", "error", "-y", "-f", "lavfi", "-i"],
      "color=c=black:s=320x240:r=30000/1001:d=40,drawbox=c=white:t=fill:enable='between(t,20,20.1)'",
      ...["-c:v", "libx264", "-g", "300", "-keyint_min", "300", "-sc_threshold", "0", "-video_track_timescale", "30000", v],
    ]);
    run("ffmpeg", [...["-v", "error", "-y", "-f", "lavfi", "-i"], "sine=f=1000:d=40,volume=volume='between(t,20,20.2)':eval=frame", ...["-c:a", "aac", a]]);
    // a section the way yt-dlp cuts one: video and sound seeked apart and stream copied, so the picture starts at the
    // keyframe 7.4 s before the cut (hidden by an edit list) while the sound starts at it
    const piece = path.join(dir, "piece-0.mp4");
    run("ffmpeg", ["-v", "error", "-y", "-ss", "17.4", "-i", v, "-ss", "17.4", "-i", a, "-map", "0:v", "-map", "1:a", "-t", "6", "-c", "copy", piece]);
    const leadIn = Number(
      run("ffprobe", ["-v", "error", "-select_streams", "v:0", "-read_intervals", "%+#1", "-show_entries", "packet=pts_time", "-of", "csv=p=0", piece]).trim(),
    );
    assert.ok(leadIn < -1, `the piece starts with lead-in video (${leadIn})`);

    // filler first, as for a range that does not start the video: the join used to report the filler's 1 fps
    const out = await buildSparseSource(stageContext(), [{ path: piece, startSec: 17.4, endSec: 23.4 }], 70, dir);
    const joined = probeFile(out);
    assert.equal(joined.frameRate, "30000/1001");
    assert.ok(Math.abs(joined.durationSec - 70) < 0.1, `on the source clock (${joined.durationSec})`);
    // where the whole video has them (the beep lands on an audio frame, a little after 20 s)
    const { flash: flashAt } = flashAndBeep(v);
    const { beep: beepAt } = flashAndBeep(a);
    const { flash, beep } = flashAndBeep(out);
    const frame = 1001 / 30000;
    assert.ok(Math.abs(flash - flashAt) <= frame, `the flash at ${flashAt} s (${flash})`);
    assert.ok(Math.abs(beep - beepAt) <= frame, `the beep at ${beepAt} s (${beep})`);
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
