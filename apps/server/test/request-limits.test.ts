/**
 * Request bounds at the HTTP edge (lib/request-limits.ts, http.ts). Before: /api/trpc and /api/mcp read a body of any
 * size into memory, a malformed x-filename made /api/upload answer 500 (URIError), and an uploaded source was served
 * from this origin with no sandbox, as whatever type its extension named.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import { API_BODY_LIMIT_BYTES, MAX_REVIEW_DECISIONS, USER_FILE_CSP, uploadFilename } from "../src/lib/request-limits.js";
import { MAX_SUBTITLE_BYTES } from "../src/transcript-files.js";

const http = fs.readFileSync(path.join(import.meta.dirname, "..", "src", "http.ts"), "utf8");

describe("request limits", () => {
  it("decodes x-filename, and refuses a malformed one instead of throwing", () => {
    assert.equal(uploadFilename(undefined), "upload.mp4");
    assert.equal(uploadFilename(encodeURIComponent("my talk (final).mp4")), "my talk (final).mp4");
    assert.equal(uploadFilename(encodeURIComponent("../../etc/passwd")), ".._.._etc_passwd");
    assert.equal(uploadFilename("100%.mp4"), null);
    assert.equal(uploadFilename("x".repeat(300))?.length, 200);
  });

  it("leaves room for the largest input, a pasted subtitle file, and no more than a few times it", () => {
    assert.ok(API_BODY_LIMIT_BYTES >= 3 * MAX_SUBTITLE_BYTES);
    assert.ok(API_BODY_LIMIT_BYTES <= 4 * MAX_SUBTITLE_BYTES);
    assert.equal(MAX_REVIEW_DECISIONS, 10_000);
  });

  it("http.ts bounds /api/trpc and /api/mcp before their handlers read the body", () => {
    const trpcLimit = http.indexOf('app.use("/api/trpc/*", apiBodyLimit)');
    const trpcHandler = http.indexOf('"/api/trpc/*",\n    trpcServer(');
    assert.ok(trpcLimit > 0 && trpcHandler > trpcLimit, "the limit is registered before the tRPC adapter");
    const mcpLimit = http.indexOf('app.use("/api/mcp", apiBodyLimit)');
    assert.ok(mcpLimit > 0 && http.indexOf('app.all("/api/mcp"') > mcpLimit, "and before the MCP route");
  });

  it("a body over the limit is refused with 413 before the handler runs (the middleware as http.ts configures it)", async () => {
    let reached = false;
    const app = new Hono();
    app.use("/api/trpc/*", bodyLimit({ maxSize: 1024, onError: (c) => c.json({ error: "too large" }, 413) }));
    app.post("/api/trpc/x", async (c) => {
      reached = true;
      return c.json(await c.req.json());
    });
    const res = await app.request("/api/trpc/x", {
      method: "POST",
      body: JSON.stringify({ a: "x".repeat(4096) }),
      headers: { "content-type": "application/json" },
    });
    assert.equal(res.status, 413);
    assert.equal(reached, false);
  });

  it("serves a user's source file sandboxed", () => {
    assert.equal(USER_FILE_CSP, "sandbox");
    const route = http.slice(http.indexOf('app.get("/media/source/:projectId", async'));
    const body = route.slice(0, route.indexOf("\n  });"));
    assert.match(body, /res\.headers\.set\("Content-Security-Policy", USER_FILE_CSP\)/);
  });
});
