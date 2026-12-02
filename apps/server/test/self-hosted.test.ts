/** The one "is this model local?" test (ai/self-hosted.ts): the configured compatible name, read live. */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { isSelfHostedModel, isSelfHostedProvider } from "../src/ai/self-hosted.js";

const deps = (name: string, urls: Record<string, string>) => ({
  config: { OPENAI_COMPATIBLE_NAME: name },
  providers: { get: (p: string) => (urls[p] ? { baseUrl: urls[p] } : {}) },
});

describe("isSelfHostedModel", () => {
  it("follows OPENAI_COMPATIBLE_NAME, not a hard-coded compat or ollama", () => {
    const d = deps("vllm", { vllm: "http://vllm:8000/v1" });
    assert.equal(isSelfHostedModel(d, "vllm:qwen2.5:14b"), true);
    assert.equal(isSelfHostedModel(d, "compat:qwen2.5:14b"), false);
    assert.equal(isSelfHostedModel(d, "ollama:qwen2.5:14b"), false);
  });

  it("openai is local only behind a base URL; vendors and the gateway are cloud", () => {
    const d = deps("compat", { compat: "http://ollama:11434/v1", openai: "http://speaches:8000/v1" });
    assert.equal(isSelfHostedModel(d, "compat:qwen2.5:14b"), true);
    assert.equal(isSelfHostedModel(d, "openai:Systran/faster-whisper-small"), true);
    assert.equal(isSelfHostedModel(deps("compat", {}), "openai:whisper-1"), false);
    assert.equal(isSelfHostedModel(d, "gateway:openai/whisper-1"), false);
    assert.equal(isSelfHostedModel(d, "deepgram:nova-3"), false);
  });

  it("reads the credentials at call time, so a base URL saved while running counts at once", () => {
    const urls: Record<string, string> = {};
    const d = deps("vllm", urls);
    assert.equal(isSelfHostedProvider(d, "vllm"), false);
    urls["vllm"] = "http://vllm:8000/v1";
    assert.equal(isSelfHostedProvider(d, "vllm"), true);
  });
});
