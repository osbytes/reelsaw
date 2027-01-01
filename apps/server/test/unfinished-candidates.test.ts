/**
 * A candidate the model left unfinished still becomes a clip with a caption: analyze asks for the missing text in the
 * describe step a user's own clip uses. No database: an in-memory step store and a mock model.
 * Run: node --import tsx --test test/unfinished-candidates.test.ts
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { MockLanguageModelV4 } from "ai/test";
import type { ClipCandidate } from "@reelsaw/shared";
import { StageTimeoutError, StaleJobError } from "../src/pipeline/common.js";
import { describeStep } from "../src/pipeline/manual.js";
import { completeCaptions, lacksCaption, normalizeCandidate } from "../src/pipeline/select.js";
import { StepRunner, type StepStore, type StepWrite, type StoredStep } from "../src/pipeline/steps.js";

const quiet = { debug() {}, info() {}, warn() {}, error() {}, fatal() {}, trace() {}, child: () => quiet } as never;

const clip = (over: Partial<ClipCandidate> = {}): ClipCandidate => ({
  title: "A title",
  hook: "A hook",
  startSec: 10,
  endSec: 50,
  score: 70,
  reasoning: "Strong opening and a payoff.",
  caption: "A caption.",
  hashtags: ["own"],
  ...over,
});
const gaveUp = { score: 0, reasoning: "placeholder", caption: "", hashtags: [] };

describe("normalizeCandidate on an entry the model gave up on", () => {
  it("drops the filler reason, whatever word it is", () => {
    for (const reasoning of ["placeholder", "Placeholder", "TBD"]) assert.equal(normalizeCandidate(clip({ ...gaveUp, reasoning })).reasoning, "");
  });
  it("keeps the reason of an entry that lacks only one of the fields", () => {
    for (const over of [{ caption: "" }, { score: 0 }, { hashtags: [] }, { caption: "", hashtags: [] }, { score: 0, hashtags: [] }])
      assert.equal(normalizeCandidate(clip(over)).reasoning, "Strong opening and a payoff.");
  });
});

describe("completeCaptions", () => {
  it("writes the missing caption and hashtags, and keeps the title, hook and times", async () => {
    const own = clip();
    const out = await completeCaptions([own, clip(gaveUp)], async (u) => {
      assert.deepEqual(
        u.map((x) => x.i),
        [1],
      );
      return [{ caption: " Written. ", hashtags: ["new"] }];
    });
    assert.equal(out[0], own);
    assert.deepEqual(out[1], { ...clip(gaveUp), caption: "Written.", hashtags: ["new"] });
  });
  it("keeps the hashtags a clip already has", async () => {
    const [c] = await completeCaptions([clip({ caption: " " })], async () => [{ caption: "Written.", hashtags: ["new"] }]);
    assert.deepEqual(c?.hashtags, ["own"]);
  });
  it("asks nothing when every clip is complete", async () => {
    await completeCaptions([clip(), clip({ score: 0 })], async () => assert.fail("asked"));
  });
  it("keeps a clip whose caption could not be written", async () => {
    const out = await completeCaptions([clip(gaveUp), clip()], async () => [null]);
    assert.deepEqual(out.map(lacksCaption), [true, false]);
  });
});

describe("describeStep before the clip exists", () => {
  it("is saved under its own name without a clip, and reused on a retry", async () => {
    const writes: StepWrite[] = [];
    const rows = new Map<string, StoredStep>();
    const store: StepStore = {
      read: async (name, key) => rows.get(`${name}|${key}`),
      write: async (w) => {
        writes.push(w);
        rows.set(`${w.name}|${w.key}`, { status: w.status, output: w.output });
        return true;
      },
    };
    let calls = 0;
    const model = new MockLanguageModelV4({
      doGenerate: async () => {
        calls++;
        return {
          content: [{ type: "text" as const, text: '{"title":"T","hook":"H","caption":"C","hashtags":["x"]}' }],
          finishReason: { unified: "stop" as const, raw: "stop" },
          usage: { inputTokens: { total: 1, noCache: 1, cacheRead: 0, cacheWrite: 0 }, outputTokens: { total: 1, text: 1, reasoning: 0 } },
          warnings: [],
        };
      },
    });
    const signal = new AbortController().signal;
    const attempt = () => {
      const r = new StepRunner({
        stage: "analyze",
        store,
        signal,
        log: quiet,
        progress: async () => {},
        idleMs: () => 0,
        timeoutError: (info) => new StageTimeoutError({ stage: "analyze", ...info }),
        onIdle: () => {},
        stale: () => new StaleJobError("p1", 1),
      });
      return describeStep(
        { step: r.step.bind(r) } as never,
        { name: "describe:3", signal },
        { model, telemetry: false },
        "ollama:m",
        5000,
        "Vid",
        "money talk",
      );
    };
    assert.equal((await attempt()).caption, "C");
    assert.equal((await attempt()).caption, "C");
    assert.equal(calls, 1);
    assert.ok(writes.length > 0 && writes.every((w) => w.name === "describe:3" && !w.clipId));
  });
});
