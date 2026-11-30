/**
 * MCP server and API keys against the running app: keys authenticate MCP, tRPC and media routes;
 * tools see only the caller's projects; a revoked key stops working.
 * Run: pnpm --filter @reelsaw/server test   (needs `docker compose up`)
 */
import { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { Client } from "@modelcontextprotocol/client";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { BASE, createKey, db, signUp } from "./helpers.js";

function mcpInit(headers: Record<string, string>) {
  return fetch(`${BASE}/api/mcp`, {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json, text/event-stream", ...headers },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "test", version: "0" } },
    }),
  });
}

describe("mcp", () => {
  const pool = db();
  let owner: Awaited<ReturnType<typeof signUp>>;
  let other: Awaited<ReturnType<typeof signUp>>;
  let apiKey: { id: string; key: string };
  const mine = randomUUID();
  const theirs = randomUUID();
  let client: Client;

  before(async () => {
    owner = await signUp();
    other = await signUp();
    apiKey = await createKey(owner.cookie, "test");
    for (const [id, uid, title] of [
      [mine, owner.userId, "Mine"],
      [theirs, other.userId, "Theirs"],
    ] as const) {
      await pool.query(
        `insert into projects (id, user_id, title, source_type, source_url, duration_sec, status, settings) values ($1, $2, $3, 'url', 'https://example.com/v.mp4', 61, 'done', '{}')`,
        [id, uid, title],
      );
      await pool.query(
        `insert into transcripts (project_id, language, text, words, raw_words, segments, flags) values ($1, 'en', 'hello world', $2, $2, $3, '[]')`,
        [
          id,
          JSON.stringify([
            { text: "hello", start: 0, end: 0.5 },
            { text: "world", start: 0.5, end: 1 },
          ]),
          JSON.stringify([
            { start: 0, end: 1, text: "hello world" },
            { start: 60, end: 61, text: "bye" },
          ]),
        ],
      );
      await pool.query(
        `insert into clips (id, project_id, index, title, hook, start_sec, end_sec, score, reasoning, hashtags, status) values ($1, $2, 0, 'Clip', 'Hook', 0, 1, 80, 'why', '[]', 'done')`,
        [randomUUID(), id],
      );
    }
    client = new Client({ name: "test", version: "0" });
    await client.connect(new StreamableHTTPClientTransport(new URL("/api/mcp", BASE), { requestInit: { headers: { authorization: `Bearer ${apiKey.key}` } } }));
  });

  after(async () => {
    await client?.close().catch(() => {});
    await pool.query(`delete from "user" where id = any($1)`, [[owner?.userId, other?.userId].filter(Boolean)]);
    await pool.end();
  });

  it("rejects anonymous and bad keys", async () => {
    assert.equal((await mcpInit({})).status, 401);
    assert.equal((await mcpInit({ authorization: "Bearer rs_nope" })).status, 401);
  });

  it("lists the tools", async () => {
    const names = (await client.listTools()).tools.map((t) => t.name).sort();
    for (const n of [
      "list_projects",
      "get_project",
      "check_source",
      "create_project",
      "wait_for_project",
      "get_transcript",
      "search_clips",
      "get_clip",
      "update_clip",
      "create_clip",
      "rerender_clips",
      "export_project",
      "delete_projects",
      "purge_deleted",
      "search_assets",
      "set_default_bumper",
      "set_project_bumpers",
      "set_clip_bumpers",
      "restore_deleted",
      "update_project",
      "delete_clips",
      "add_asset",
      "update_asset",
      "delete_asset",
      "asset_usage",
      "list_layer_templates",
      "save_layer_template",
      "update_layer_template",
      "delete_layer_template",
      "refine_project",
      "apply_layer_template",
      "list_deleted",
    ])
      assert.ok(names.includes(n), n);
    // an account that does not administer is not shown the admin tools (ADMIN_TOOLS); their procedures refuse anyway
    for (const n of ["list_users", "get_queue", "set_instance_settings", "add_font"]) assert.ok(!names.includes(n), n);
  });

  it("sees only the caller's projects", async () => {
    const r = await client.callTool({ name: "list_projects", arguments: {} });
    const page = JSON.parse((r.content as Array<{ text: string }>)[0]!.text) as {
      projects: Array<{ id: string; title: string; clips: string }>;
      total: number;
      nextCursor: string | null;
    };
    const rows = page.projects;
    assert.equal(page.total, 1);
    assert.equal(page.nextCursor, null);
    assert.deepEqual(
      rows.map((p) => p.id),
      [mine],
    );
    assert.equal(rows[0]!.clips, "1/1 rendered");
    const denied = await client.callTool({ name: "get_project", arguments: { id: theirs } });
    assert.equal(denied.isError, true);
    assert.match((denied.content as Array<{ text: string }>)[0]!.text, /NOT_FOUND/);
  });

  it("returns a timed transcript with range and truncation", async () => {
    const all = await client.callTool({ name: "get_transcript", arguments: { id: mine } });
    const text = (all.content as Array<{ text: string }>)[0]!.text;
    assert.match(text, /\[0:00\] hello world\n\[1:00\] bye/);
    const late = await client.callTool({ name: "get_transcript", arguments: { id: mine, fromSec: 30 } });
    assert.doesNotMatch((late.content as Array<{ text: string }>)[0]!.text, /hello/);
  });

  it("validates tool input", async () => {
    const r = await client.callTool({ name: "create_project", arguments: { sourceUrl: "not a url" } });
    assert.equal(r.isError, true);
  });

  it("searches an empty library and validates set_clip_bumpers input", async () => {
    const r = await client.callTool({ name: "search_assets", arguments: { source: "library" } });
    assert.deepEqual(JSON.parse((r.content as Array<{ text: string }>)[0]!.text), { provider: "library", items: [] });
    const noClips = await client.callTool({ name: "set_clip_bumpers", arguments: { projectId: mine, clipIds: [], rerender: false } });
    assert.equal(noClips.isError, true);
    const foreign = await client.callTool({
      name: "set_clip_bumpers",
      arguments: { projectId: theirs, clipIds: [randomUUID()], intro: "none", rerender: false },
    });
    assert.equal(foreign.isError, true);
    assert.match((foreign.content as Array<{ text: string }>)[0]!.text, /NOT_FOUND/);
    const got = await client.callTool({ name: "get_project", arguments: { id: mine } });
    const p = JSON.parse((got.content as Array<{ text: string }>)[0]!.text) as { bumpers: { intro: { source: string } }; clips: Array<{ bumpers: unknown }> };
    assert.equal(p.bumpers.intro.source, "none");
    assert.ok(p.clips[0]!.bumpers);
  });

  const call = async <T>(name: string, args: Record<string, unknown>) => {
    const r = await client.callTool({ name, arguments: args });
    const text = (r.content as Array<{ text: string }>)[0]!.text;
    return { isError: r.isError === true, text, data: (r.isError ? null : JSON.parse(text)) as T };
  };

  it("update_project saves title and settings without re-running anything", async () => {
    const r = await call<{ changed: string[]; needsReanalyze: boolean; needsRerender: boolean; hint?: string }>("update_project", {
      id: mine,
      title: "Renamed",
      settings: { focus: "money", captionSize: 1.2 },
    });
    assert.equal(r.isError, false, r.text);
    assert.deepEqual(r.data.changed.sort(), ["captionSize", "focus", "title"]);
    assert.equal(r.data.needsReanalyze, true);
    assert.equal(r.data.needsRerender, true);
    const p = (await call<{ title: string; status: string; settings: Record<string, unknown> }>("get_project", { id: mine })).data;
    assert.equal(p.title, "Renamed");
    assert.equal(p.status, "done"); // nothing re-ran
    assert.equal(p.settings.focus, "money");
    assert.equal(p.settings.captionSize, 1.2);
    assert.equal(p.settings.captions, undefined); // a partial patch writes only its keys
    const cleared = await call<{ changed: string[] }>("update_project", { id: mine, clear: ["focus"] });
    assert.deepEqual(cleared.data.changed, ["focus"]);
    assert.equal((await call<{ settings: Record<string, unknown> }>("get_project", { id: mine })).data.settings.focus, undefined);
    const bumper = await call("update_project", { id: mine, settings: { introAssetId: "x" } });
    assert.equal(bumper.isError, true);
    assert.match(bumper.text, /set_project_bumpers/);
    const bad = await call("update_project", { id: mine, settings: { minClipSeconds: 90, maxClipSeconds: 60 } });
    assert.equal(bad.isError, true);
    assert.equal((await call("update_project", { id: theirs, title: "Mine now" })).isError, true);
  });

  it("delete_clips hides a clip until restore_deleted brings it back", async () => {
    const p = (await call<{ clips: Array<{ id: string }> }>("get_project", { id: mine })).data;
    const id = p.clips[0]!.id;
    // projectId is read from the clip when left out
    const del = await call<{ deleted: number }>("delete_clips", { clipIds: [id] });
    assert.equal(del.isError, false, del.text);
    assert.equal(del.data.deleted, 1);
    const after = (await call<{ clips: unknown[]; replacedClips: Array<{ id: string }> }>("get_project", { id: mine })).data;
    assert.equal(after.clips.length, 0);
    assert.deepEqual(
      after.replacedClips.map((c) => c.id),
      [id],
    );
    const gone = await call("get_clip", { id });
    assert.equal(gone.isError, true);
    assert.match(gone.text, /restore_deleted/);
    const back = await call<{ restored: number; results: Array<{ ok: boolean }> }>("restore_deleted", { items: [{ kind: "clip", id }] });
    assert.equal(back.data.restored, 1, back.text);
    assert.equal((await call<{ clips: unknown[] }>("get_project", { id: mine })).data.clips.length, 1);
    const theirClip = (await pool.query(`select id from clips where project_id = $1`, [theirs])).rows[0]!.id as string;
    assert.equal((await call("delete_clips", { clipIds: [theirClip] })).isError, true);
  });

  it("get_project detail concise leaves out settings and links", async () => {
    const full = await call("get_project", { id: mine });
    const short = await call<{ settings?: unknown; clips: Array<{ id: string; videoUrl?: unknown }> }>("get_project", { id: mine, detail: "concise" });
    assert.equal(short.data.settings, undefined);
    assert.equal(short.data.clips[0]?.videoUrl, undefined);
    assert.ok(short.text.length < full.text.length / 2, `${short.text.length} vs ${full.text.length}`);
  });

  // RETIRED_TOOLS: merged names are not listed but still answered for a release, as their replacement
  it("answers a retired tool name it no longer lists", async () => {
    const names = (await client.listTools()).tools.map((t) => t.name);
    assert.ok(!names.includes("delete_clip") && !names.includes("restore_clip"));
    const id = (await call<{ clips: Array<{ id: string }> }>("get_project", { id: mine })).data.clips[0]?.id ?? "";
    const del = await call<{ changed: boolean }>("delete_clip", { id });
    assert.equal(del.data.changed, true, del.text);
    const back = await call<{ restored: number }>("restore_clip", { id });
    assert.equal(back.data.restored, 1, back.text);
  });

  it("update_asset renames only the caller's library items", async () => {
    const asset = randomUUID();
    await pool.query(
      `insert into assets (id, user_id, kind, name, duration_sec, width, height, has_audio, source_key, size_bytes) values ($1, $2, 'image', 'Old', 3, 1080, 1920, false, 'bumpers/x.png', 10)`,
      [asset, owner.userId],
    );
    const r = await call<{ name: string; previousName: string }>("update_asset", { assetId: asset, name: "  New name " });
    assert.equal(r.isError, false, r.text);
    assert.deepEqual([r.data.previousName, r.data.name], ["Old", "New name"]);
    assert.equal((await pool.query(`select name from assets where id = $1`, [asset])).rows[0]!.name, "New name");
    assert.equal((await call("update_asset", { assetId: asset, name: "   " })).isError, true);
    assert.equal((await call("update_asset", { assetId: randomUUID(), name: "x" })).isError, true);
  });

  it("update_asset replaces tags; asset_usage reads asset_refs", async () => {
    const asset = randomUUID();
    await pool.query(
      `insert into assets (id, user_id, kind, name, duration_sec, width, height, has_audio, source_key, size_bytes) values ($1, $2, 'image', 'Logo', 3, 1080, 1920, false, 'assets/x/source.png', 10)`,
      [asset, owner.userId],
    );
    const r = await call<{ tags: string[] }>("update_asset", { assetId: asset, tags: ["Brand", "brand", "blue"] });
    assert.equal(r.isError, false, r.text);
    assert.deepEqual(r.data.tags, ["brand", "blue"]);
    const u = await call<{ projects: unknown[] }>("asset_usage", { assetId: asset });
    assert.deepEqual(u.data.projects, []);
    assert.equal((await call("update_asset", { assetId: asset, tags: Array(50).fill("t") })).isError, true);
  });

  it("authenticates tRPC and media routes with the key", async () => {
    const h = { authorization: `Bearer ${apiKey.key}` };
    const t = await fetch(`${BASE}/api/trpc/projects.list`, { headers: h });
    assert.equal(t.status, 200);
    const body = (await t.json()) as { result: { data: { items: Array<{ id: string }> } } };
    assert.deepEqual(
      body.result.data.items.map((p) => p.id),
      [mine],
    );
    // the project has no stored source: auth passes (not 401), the file is missing (404)
    assert.equal((await fetch(`${BASE}/media/source/${mine}`, { headers: h })).status, 404);
    assert.equal((await fetch(`${BASE}/media/source/${theirs}`, { headers: h })).status, 404);
    assert.equal((await fetch(`${BASE}/api/trpc/projects.list`)).status, 401);
  });

  it("export_project gives a keyed zip link, or a share link that needs no sign-in", async () => {
    await pool.query(`update clips set output_key = 'clips/mcp-export.mp4' where project_id = $1`, [mine]);
    const keyed = await call<{ url: string; shared: boolean; clips: number }>("export_project", { id: mine });
    assert.equal(keyed.data.shared, false); // an API-key caller can send the header itself
    assert.match(keyed.data.url, new RegExp(`/api/projects/${mine}/export\\.zip$`));
    assert.equal(keyed.data.clips, 1);
    assert.equal((await fetch(keyed.data.url)).status, 401);
    // share: true is what an OAuth caller (a connector in Claude or ChatGPT) gets by default
    const shared = await call<{ url: string; shared: boolean; linkId: string }>("export_project", { id: mine, share: true });
    assert.equal(shared.data.shared, true);
    assert.ok(shared.data.linkId);
    assert.doesNotMatch(shared.data.url, /export\.zip/);
    // anonymous: the link authorizes (the fixture clip has no file, so anything but 401/403)
    const anon = await fetch(shared.data.url);
    assert.ok(![401, 403].includes(anon.status), `share link answered ${anon.status}`);
    const again = await call<{ linkId: string }>("export_project", { id: mine, share: true });
    assert.equal(again.data.linkId, shared.data.linkId); // the active link is reused
    assert.equal((await call("export_project", { id: theirs, share: true })).isError, true);
  });

  it("stops working once revoked", async () => {
    const res = await fetch(`${BASE}/api/auth/api-key/delete`, {
      method: "POST",
      headers: { "content-type": "application/json", origin: BASE, cookie: owner.cookie },
      body: JSON.stringify({ keyId: apiKey.id }),
    });
    assert.equal(res.status, 200, res.statusText);
    assert.equal((await mcpInit({ authorization: `Bearer ${apiKey.key}` })).status, 401);
  });
});
