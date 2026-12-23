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
import { probeInfo, seekVideoArgs } from "../src/media.js";
import type { StageContext } from "../src/pipeline/common.js";
import { DownloadFailedError } from "../src/pipeline/common.js";
import { buildSparseSource, concatPlan, fillerCuts, joinShape, keptPiece, markPiece, missingSec, playableSec, type PieceKey } from "../src/pipeline/sparse.js";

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

describe("missingSec", () => {
  const span = { startSec: 100, endSec: 400 };
  const probe = (videoSec: number, audioSec: number) => ({ durationSec: Math.max(videoSec, audioSec), videoSec, audioSec });

  it("counts from the shorter stream: a file is as long as its longer one", () => {
    assert.equal(missingSec(probe(126, 156), span, 5000), 174);
    assert.equal(missingSec(probe(126, 300), span, 5000), 174, "the picture alone stopped");
    assert.equal(missingSec(probe(300, 156), span, 5000), 144, "the sound alone stopped");
  });
  it("takes a whole section: a few frames long, a lead-in, or a hair short", () => {
    assert.equal(missingSec(probe(300.03, 300.01), span, 5000), 0);
    assert.equal(missingSec(probe(307.4, 300), span, 5000), 0);
    assert.equal(missingSec(probe(299.5, 300), span, 5000), 0);
  });
  it("lets a stream stop a little early at the end of the video, and only there", () => {
    assert.equal(missingSec(probe(300, 297.9), span, 400), 0);
    assert.ok(missingSec(probe(300, 297.9), span, 5000) > 2);
    assert.equal(missingSec(probe(200, 210), span, 400), 100, "a cut-off last range is still cut off");
  });
  it("falls back on the file's length when the container does not record its streams'", () => {
    assert.equal(missingSec({ durationSec: 300 }, span, 5000), 0);
    assert.equal(missingSec({ durationSec: 120 }, span, 5000), 180);
  });
});

