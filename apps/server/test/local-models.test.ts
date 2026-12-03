/**
 * Models that do not answer yet (ai/model-health.ts, MODEL_CHECK=warn) and the local Speaches a desktop host sets up
 * on request (ai/local-host.ts). The costly mistake both guard against: checking the models still in force against a
 * fresh Speaches, which downloads them ("whisper-1" is large-v3, about 3 GB).
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import type { ModelCatalog } from "../src/ai/catalog.js";
import { createLocalHost } from "../src/ai/local-host.js";
import { createModelHealth } from "../src/ai/model-health.js";
import type { ModelSettings } from "../src/ai/models.js";
import type { ProviderSettings } from "../src/ai/providers.js";
import type { Logger } from "../src/log.js";

const log = { info() {}, warn() {}, error() {}, debug() {}, child: () => log } as unknown as Logger;
const admin = { id: "u1", email: "admin@example.test" };
const tick = () => new Promise((r) => setImmediate(r));

describe("model health", () => {
  it("holds the boot problem until a recheck passes", async () => {
    let works = false;
    const health = createModelHealth(async () => {
      if (!works) throw new Error("still down");
    }, log);
    assert.equal(health.problem(), null);
    health.fail("cannot reach Ollama");
    assert.equal(await health.recheck(), "still down");
    works = true;
    assert.equal(await health.recheck(), null);
    assert.equal(health.problem(), null);
    health.stop();
  });

  it("does not check while a setup holds it", async () => {
    let checks = 0;
    const health = createModelHealth(async () => {
      checks++;
    }, log);
    health.fail("down");
    const release = health.hold();
    assert.equal(await health.recheck(), "down");
    assert.equal(checks, 0);
    release();
    assert.equal(await health.recheck(), null);
    assert.equal(checks, 1);
    health.stop();
  });
});

function fakes(opts: { pullFails?: boolean } = {}) {
  let creds: { baseUrl?: string; apiKey?: string } = {};
  const sets: Array<{ baseUrl?: string | null; apiKey?: string | null }> = [];
  const providers = {
    get: () => ({ ...creds }),
    async set(_p: string, patch: { baseUrl?: string | null; apiKey?: string | null }) {
      sets.push(patch);
      creds = {
        ...(patch.baseUrl === undefined ? (creds.baseUrl ? { baseUrl: creds.baseUrl } : {}) : patch.baseUrl ? { baseUrl: patch.baseUrl } : {}),
        ...(patch.apiKey === undefined ? (creds.apiKey ? { apiKey: creds.apiKey } : {}) : patch.apiKey ? { apiKey: patch.apiKey } : {}),
      };
    },
  } as unknown as ProviderSettings;
  let models = { language: "compat:qwen3", transcription: "openai:whisper-1", align: "openai:whisper-1" };
  const modelSettings = {
    get: () => models,
    async set(patch: Partial<typeof models>) {
      models = { ...models, ...patch };
    },
  } as unknown as ModelSettings;
  const catalog = {
    async pull() {
      if (opts.pullFails) throw new Error("no space left");
      return { id: "job1" };
    },
    pulls: () => [{ id: "job1", status: "done" }],
  } as unknown as ModelCatalog;
  let checks = 0;
  const health = createModelHealth(async () => {
    checks++;
  }, log);
  health.fail("down");
  const sent: unknown[] = [];
  let listener: (m: unknown) => void = () => {};
  const host = createLocalHost({
    env: { REELSAW_HOST_OFFERS: "speaches" },
    send: (m) => (sent.push(m), true),
    onMessage: (l) => (listener = l),
    providers,
    catalog,
    models: modelSettings,
    health,
    log,
  });
  const ready = async (baseUrl: string) => {
    listener({ type: "reelsaw:host-status", server: "speaches", status: "ready", baseUrl });
    for (let i = 0; i < 5; i++) await tick();
  };
  return { host, sent, ready, health, creds: () => creds, sets, models: () => models, checks: () => checks };
}

describe("local Speaches", () => {
  it("is offered only to a host that has an IPC channel", () => {
    const f = fakes();
    assert.deepEqual(
      f.host.offered().map((s) => [s.server, s.status]),
      [["speaches", "absent"]],
    );
  });

  it("selects the downloaded speech model once the host reports it ready", async () => {
    const f = fakes();
    f.host.setup("speaches", admin);
    assert.deepEqual(f.sent, [{ type: "reelsaw:host-setup", server: "speaches" }]);
    assert.equal(await f.health.recheck(), "down", "no check while the install runs");
    await f.ready("http://127.0.0.1:9000/v1");
    assert.equal(f.creds().baseUrl, "http://127.0.0.1:9000/v1");
    assert.equal(f.models().transcription, "openai:Systran/faster-whisper-small");
    assert.equal(f.models().align, "openai:Systran/faster-whisper-small");
    assert.equal(f.host.offered()[0]?.status, "ready");
    assert.equal(f.checks(), 1, "checked once, after the switch");
    assert.equal(f.health.problem(), null);
    f.health.stop();
  });

  it("puts the OpenAI provider back when the speech model cannot be selected", async () => {
    const f = fakes({ pullFails: true });
    f.host.setup("speaches", admin);
    await f.ready("http://127.0.0.1:9000/v1");
    assert.equal(f.creds().baseUrl, undefined);
    assert.equal(f.creds().apiKey, undefined);
    assert.equal(f.models().transcription, "openai:whisper-1");
    assert.equal(f.host.offered()[0]?.status, "failed");
    assert.match(f.host.offered()[0]?.error ?? "", /no space left/);
    f.health.stop();
  });

  it("refuses when the cloud OpenAI runs the language model", () => {
    const f = fakes();
    f.health.stop();
    const models = f.models();
    Object.assign(models, { language: "openai:gpt-5-mini" });
    assert.throws(() => f.host.setup("speaches", admin), /OpenAI runs your language model/);
  });
});
