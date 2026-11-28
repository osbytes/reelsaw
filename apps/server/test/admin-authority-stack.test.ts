/**
 * An admin's limited credential (an API key without instance administration, an MCP/OAuth connector) acts as an
 * ordinary account: restoring or purging someone else's deleted project or clip is NOT_FOUND through it, while the
 * admin's own browser session still can (auth.ts `actsAsAdmin`). The procedures run in-process through the real router
 * against Postgres, the same way MCP tools reach them (mcp.ts builds its caller with the credential's `canAdminister`).
 *
 * Needs only Postgres (lifecycle-harness.ts; TEST_DATABASE_URL pointing at a migrated database).
 */
import { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import { eq } from "drizzle-orm";
import { appRouter } from "../src/trpc/router.js";
import { schema } from "../src/db/index.js";
import { lifecycleHarness } from "./lifecycle-harness.js";

const h = lifecycleHarness();
let skip: string | null = null;

describe("admin authority needs a credential that may administer", () => {
  let adminId: string;
  let victimId: string;
  before(async () => {
    skip = await h.ready();
    if (skip) return;
    adminId = await h.makeUser();
    victimId = await h.makeUser();
    await h.pool.query(`update "user" set role = 'admin', approved_at = now() where id = $1`, [adminId]);
    await h.pool.query(`update "user" set approved_at = now() where id = $1`, [victimId]);
  });
  after(() => h.cleanup());

  const as = async (via: "session" | "apikey" | "oauth", canAdminister: boolean) => {
    const user = await h.svc.database.db.query.user.findFirst({ where: eq(schema.user.id, adminId) });
    assert.ok(user);
    return appRouter.createCaller({
      svc: { ...h.svc, entitlements: null },
      who: { user, via, canAdminister, session: null, blocked: null } as never,
      req: new Request("http://test.local"),
      requestId: "test",
      log: h.svc.log,
    });
  };
  const deletedProject = async () => {
    const id = await h.makeProject(victimId, "done");
    await h.pool.query(`update projects set deleted_at = now() where id = $1`, [id]);
    return id;
  };
  const exists = async (id: string) => (await h.pool.query(`select deleted_at from projects where id = $1`, [id])).rows[0];

  it("a key without instance administration cannot purge or restore another account's deleted project", async (t) => {
    if (skip) return t.skip(skip);
    const id = await deletedProject();
    const api = await as("apikey", false);
    const notFound = (e: { code?: string }) => e.code === "NOT_FOUND";
    // a selection where every item fails answers with the first item's error (lib/each.ts)
    await assert.rejects(api.deleted.purge({ items: [{ kind: "project", id }] }), notFound);
    assert.ok(await exists(id), "the project is still there");
    await assert.rejects(api.deleted.restore({ items: [{ kind: "project", id }] }), notFound);
    await assert.rejects(api.projects.restore({ id }), notFound);
    assert.ok((await exists(id))?.deleted_at, "still deleted");
  });

  it("an OAuth connector cannot purge or restore another account's deleted clip", async (t) => {
    if (skip) return t.skip(skip);
    const projectId = await h.makeProject(victimId, "done");
    const clipId = await h.makeClip(projectId, 1, "done");
    await h.pool.query(`update clips set deleted_at = now() where id = $1`, [clipId]);
    const api = await as("oauth", false);
    const notFound = (e: { code?: string }) => e.code === "NOT_FOUND";
    await assert.rejects(api.clips.purge({ id: clipId }), notFound);
    await assert.rejects(api.clips.restore({ id: clipId }), notFound);
    const row = (await h.pool.query(`select deleted_at from clips where id = $1`, [clipId])).rows[0];
    assert.ok(row?.deleted_at, "the clip is still there and still deleted");
  });

  it("the admin's own session still restores another account's project", async (t) => {
    if (skip) return t.skip(skip);
    const id = await deletedProject();
    const api = await as("session", true);
    const r = await api.projects.restore({ id });
    assert.equal(r.changed, true);
    assert.equal((await exists(id))?.deleted_at, null);
  });
});
