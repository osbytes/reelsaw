/**
 * transcripts.review takes at most MAX_REVIEW_DECISIONS decisions (lib/request-limits.ts). Before, the array was
 * unbounded and each flag searched it, so one call cost flags × decisions. Needs only Postgres (lifecycle-harness.ts).
 */
import { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import { eq } from "drizzle-orm";
import { appRouter } from "../src/trpc/router.js";
import { schema } from "../src/db/index.js";
import { MAX_REVIEW_DECISIONS } from "../src/lib/request-limits.js";
import { lifecycleHarness } from "./lifecycle-harness.js";

const h = lifecycleHarness();
let skip: string | null = null;

describe("transcripts.review bounds", () => {
  let userId: string;
  before(async () => {
    skip = await h.ready();
    if (skip) return;
    userId = await h.makeUser();
    await h.pool.query(`update "user" set approved_at = now() where id = $1`, [userId]);
  });
  after(() => h.cleanup());

  it("refuses more decisions than the limit before touching the project", async (t) => {
    if (skip) return t.skip(skip);
    const user = await h.svc.database.db.query.user.findFirst({ where: eq(schema.user.id, userId) });
    assert.ok(user);
    const caller = appRouter.createCaller({
      svc: { ...h.svc, entitlements: null },
      who: { user, via: "session", canAdminister: false, session: null, blocked: null } as never,
      req: new Request("http://test.local"),
      requestId: "test",
      log: h.svc.log,
    });
    const projectId = await h.makeProject(userId, "done");
    const decisions = Array.from({ length: MAX_REVIEW_DECISIONS + 1 }, (_, i) => ({ id: `f${i}`, status: "accepted" as const }));
    await assert.rejects(caller.transcripts.review({ projectId, decisions, rerender: false }), (e: { code?: string }) => e.code === "BAD_REQUEST");
  });
});
