import { test } from "node:test";
import assert from "node:assert/strict";
import { browserOrigins, loadConfig } from "../src/config.js";

const base = { DATABASE_URL: "postgres://x", BETTER_AUTH_SECRET: "x".repeat(32) };

test("outside production the Vite dev server on DEV_WEB_PORT is trusted next to APP_URL", () => {
  assert.deepEqual(browserOrigins(loadConfig({ ...base })), ["http://localhost:3000", "http://localhost:5173"]);
  assert.deepEqual(browserOrigins(loadConfig({ ...base, APP_URL: "http://localhost:3100", DEV_WEB_PORT: "5180" })), [
    "http://localhost:3100",
    "http://localhost:5180",
  ]);
});

test("production trusts APP_URL only, whatever DEV_WEB_PORT says", () => {
  assert.deepEqual(browserOrigins(loadConfig({ ...base, NODE_ENV: "production", APP_URL: "https://clips.example.com", DEV_WEB_PORT: "5180" })), [
    "https://clips.example.com",
  ]);
});

test("DEV_WEB_PORT must be a port", () => {
  assert.throws(() => loadConfig({ ...base, DEV_WEB_PORT: "70000" }), /DEV_WEB_PORT/);
});
