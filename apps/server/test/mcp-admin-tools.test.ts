/**
 * Every admin tool of `/api/mcp` refuses a caller that may not administer the instance (docs/THREAT-MODEL.md #2): an
 * ordinary account, an admin's API key without instance administration, and an admin's OAuth connector. The real MCP
 * server and router answer a real MCP client in-process; the database holds only the caller, and reading anything
 * else throws, so a refusal that came after the work had begun would fail here.
 * The list of admin tools is checked against mcp.ts, so a new one has to be added below.
 * node --import tsx --test test/mcp-admin-tools.test.ts
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { pino } from "pino";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { createMcpServer, serveMcpRequest } from "../src/mcp.js";
import type { AuthUser, Requester } from "../src/auth.js";
import type { Services } from "../src/services.js";

/** Each admin tool with the smallest input its schema takes: a refused input would never reach the check. */
const ADMIN_TOOLS: Record<string, Record<string, unknown>> = {
  check_for_update: {},
  get_instance_settings: {},
  set_instance_settings: { MAX_UPLOAD_MB: 1 },
  test_model: { kind: "language", id: "openai:x" },
  list_models: { kind: "language" },
  check_model_retirements: {},
  list_workers: {},
  get_failure: { kind: "project", id: "p" },
  get_queue: {},
  list_failures: {},
  retry_failures: {},
  dismiss_failures: {},
  list_users: {},
  manage_users: { action: "approve", ids: ["u"] },
  set_user_queue_priority: { userId: "u", priority: null },
  set_user_resources: { userId: "u", resources: null },
  list_signup_rules: {},
  manage_signup_rules: { remove: ["r"] },
  add_font: { uploadId: "u" },
  remove_fonts: { ids: ["f"] },
};

type Access = Pick<Requester, "via" | "canAdminister">;

async function connect(role: "admin" | "user", access: Access) {
  const touched: string[] = [];
  // the per-account request rate reads the caller's own limits before a mutation; nothing else is there to read
  const ownLimits = { select: () => ({ from: () => ({ where: () => ({ limit: async () => [] }) }) }) };
  const known: Record<string, unknown> = {
    config: { APP_URL: "http://reelsaw.test", REELSAW_VERSION: "test" },
    log: pino({ level: "silent" }),
    telemetry: { capture: () => {} },
    settings: { get: () => ({ MAX_REQUESTS_PER_MINUTE: 0, MAX_REQUESTS_PER_HOUR: 0 }) },
    database: { db: ownLimits },
    entitlements: null,
  };
  const svc = new Proxy(known, {
    get(target, key) {
      if (key in target) return target[key as string];
      touched.push(String(key));
      throw new Error(`reached svc.${String(key)}`);
    },
  }) as unknown as Services;
  const user = { id: "caller", role, approvedAt: new Date(), banned: false, mustChangePassword: false } as unknown as AuthUser;
  const client = new Client({ name: "admin-tools-test", version: "0" });
  await client.connect(
    new StreamableHTTPClientTransport(new URL("http://reelsaw.test/api/mcp"), {
      fetch: (input, init) => {
        const req = new Request(input, init);
        return serveMcpRequest(req, () => createMcpServer(svc, user, access, req, "test"));
      },
    }),
  );
  const call = async (name: string, args: Record<string, unknown>) => {
    const res = await client.callTool({ name, arguments: args });
    return { isError: res.isError === true, text: (res.content as Array<{ text?: string }>)[0]?.text ?? "" };
  };
  return { client, call, touched };
}

describe("MCP admin tools", () => {
  it("the list here is every tool that calls an admin procedure", () => {
    const src = fs.readFileSync(path.join(import.meta.dirname, "..", "src", "mcp.ts"), "utf8");
    const tools = src
      .split(/server\.registerTool\(\s*"/)
      .slice(1)
      .filter((body) => body.includes("api.admin."))
      .map((body) => body.slice(0, body.indexOf('"')));
    assert.deepEqual(tools.sort(), Object.keys(ADMIN_TOOLS).sort());
  });

  for (const [who, role, access] of [
    ["an ordinary account's key", "user", { via: "apikey", canAdminister: true }],
    ["an admin's key without instance administration", "admin", { via: "apikey", canAdminister: false }],
    ["an admin's OAuth connector", "admin", { via: "oauth", canAdminister: false }],
  ] as const satisfies ReadonlyArray<readonly [string, "admin" | "user", Access]>)
    it(`${who} is refused by every one`, async () => {
      const { client, call, touched } = await connect(role, access);
      try {
        for (const [name, args] of Object.entries(ADMIN_TOOLS)) {
          const r = await call(name, args);
          assert.ok(r.isError && r.text.startsWith("FORBIDDEN:"), `${name}: ${r.text}`);
        }
        assert.deepEqual(touched, [], "refused before any service was used");
      } finally {
        await client.close();
      }
    });

  it("an admin's key with instance administration gets past the check", async () => {
    const { client, call } = await connect("admin", { via: "apikey", canAdminister: true });
    try {
      for (const [name, args] of Object.entries(ADMIN_TOOLS)) assert.doesNotMatch((await call(name, args)).text, /^(FORBIDDEN|Input validation)/, name);
    } finally {
      await client.close();
    }
  });
});
