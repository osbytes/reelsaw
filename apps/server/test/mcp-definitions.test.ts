/**
 * The MCP tool catalogue as clients see it (tools/list over the stdio bridge, no instance needed): the exact tool
 * set, so adding or dropping a tool is deliberate, and the quality bar every definition has to meet: each input
 * property (nested ones included) is described, and each description says what the tool returns. `/api/mcp`
 * advertises the same catalogue (mcp-stdio.test.ts checks that against the running app).
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { pino } from "pino";
import { Client, InMemoryTransport } from "@modelcontextprotocol/client";
import { createStdioBridge } from "../src/mcp-stdio.js";
import { ADMIN_TOOLS, INSTRUCTIONS, TOOL_NAMES } from "../src/mcp-tools.js";

const EXPECTED = [
  "add_asset",
  "add_font",
  "add_transcript_correction",
  "add_transcript_cut",
  "apply_framing",
  "apply_layer_template",
  "asset_usage",
  "billing_checkout_url",
  "billing_portal_url",
  "check_for_update",
  "check_model_retirements",
  "check_source",
  "clear_media_links",
  "create_clip",
  "create_project",
  "create_webhook",
  "delete_asset",
  "delete_clip",
  "delete_clips",
  "delete_layer_template",
  "delete_project",
  "delete_projects",
  "delete_webhook",
  "dismiss_failures",
  "export_decisions",
  "export_project",
  "extend_project",
  "forget_decisions",
  "get_billing",
  "get_clip",
  "get_clip_captions",
  "get_email_preferences",
  "get_failure",
  "get_instance_settings",
  "get_locale_preferences",
  "get_media_links",
  "get_project",
  "get_project_defaults",
  "get_project_events",
  "get_project_transcript_file",
  "get_queue",
  "get_transcript",
  "import_transcript",
  "list_decisions",
  "list_deleted",
  "list_failures",
  "list_fonts",
  "list_languages",
  "list_layer_templates",
  "list_media_links",
  "list_models",
  "list_projects",
  "list_releases",
  "list_signup_rules",
  "list_transcript_flags",
  "list_upgrade_work",
  "list_users",
  "list_webhook_deliveries",
  "list_webhooks",
  "list_workers",
  "manage_signup_rules",
  "manage_users",
  "purge_asset",
  "purge_clip",
  "purge_layer_template",
  "purge_project",
  "reanalyze_project",
  "refine_project",
  "remove_fonts",
  "report_issue",
  "rerender_clip",
  "rerender_clips",
  "rerender_projects",
  "resend_webhook_delivery",
  "restore_asset",
  "restore_clip",
  "restore_layer_template",
  "restore_project",
  "retry_failures",
  "retry_project",
  "retry_projects",
  "review_transcript_flags",
  "revoke_media_link",
  "rotate_webhook_secret",
  "save_layer_template",
  "search_assets",
  "search_clips",
  "set_clip_bumpers",
  "set_default_bumper",
  "set_email_preferences",
  "set_instance_settings",
  "set_learning",
  "set_locale_preferences",
  "set_project_bumpers",
  "set_project_defaults",
  "set_project_source_text",
  "set_user_queue_priority",
  "set_user_resources",
  "start_upgrade_work",
  "test_model",
  "test_webhook",
  "update_asset",
  "update_clip",
  "update_layer_template",
  "update_project",
  "update_project_style",
  "update_webhook",
  "wait_for_project",
];

type Json = { type?: string | string[]; description?: string; properties?: Record<string, Json>; items?: Json; anyOf?: Json[] };

/** Every property path under a JSON schema whose description is missing (object properties, array items' objects, unions). */
function undescribed(schema: Json, at: string, out: string[] = []): string[] {
  for (const [k, v] of Object.entries(schema.properties ?? {})) {
    const path = `${at}.${k}`;
    if (!v.description?.trim() && !(v.anyOf ?? []).some((x) => x.description?.trim())) out.push(path);
    for (const sub of [v, v.items, ...(v.anyOf ?? []), ...(v.anyOf ?? []).map((x) => x.items)]) if (sub?.properties) undescribed(sub, path, out);
  }
  return out;
}

