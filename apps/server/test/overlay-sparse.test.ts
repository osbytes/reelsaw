/**
 * The text scan of a sparse source looks at the downloaded ranges, not at the black filler between them.
 * No stack needed (the scan itself needs ffmpeg): node --import tsx --test test/overlay-sparse.test.ts
 */
import { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { cutsInFootage, detectOverlays, heldSpans, sampleTimes } from "../src/pipeline/overlays.js";
import { sparseSpans } from "../src/pipeline/sparse.js";
import type { TextDetector } from "../src/vision/text.js";

const inside = (t: number, spans: Array<[number, number]>) => spans.some(([a, b]) => t >= a && t <= b);

describe("sampling a sparse source", () => {
  const spans: Array<[number, number]> = [
    [800, 980],
    [1700, 1840],
    [3900, 4040],
  ];

  it("puts every frame in a downloaded range, in proportion to its length", () => {
    const times = sampleTimes(heldSpans(4800, spans), 92);
    assert.equal(times.length, 92);
    assert.ok(times.every((t) => inside(t, spans)));
    assert.deepEqual(
      spans.map((s) => times.filter((t) => inside(t, [s])).length),
      [36, 28, 28],
    );
  });

  it("samples a whole video as before", () => {
    const n = 160;
    assert.deepEqual(
      sampleTimes(heldSpans(4800)),
      Array.from({ length: n }, (_, i) => ((i + 0.5) / n) * 4800),
    );
    assert.equal(sampleTimes(heldSpans(30)).length, 12);
  });

  it("counts frames by the footage, not by the video's length", () => {
    assert.equal(sampleTimes(heldSpans(4800, [[100, 280]])).length, 30);
  });

  it("joins spans that touch and cuts them to the video", () => {
    assert.deepEqual(
      heldSpans(100, [
        [50, 120],
        [10, 30],
        [30, 40],
      ]),
      [
        [10, 40],
        [50, 100],
      ],
    );
    assert.deepEqual(heldSpans(100, []), [[0, 100]]);
  });

  it("drops the cuts the filler makes and keeps the real ones", () => {
    const held = heldSpans(4800, spans);
    assert.deepEqual(cutsInFootage([800, 850, 980.04, 1700.1, 1720, 1840, 3900, 4040], held, 4800), [850, 1720]);
    // a whole video has no edges: a cut in its first moment stays
    assert.deepEqual(cutsInFootage([0.16, 12, 99.9], heldSpans(100), 100), [0.16, 12, 99.9]);
  });

  it("reads the ranges from a project's source, and none from a whole one", () => {
    assert.deepEqual(sparseSpans({ sparse: { spans } }), spans);
    assert.equal(sparseSpans({ title: "x" }), undefined);
    assert.equal(sparseSpans(null), undefined);
  });
});

const hasFfmpeg = spawnSync("ffmpeg", ["-version"]).status === 0;
describe("detectOverlays on a sparse source", { skip: !hasFfmpeg && "needs ffmpeg" }, () => {
  const DURATION = 3000;
  const spans: Array<[number, number]> = [
    [300, 500],
    [1200, 1400],
    [2400, 2600],
  ];
  /** what scene detection finds: the edges of the ranges, and a real cut every 40 s inside them */
  const cuts = spans.flatMap(([a, b]) => [a, a + 40, a + 80, a + 120, a + 160, b]);
  let dir: string;
  let source: string;
  before(async () => {
    dir = await fs.mkdtemp(path.join(os.tmpdir(), "overlay-sparse-"));
    source = path.join(dir, "source.mp4");
    // gray where a range is, black elsewhere
    const on = spans.map(([a, b]) => `between(t,${a},${b})`).join("+");
    const r = spawnSync("ffmpeg", [
      ..."-v error -y -f lavfi -i".split(" "),
      `color=c=black:s=64x36:r=1:d=${DURATION}`,
      "-vf",
      `drawbox=c=gray:t=fill:enable='${on}'`,
      ..."-c:v libx264 -preset ultrafast -g 10 -pix_fmt yuv420p".split(" "),
      source,
    ]);
    assert.equal(r.status, 0, r.stderr.toString());
  });
  after(() => fs.rm(dir, { recursive: true, force: true }));

  /** a fixed logo, and a cap that rides up and down with its wearer; nothing on a black frame */
  const detector = () => {
    let seen = 0;
    return {
      detect: async (rgb: Uint8Array) => {
        if ((rgb[0] ?? 0) < 60) return [];
        const y = 0.2 + 0.03 * Math.sin(seen++ * 0.9);
        const logo = { x1: 0.85, x2: 0.95, y1: 0.05, y2: 0.1, score: 1 };
        // the logo is on one camera only, as in the show this came from
        return [{ x1: 0.45, x2: 0.55, y1: y - 0.04, y2: y + 0.04, score: 1 }, ...(seen % 2 ? [logo] : [])];
      },
    } as unknown as TextDetector;
  };

  it("finds the logo at its real share of the footage and leaves the cap alone", async () => {
    // spread over the whole length, 9 of these 45 frames would be footage: too few lines to tell the cap from a caption
    const r = await detectOverlays({ detector: detector(), ffmpegPath: "ffmpeg" }, source, DURATION, cuts, { samples: 45, concurrency: 1, spans });
    assert.deepEqual(
      r.overlays.map((o) => [o.x1 > 0.8, o.coverage]),
      [[true, 0.51]],
    );
    assert.equal(r.moving.length, 1);
    assert.equal(r.scenes, 13); // the four real cuts of each range, not its edges
  });
});
