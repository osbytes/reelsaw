/**
 * What Reelsaw sends Groq for a structured answer. @ai-sdk/groq asks for strict JSON schemas unless told not to, and
 * Groq's strict mode wants every property required; the pipeline's schemas have optional ones on purpose
 * (`lenientJsonSchema` in ai/registry.ts). Groq is a stubbed `fetch`; no network.
 * node --import tsx --test test/groq-schema.test.ts
 */
import { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import { generateText, Output } from "ai";
import { z } from "zod";
import { createAi } from "../src/ai/registry.js";
import type { Config } from "../src/config.js";
import type { Logger } from "../src/log.js";

const MODEL = "groq:openai/gpt-oss-120b";
const log = { info() {}, warn() {}, error() {}, debug() {}, child: () => log } as unknown as Logger;
const realFetch = globalThis.fetch;
interface GroqBody {
  model: string;
  response_format: { type: string; json_schema: { strict: boolean; schema: { required: string[] } } };
}
let bodies: GroqBody[] = [];

before(() => {
  globalThis.fetch = (async (_url: unknown, init?: RequestInit) => {
    bodies.push(JSON.parse(String(init?.body)) as GroqBody);
    const message = { role: "assistant", content: JSON.stringify({ title: "A clip" }) };
    return Response.json({ id: "1", model: "openai/gpt-oss-120b", choices: [{ index: 0, message, finish_reason: "stop" }] });
  }) as typeof fetch;
});
after(() => {
  globalThis.fetch = realFetch;
});

describe("structured answers from Groq", () => {
  it("send the schema without strict mode, so optional properties are allowed", async () => {
    bodies = [];
    const config = {
      AI_MODEL: MODEL,
      TRANSCRIPTION_MODEL: "groq:whisper-large-v3-turbo",
      GROQ_API_KEY: "test",
      OPENAI_COMPATIBLE_NAME: "compat",
      LLM_MAX_OUTPUT_TOKENS: 1000,
    };
    const ai = createAi(config as unknown as Config, log);
    const schema = z.object({ title: z.string(), relevance: z.number().optional() });
    const { output } = await generateText({ model: await ai.languageModel(), prompt: "pick", output: Output.object({ schema, name: "pick" }) });
    assert.deepEqual(output, { title: "A clip" });
    assert.deepEqual(
      bodies.map(({ model, response_format: f }) => [model, f.type, f.json_schema.schema.required, f.json_schema.strict]),
      [["openai/gpt-oss-120b", "json_schema", ["title"], false]],
    );
  });
});
