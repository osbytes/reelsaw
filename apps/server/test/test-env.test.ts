/**
 * The stack-free tests run without the host's model-provider credentials (scripts/test-env.mjs, used by
 * scripts/unit-tests.mjs). Before, a shell exporting ANTHROPIC_BASE_URL= (empty) failed 15 transcription tests with
 * "baseURL must be a non-empty string", and an exported key or base URL would have been used by any test that builds a
 * real provider.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { testEnv } from "../scripts/test-env.mjs";

describe("unit test environment", () => {
  it("drops provider keys, tokens and base URLs and keeps everything else", () => {
    const { env, removed } = testEnv({
      ANTHROPIC_BASE_URL: "",
      ANTHROPIC_AUTH_TOKEN: "t",
      ANTHROPIC_API_KEY: "k",
      OPENAI_API_KEY: "k",
      OPENAI_BASE_URL: "http://x",
      OPENAI_COMPATIBLE_BASE_URL: "http://y",
      GOOGLE_GENERATIVE_AI_API_KEY: "k",
      AI_GATEWAY_API_KEY: "k",
      VERCEL_OIDC_TOKEN: "t",
      OPENCODE_API_KEY: "k",
      PATH: "/bin",
      HOME: "/home/x",
      TEST_DATABASE_URL: "postgres://x",
      AI_MODEL: "openai:gpt",
    });
    assert.deepEqual(Object.keys(env).sort(), ["AI_MODEL", "HOME", "PATH", "TEST_DATABASE_URL"]);
    assert.equal(removed.length, 10);
  });

  it("is what unit-tests.mjs hands the test processes", () => {
    const src = fs.readFileSync(path.join(import.meta.dirname, "..", "scripts", "unit-tests.mjs"), "utf8");
    assert.match(src, /import \{ testEnv \} from "\.\/test-env\.mjs"/);
    assert.match(src, /spawnSync\(process\.execPath, args, \{[^}]*\benv\b/);
  });
});
