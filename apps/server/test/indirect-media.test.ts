/**
 * A source that is a playlist or reference list is refused at probe time (media.ts IndirectMediaError). ffmpeg picks
 * its concat demuxer by content, whatever the file is called, and then reads the files the list names next to it; an
 * HLS playlist does the same under an .m3u8 name. Before, such an upload was probed and rendered like a video.
 * The probe cases need ffmpeg/ffprobe on PATH (skipped otherwise, as in scene-range.test.ts).
 */
import { before, describe, it } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createMediaTools, IndirectMediaError, indirectFormat } from "../src/media.js";
import { createLogger } from "../src/log.js";
import type { Config } from "../src/config.js";

const media = createMediaTools(
  { FFMPEG_PATH: "ffmpeg", FFPROBE_PATH: "ffprobe", YTDLP_PATH: "yt-dlp", FFMPEG_ENCODER: "auto" } as Config,
  createLogger({ LOG_LEVEL: "error", LOG_FORMAT: "json" }),
);

const haveFfmpeg = ["ffmpeg", "ffprobe"].every((b) => spawnSync(b, ["-version"], { stdio: "ignore" }).status === 0);

describe("indirect demuxer names", () => {
  it("names the demuxers that read other files or the network", () => {
    assert.equal(indirectFormat("concat"), "concat");
    assert.equal(indirectFormat("hls"), "hls");
    assert.equal(indirectFormat("sdp"), "sdp");
    assert.equal(indirectFormat("mov,mp4,m4a,3gp,3g2,mj2"), undefined);
    assert.equal(indirectFormat("matroska,webm"), undefined);
    assert.equal(indirectFormat(undefined), undefined);
  });
});

describe("indirect media", { skip: haveFfmpeg ? false : "ffmpeg/ffprobe not on PATH" }, () => {
  const dir = haveFfmpeg ? fs.mkdtempSync(path.join(os.tmpdir(), "reelsaw-indirect-")) : "";
  const other = path.join(dir, "other.wav");
  const segment = path.join(dir, "other.ts");
  before(() => {
    for (const out of [other, segment]) {
      const made = spawnSync("ffmpeg", ["-v", "error", "-y", "-f", "lavfi", "-i", "sine=d=2", "-c:a", out.endsWith(".ts") ? "aac" : "pcm_s16le", out]);
      assert.equal(made.status, 0, "ffmpeg could not make the fixture");
    }
  });

  it("refuses a concat list, even named .mp4", async () => {
    const list = path.join(dir, "source.mp4");
    fs.writeFileSync(list, "ffconcat version 1.0\nfile other.wav\n");
    await assert.rejects(media.ffprobe(list), (e) => e instanceof IndirectMediaError && e.format === "concat");
  });

  it("refuses an HLS playlist", async () => {
    const list = path.join(dir, "source.m3u8");
    fs.writeFileSync(list, "#EXTM3U\n#EXT-X-TARGETDURATION:2\n#EXTINF:2,\nother.ts\n#EXT-X-ENDLIST\n");
    await assert.rejects(media.ffprobe(list), IndirectMediaError);
  });

  it("probes ordinary media as before", async () => {
    const info = await media.ffprobe(other);
    assert.equal(info.hasAudio, true);
    assert.ok(info.durationSec > 1.9);
  });
});