async function listTools(admin = true) {
  const env = { REELSAW_URL: "http://127.0.0.1:1", ...(admin ? { REELSAW_ADMIN_TOOLS: "true" } : {}) };
  const bridge = createStdioBridge(env, pino({ level: "silent" }));
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  await bridge.server.connect(serverSide);
  const client = new Client({ name: "test", version: "0" });
  await client.connect(clientSide);
  try {
    return { tools: (await client.listTools()).tools, instructions: client.getInstructions() };
  } finally {
    await client.close();
    await bridge.close();
  }
}

describe("mcp tool definitions", () => {
  it("advertises exactly the expected tools", async () => {
    const { tools } = await listTools();
    assert.deepEqual(tools.map((t) => t.name).sort(), EXPECTED);
    assert.deepEqual([...TOOL_NAMES].sort(), EXPECTED);
  });

  it("binds every tool on /api/mcp too", () => {
    const src = fs.readFileSync(new URL("../src/mcp.ts", import.meta.url), "utf8");
    for (const name of EXPECTED) assert.match(src, new RegExp(`"${name}",\\s*TOOLS\\.${name},`), `mcp.ts registers ${name}`);
  });

  // a tool over an admin procedure is listed only to admins: every registration that calls api.admin.* is in ADMIN_TOOLS
  it("lists exactly the tools over admin procedures as admin tools", () => {
    const src = fs.readFileSync(new URL("../src/mcp.ts", import.meta.url), "utf8");
    const blocks = src.split(/server\.registerTool\(/).slice(1);
    const overAdmin = blocks.filter((b) => /api\.admin\./.test(b)).map((b) => /^\s*"(\w+)"/.exec(b)?.[1]);
    assert.deepEqual(overAdmin.sort(), [...ADMIN_TOOLS].sort());
  });

  it("describes every input property, nested ones included", async () => {
    const { tools } = await listTools();
    const missing = tools.flatMap((t) => undescribed(t.inputSchema as Json, t.name));
    assert.deepEqual(missing, [], `input properties without a description:\n  ${missing.join("\n  ")}`);
  });

  it("says what each tool returns, with a title, in a few sentences", async () => {
    const { tools } = await listTools();
    for (const t of tools) {
      assert.ok(t.title?.trim(), `${t.name} has a title`);
      assert.match(t.description ?? "", /Returns|→/, `${t.name}: the description says what it returns`);
      assert.ok((t.description ?? "").length <= 520, `${t.name}: the description stays short (${t.description?.length} chars)`);
    }
  });

  // A tool without annotations reads as "may destroy data, not idempotent" to clients (the MCP defaults), so
  // every tool says what it does: readOnlyHint for reads, destructiveHint and/or idempotentHint for writes.
  it("annotates every tool as a read or a kind of write", async () => {
    const { tools } = await listTools();
    const bare = tools.filter((t) => {
      const a = t.annotations ?? {};
      return a.readOnlyHint !== true && a.destructiveHint === undefined && a.idempotentHint === undefined;
    });
    assert.deepEqual(
      bare.map((t) => t.name),
      [],
      "tools without readOnlyHint, destructiveHint or idempotentHint",
    );
  });

  // The list is paid for in context on every conversation, and tool choice degrades as it grows (PRINCIPLES.md,
  // "The default list is small and budgeted"). A ratchet like scripts/lint-baseline.json: the count and the size of
  // tools/list may only go down, and a change that lowers them lowers these ceilings. Aim: about 30 tools, ~60k chars.
  it("keeps the tool list within its ratcheted budget", async () => {
    const MAX_TOOLS = 88;
    const MAX_CHARS = 150_600;
    const { tools } = await listTools(false); // what an account that does not administer is sent
    const chars = JSON.stringify(tools).length;
    assert.ok(tools.length <= MAX_TOOLS, `${tools.length} tools > ${MAX_TOOLS}: extend an existing tool instead of adding one`);
    assert.ok(chars <= MAX_CHARS, `tools/list is ${chars} chars > ${MAX_CHARS}: trim descriptions or merge tools`);
    assert.ok(tools.length === MAX_TOOLS, `${tools.length} tools: lower MAX_TOOLS to ${tools.length}`);
    assert.ok(chars > MAX_CHARS - 2_000, `tools/list shrank to ${chars} chars: lower MAX_CHARS to about ${chars + 100}`);
  });

  it("maps which tool to use when in the server instructions", async () => {
    const { instructions } = await listTools();
    assert.equal(instructions, INSTRUCTIONS);
    for (const w of ["inspect:", "change:", "recover:", "render:"]) assert.ok(INSTRUCTIONS.includes(w), w);
  });
});
