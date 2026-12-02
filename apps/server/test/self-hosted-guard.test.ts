/**
 * "Is this model local?" has one answer: ai/self-hosted.ts (the configured OPENAI_COMPATIBLE_NAME, or `openai`, behind
 * a base URL, read live). Hand-rolled copies drifted: one hard-coded "compat" / "ollama" and read OPENAI_BASE_URL once,
 * so with OPENAI_COMPATIBLE_NAME=vllm a local model got cloud timeouts, concurrency and sampling. This scan fails on the
 * shapes such a copy takes; call isSelfHostedModel / isSelfHostedProvider instead.
 * node --import tsx --test test/self-hosted-guard.test.ts
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

const root = path.join(import.meta.dirname, "..", "..", "..");
const SCANNED = ["apps/server/src", "apps/server/scripts"];
const HOME = path.join("apps", "server", "src", "ai", "self-hosted.ts");
const SHAPES = [
  // the compatible provider's name is configurable: compare with OPENAI_COMPATIBLE_NAME
  /\b(?:provider|p)\s*===\s*"(?:compat|ollama)"|"(?:compat|ollama)"\s*===\s*(?:provider|p)\b/,
  // `openai` behind a base URL
  /"openai"\)?\s*&&\s*!*[\w.]*(?:\([^)]*\))?\.?(?:baseUrl|BASE_URL)\b/,
  // (compatible || openai) && …
  /===\s*"openai"\s*\|\|[^;]*\)\s*&&|\|\|\s*\w+\s*===\s*"openai"\s*\)\s*&&/,
];

function files(dir: string): string[] {
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) return e.name === "node_modules" || e.name === "dist" ? [] : files(p);
    return /\.(ts|mts|mjs)$/.test(e.name) ? [p] : [];
  });
}

describe("self-hosted model test", () => {
  it("lives only in ai/self-hosted.ts", () => {
    const hits = SCANNED.flatMap((d) => files(path.join(root, d)))
      .filter((f) => path.relative(root, f) !== HOME)
      .flatMap((f) =>
        fs
          .readFileSync(f, "utf8")
          .split("\n")
          .flatMap((line, i) => (SHAPES.some((s) => s.test(line)) ? [`${path.relative(root, f)}:${i + 1}: ${line.trim()}`] : [])),
      );
    assert.deepEqual(hits, [], "use isSelfHostedModel / isSelfHostedProvider (ai/self-hosted.ts)");
  });
});
