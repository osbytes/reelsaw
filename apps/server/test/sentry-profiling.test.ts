/**
 * @sentry/profiling-node depends on one exact @sentry/node version. Bumped apart, the lockfile gains a second
 * @sentry/node and the profiler registers on a client that never sends, so profiles silently stop.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const version = (name: string) => (require(`${name}/package.json`) as { version: string }).version;

describe("Sentry profiling", () => {
  it("@sentry/profiling-node is the same version as @sentry/node", () => {
    assert.equal(version("@sentry/profiling-node"), version("@sentry/node"));
  });

  it("the native profiler loads on this platform", () => {
    const { nodeProfilingIntegration } = require("@sentry/profiling-node") as typeof import("@sentry/profiling-node");
    assert.equal(nodeProfilingIntegration().name, "ProfilingIntegration");
  });
});