describe("playableSec", () => {
  it("is what a full-quality window reaches: its shorter stream, but the file's length where the video itself ends", () => {
    assert.equal(playableSec({ durationSec: 40, videoSec: 17, audioSec: 40 }, false), 17);
    assert.equal(playableSec({ durationSec: 40, videoSec: 17, audioSec: 40 }, true), 17);
    assert.equal(playableSec({ durationSec: 40, videoSec: 40, audioSec: 37.9 }, true), 40);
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

// an open-GOP High profile piece: after the first, its keyframes are recovery points with no parameter sets of their own
// (YouTube's encodes have them), so a decoder that starts at one needs the piece's parameters from somewhere else
const openGopPiece = (file: string) =>
  run("ffmpeg", [
    ...["-v", "error", "-y", "-f", "lavfi", "-i", "testsrc2=s=320x240:r=30000/1001:d=12", "-f", "lavfi", "-i", "sine=f=440:d=12"],
    ...["-c:v", "libx264", "-profile:v", "high", "-x264-params", "open-gop=1:keyint=60:min-keyint=60:scenecut=0", "-bf", "3"],
    ...["-c:a", "aac", "-video_track_timescale", "30000", file],
  ]);
const GRAY = ["-vf", "scale=32:32,format=gray", "-f", "rawvideo", "-"];
/** The first frame decoded after `seek`, 32×32 gray. */
const frameAt = (file: string, seek: string[]) =>
  spawnSync("ffmpeg", ["-v", "quiet", ...seek, "-i", file, "-map", "0:v:0", "-frames:v", "1", ...GRAY], { maxBuffer: 1 << 20 }).stdout;
/** How far `frame` is from the closest of the piece's own frames around `sec` (mean absolute difference, 0 = the same). */
const offFromPiece = (piece: string, sec: number, frame: Buffer) => {
  const near = spawnSync("ffmpeg", ["-v", "error", "-i", piece, "-ss", (sec - 0.1).toFixed(3), "-t", "0.2", "-map", "0:v:0", ...GRAY], {
    maxBuffer: 1 << 20,
  }).stdout;
  let best = Infinity;
  for (let o = 0; o + 1024 <= near.length; o += 1024) {
    let d = 0;
    for (let i = 0; i < 1024; i++) d += Math.abs((near[o + i] ?? 0) - (frame[i] ?? 0));
    best = Math.min(best, d / 1024);
  }
  return best;
};

describe("seekVideoArgs", () => {
  it("seeks the pre-roll early and moves the clock back by it, so the output still starts at the time asked for", () => {
    assert.deepEqual(seekVideoArgs(4937.85, 24.52), ["-ss", "4927.850", "-itsoffset", "-10.000", "-t", "24.520"]);
    assert.deepEqual(seekVideoArgs(3, 5), ["-ss", "0.000", "-itsoffset", "-3.000", "-t", "5.000"]);
    assert.deepEqual(seekVideoArgs(0, 5), ["-t", "5.000"]);
    assert.deepEqual(seekVideoArgs(12), ["-ss", "2.000", "-itsoffset", "-10.000"]);
  });
});

describe("a seek onto a recovery point after filler", { skip: !hasFfmpeg && "needs ffmpeg and ffprobe" }, () => {
  // the recovery point at piece time 4 s, and a time just past it: a plain seek starts the decoder there
  const pieceSec = 4.5;

  it("decodes the piece's own picture in a join, because every part carries its parameters on its keyframes", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "reelsaw-sparse-"));
    const piece = path.join(dir, "piece-0.mp4");
    openGopPiece(piece);
    const out = await buildSparseSource(stageContext(), [{ path: piece, startSec: 10, endSec: 22 }], 30, dir);
    // filler first: the file's stored parameters are the filler's Baseline ones
    assert.match(run("ffprobe", ["-v", "error", "-select_streams", "v:0", "-show_entries", "stream=profile", "-of", "csv=p=0", out]), /Baseline/);
    const off = offFromPiece(piece, pieceSec, frameAt(out, ["-ss", (10 + pieceSec).toFixed(3)]));
    assert.ok(off < 1, `the picture is the piece's (off by ${off})`);
  });

  it("decodes the piece's own picture, in step with the sound, with seekVideoArgs on a join made before the parts carried them", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "reelsaw-sparse-"));
    const piece = path.join(dir, "piece.mp4");
    openGopPiece(piece);
    // the join as it was: a Baseline filler first, then the piece, stream copied
    const filler = path.join(dir, "filler.mp4");
    run("ffmpeg", [
      ...["-v", "error", "-y", "-f", "lavfi", "-i", "color=c=black:s=320x240:r=30000/1001", "-f", "lavfi", "-i", "anullsrc=r=44100:cl=mono", "-t", "11"],
      ...["-c:v", "libx264", "-preset", "ultrafast", "-tune", "stillimage", "-pix_fmt", "yuv420p", "-c:a", "aac", "-video_track_timescale", "30000", filler],
    ]);
    const list = path.join(dir, "old.txt");
    await fs.writeFile(
      list,
      `file '${filler}'
outpoint 10
file '${piece}'
outpoint 12
`,
    );
    const old = path.join(dir, "old.mp4");
    run("ffmpeg", ["-v", "error", "-y", "-f", "concat", "-safe", "0", "-i", list, "-c", "copy", old]);

    // a plain seek starts the decoder at the recovery point with the filler's parameters: garbage
    const plain = offFromPiece(piece, pieceSec, frameAt(old, ["-ss", (10 + pieceSec).toFixed(3)]));
    assert.ok(plain > 10, `a plain seek decodes the recovery point with the filler's parameters (off by ${plain})`);

    const off = offFromPiece(piece, pieceSec, frameAt(old, seekVideoArgs(10 + pieceSec)));
    assert.ok(off < 1, `the picture is the piece's (off by ${off})`);
    // a clip cut there: picture and sound as long as asked for
    const clip = path.join(dir, "clip.mp4");
    run("ffmpeg", ["-v", "error", "-y", ...seekVideoArgs(10 + pieceSec, 3), "-i", old, "-c:v", "libx264", "-preset", "ultrafast", "-c:a", "aac", clip]);
    const streams = JSON.parse(run("ffprobe", ["-v", "error", "-show_entries", "stream=codec_type,duration", "-of", "json", clip])) as {
      streams: Array<{ codec_type: string; duration: string }>;
    };
    for (const st of streams.streams) assert.ok(Math.abs(Number(st.duration) - 3) < 0.1, `${st.codec_type} is ${st.duration} s`);
  });
});

