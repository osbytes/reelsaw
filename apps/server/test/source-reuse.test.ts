import { beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { announcedDuration, announcedReuse, forgetAnnouncedDurations, sourceReuse } from "../src/projects/peek.js";
import { buildClipExport, type ExportInput } from "../src/export.js";

// yt-dlp 2026.11.23 on real videos: a Creative Commons upload says this, a Standard License one leaves `license` unset
const YT_CC = "Creative Commons Attribution license (reuse allowed)";

describe("sourceReuse", () => {
  it("reads YouTube's Creative Commons choice as CC BY", () => {
    assert.deepEqual(sourceReuse({ extractor_key: "Youtube", license: YT_CC }), { kind: "cc-by", license: YT_CC });
  });

  it("reads YouTube without a license as its Standard License, not as unknown", () => {
    assert.deepEqual(sourceReuse({ extractor_key: "Youtube" }), { kind: "standard" });
    assert.deepEqual(sourceReuse({ extractor_key: "Youtube", license: null }), { kind: "standard" });
  });

  it("passes another site's wording on, and says unknown when nothing is said", () => {
    assert.deepEqual(sourceReuse({ extractor_key: "Vimeo", license: "by-nc" }), { kind: "other", license: "by-nc" });
    assert.deepEqual(sourceReuse({ extractor_key: "Generic" }), { kind: "unknown" });
    assert.deepEqual(sourceReuse({}), { kind: "unknown" });
  });

  it("never reads a non-string license as a yes", () => {
    assert.deepEqual(sourceReuse({ extractor_key: "Youtube", license: { name: YT_CC } }), { kind: "standard" });
  });
});

describe("announcedReuse", () => {
  beforeEach(() => forgetAnnouncedDurations());

  it("comes from the same remembered lookup as the length", async () => {
    let runs = 0;
    const media = {
      ytdlp: async () => {
        runs++;
        return { stdout: `${JSON.stringify({ id: "x", duration: 60, extractor_key: "Youtube", license: YT_CC })}\n`, stderr: "", proxyId: "direct" };
      },
    };
    const url = "https://www.youtube.com/watch?v=x";
    assert.equal(await announcedDuration(media as never, url), 60);
    assert.deepEqual(await announcedReuse(media as never, url), { kind: "cc-by", license: YT_CC });
    assert.equal(runs, 1);
  });

  it("shares one yt-dlp run when the length and the license are asked for at once", async () => {
    let runs = 0;
    const media = {
      ytdlp: async () => {
        runs++;
        await new Promise((r) => setTimeout(r, 20));
        return {
          stdout: `${JSON.stringify({ id: "y", duration: 30, extractor_key: "Youtube" })}
`,
          stderr: "",
          proxyId: "direct",
        };
      },
    };
    const url = "https://www.youtube.com/watch?v=y";
    const [sec, reuse] = await Promise.all([announcedDuration(media as never, url), announcedReuse(media as never, url)]);
    assert.equal(sec, 30);
    assert.deepEqual(reuse, { kind: "standard" });
    assert.equal(runs, 1);
  });
});

describe("export credit", () => {
  const clip = { index: 0, title: "Moment", startSec: 12, hashtags: [], hook: "Hook", caption: "Caption", style: null } as never;
  const input = (reuse: unknown): ExportInput => ({
    project: {
      id: "p1",
      title: "Talk",
      sourceType: "url",
      sourceUrl: "https://www.youtube.com/watch?v=abc",
      sourceMeta: { uploader: "NASA", reuse },
      durationSec: 100,
      settings: {},
    } as never,
    clips: [],
    language: "en",
  });

  it("adds the license line to a CC BY source's description, after the credit", () => {
    const d = buildClipExport(input({ kind: "cc-by", license: YT_CC }), clip, "abc").youtube.snippet.description;
    assert.match(d, /From "Talk" by NASA\nLicensed under Creative Commons Attribution \(CC BY 3\.0\)/);
  });

  it("adds nothing for a Standard License source or a project from before the license was stored", () => {
    for (const reuse of [{ kind: "standard" }, undefined, "garbage"])
      assert.doesNotMatch(buildClipExport(input(reuse), clip, "abc").youtube.snippet.description, /Creative Commons/);
  });
});
