/**
 * The ceiling on a model's answer (ai/registry.ts outputCap, LLM_MAX_OUTPUT_TOKENS). Before, no call set
 * maxOutputTokens, so a degenerate answer ran to the provider's own maximum. Hosted providers get the ceiling; a
 * self-hosted server does not (some refuse a limit larger than their remaining context); a call asking for less keeps it.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { generateText, wrapLanguageModel } from "ai";
import { MockLanguageModelV4 } from "ai/test";
import { capsOutput, outputCap } from "../src/ai/registry.js";
import { loadConfig } from "../src/config.js";

function recorder() {
  const seen: Array<number | undefined> = [];
  const model = new MockLanguageModelV4({
    doGenerate: async (opts) => {
      seen.push(opts.maxOutputTokens);
      return {
        content: [{ type: "text", text: "ok" }],
        finishReason: { unified: "stop", raw: "stop" },
        usage: { inputTokens: { total: 1, noCache: 1, cacheRead: 0, cacheWrite: 0 }, outputTokens: { total: 1, text: 1, reasoning: 0 } },
        warnings: [],
      };
    },
  });
  return { seen, model };
}

describe("model output ceiling", () => {
  it("sends the ceiling when a call gives none, and keeps a smaller one", async () => {
    const { seen, model } = recorder();
    const capped = wrapLanguageModel({ model, middleware: outputCap(1000) });
    await generateText({ model: capped, prompt: "hi" });
    await generateText({ model: capped, prompt: "hi", maxOutputTokens: 8 });
    await generateText({ model: capped, prompt: "hi", maxOutputTokens: 50_000 });
    assert.deepEqual(seen, [1000, 8, 1000]);
  });

  it("applies to hosted providers, not to a self-hosted server, and not when set to 0", () => {
    const local = (urls: Record<string, string>) => ({
      config: { OPENAI_COMPATIBLE_NAME: "ollama" },
      providers: { get: (p: string) => (urls[p] ? { baseUrl: urls[p] } : {}) },
    });
    const o = { local: local({ ollama: "http://ollama:11434/v1" }), max: 16_384 };
    assert.equal(capsOutput("anthropic", o), true);
    assert.equal(capsOutput("openai", o), true);
    assert.equal(capsOutput("ollama", o), false);
    assert.equal(capsOutput("openai", { ...o, local: local({ openai: "http://speaches:8000/v1" }) }), false);
    assert.equal(capsOutput("anthropic", { ...o, max: 0 }), false);
  });

  it("defaults to 16384 tokens", () => {
    const config = loadConfig({ DATABASE_URL: "postgres://x@localhost/x", BETTER_AUTH_SECRET: "x".repeat(32), AI_MODEL: "openai:gpt-4o-mini" });
    assert.equal(config.LLM_MAX_OUTPUT_TOKENS, 16_384);
  });
});
