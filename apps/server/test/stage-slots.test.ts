import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { MAX_HOST_STAGE_SLOTS, MIN_STAGE_SLOTS, STAGE_MODEL, hostStageSlots, stageModelLimit, stageSlots } from "../src/queue/slots.js";
import { createProviderGate } from "../src/ai/gate.js";
import { QUEUES } from "../src/queue/boss.js";
import { poolForJobSlots } from "../src/queue/workers.js";
import type { Logger } from "../src/log.js";

const log = { child: () => log, info() {}, warn() {}, debug() {}, error() {} } as unknown as Logger;

describe("stage job slots", () => {
  it("the host's slots follow its memory, within 2 and the ceiling", () => {
    assert.equal(hostStageSlots(1024), MIN_STAGE_SLOTS);
    assert.equal(hostStageSlots(4096), 4);
    assert.equal(hostStageSlots(64 * 1024), MAX_HOST_STAGE_SLOTS);
  });

  it("a self-hosted model sizes its stages to what the gate lets it run, never below 2", () => {
    assert.deepEqual(stageSlots({ pinned: null, hostSlots: 8, modelLimit: 1 }), { slots: 2, reason: "model gate" });
    assert.deepEqual(stageSlots({ pinned: null, hostSlots: 8, modelLimit: 6 }), { slots: 6, reason: "model gate" });
    // a big vLLM on a small worker: the host still bounds it
    assert.deepEqual(stageSlots({ pinned: null, hostSlots: 3, modelLimit: 16 }), { slots: 3, reason: "model gate" });
  });

  it("a cloud model (no gate) and a stage without a model get the host's slots", () => {
    assert.deepEqual(stageSlots({ pinned: null, hostSlots: 8, modelLimit: 0 }), { slots: 8, reason: "host" });
    assert.deepEqual(stageSlots({ pinned: null, hostSlots: 8, modelLimit: null }), { slots: 8, reason: "host" });
  });

  it("STAGE_CONCURRENCY pins every stage", () => {
    assert.deepEqual(stageSlots({ pinned: 3, hostSlots: 8, modelLimit: 1 }), { slots: 3, reason: "pinned" });
    assert.deepEqual(stageSlots({ pinned: 12, hostSlots: 2, modelLimit: 0 }), { slots: 12, reason: "pinned" });
  });

  it("follows a model swapped while running, through the gate's live self-hosted check", () => {
    let baseUrl: string | undefined = "http://speaches:8000/v1";
    const gate = createProviderGate("", "ollama", (p) => (p === "ollama" || p === "openai") && !!baseUrl, log);
    const models = { language: "anthropic:claude-sonnet-5-5", transcription: "openai:whisper-1", align: "openai:whisper-1" };
    // whisper on a local Speaches: gated at 1, so transcribe gets the floor; the cloud language model is unlimited
    assert.equal(stageSlots({ pinned: null, hostSlots: 8, modelLimit: stageModelLimit(QUEUES.transcribe, models, gate)?.limit ?? null }).slots, 2);
    assert.equal(stageSlots({ pinned: null, hostSlots: 8, modelLimit: stageModelLimit(QUEUES.analyze, models, gate)?.limit ?? null }).slots, 8);
    // the admin points openai at the cloud: transcribe opens up
    baseUrl = undefined;
    assert.equal(stageSlots({ pinned: null, hostSlots: 8, modelLimit: stageModelLimit(QUEUES.transcribe, models, gate)?.limit ?? null }).slots, 8);
    // and swaps the language model for a local one: analyze closes down to the gate
    baseUrl = "http://ollama:11434/v1";
    const local = { ...models, language: "ollama:qwen3:8b" };
    assert.equal(stageSlots({ pinned: null, hostSlots: 8, modelLimit: stageModelLimit(QUEUES.analyze, local, gate)?.limit ?? null }).slots, 2);
  });

  it("ingest and the scene scan wait on no model", () => {
    assert.equal(stageModelLimit(QUEUES.ingest, { language: "x:y", transcription: "x:y", align: "x:y" }, { limitOf: () => 1 }), null);
    assert.equal(STAGE_MODEL[QUEUES.refineScenes], undefined);
    assert.equal(STAGE_MODEL[QUEUES.render], undefined);
  });

  it("the most every sized stage can take still fits the pool the worker grows to", () => {
    const stages = Object.keys(STAGE_MODEL).length + 1; // + ingest
    const slots = stages * MAX_HOST_STAGE_SLOTS + 1 + 8; // + the scene scan, a big box's renders
    assert.ok(slots <= poolForJobSlots(slots) * 2);
  });
});