describe("a range cut off by a dropped connection", { skip: !hasFfmpeg && "needs ffmpeg and ffprobe" }, () => {
  it("is refused by the join, naming the part, instead of leaving the rest of the range black", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "reelsaw-sparse-"));
    const whole = path.join(dir, "piece-0.mp4");
    openGopPiece(whole); // 12 s
    const cut = path.join(dir, "piece-1.mp4");
    run("ffmpeg", ["-v", "error", "-y", "-t", "5", "-i", whole, "-i", whole, "-map", "0:v:0", "-map", "1:a:0", "-c", "copy", cut]);
    const pieces = [
      { path: whole, startSec: 0, endSec: 12 },
      { path: cut, startSec: 20, endSec: 32 },
    ];
    await assert.rejects(buildSparseSource(stageContext(), pieces, 60, dir), (err: unknown) => {
      assert.ok(err instanceof DownloadFailedError, "retried, not failed for good");
      assert.match(err.message, /part 2 of 2 stopped 7 seconds early/);
      return true;
    });
  });
});

describe("keptPiece", () => {
  const key: PieceKey = { url: "https://www.youtube.com/watch?v=abc", span: [590, 720], format: "bv*[height<=1080]+ba" };
  const folder = () => fs.mkdtemp(path.join(os.tmpdir(), "reelsaw-piece-"));
  const whole = async () => true;

  it("keeps a piece an earlier attempt finished, with its info line, so a retry resumes at the part that failed", async () => {
    const dir = await folder();
    await fs.writeFile(path.join(dir, "piece-0.mp4"), "video");
    await markPiece(dir, "piece-0", key, "piece-0.mp4", '{"title":"t"}');
    assert.deepEqual(await keptPiece(dir, "piece-0", key, whole), { path: path.join(dir, "piece-0.mp4"), info: '{"title":"t"}' });
  });

  it("fetches again when the span, format or link changed, the mark is missing, or the file is gone or empty", async () => {
    const dir = await folder();
    assert.equal(await keptPiece(dir, "piece-0", key, whole), null);
    await fs.writeFile(path.join(dir, "piece-0.mp4"), "video");
    await markPiece(dir, "piece-0", key, "piece-0.mp4", null);
    assert.equal(await keptPiece(dir, "piece-0", { ...key, span: [590, 721] }, whole), null);
    assert.equal(await keptPiece(dir, "piece-0", { ...key, format: "worst" }, whole), null);
    assert.equal(await keptPiece(dir, "piece-0", { ...key, url: "https://www.youtube.com/watch?v=other" }, whole), null);
    await fs.writeFile(path.join(dir, "piece-0.mp4"), "");
    assert.equal(await keptPiece(dir, "piece-0", key, whole), null);
    await fs.rm(path.join(dir, "piece-0.mp4"));
    assert.equal(await keptPiece(dir, "piece-0", key, whole), null);
  });

  it("fetches a marked piece again when it does not hold its range, or cannot be read", async () => {
    const dir = await folder();
    await fs.writeFile(path.join(dir, "piece-0.mp4"), "video");
    await markPiece(dir, "piece-0", key, "piece-0.mp4", null);
    assert.equal(await keptPiece(dir, "piece-0", key, async () => false), null);
    assert.equal(
      await keptPiece(dir, "piece-0", key, async () => {
        throw new Error("moov atom not found");
      }),
      null,
    );
  });

  it("never follows a mark out of the project folder", async () => {
    const dir = await folder();
    await fs.writeFile(path.join(dir, "piece-0.done.json"), JSON.stringify({ key, file: "../elsewhere.mp4", info: null }));
    assert.equal(await keptPiece(dir, "piece-0", key, whole), null);
  });
});
