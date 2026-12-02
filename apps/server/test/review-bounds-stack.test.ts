/**
 * transcripts.review takes at most MAX_REVIEW_DECISIONS decisions (lib/request-limits.ts). Before, the array was
 * unbounded and each flag searched it, so one call cost flags × decisions. allLikeThis rejects every name fix making
 * the same change. Needs only Postgres (lifecycle-harness.ts).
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

  const callerFor = async () => {
    const user = await h.svc.database.db.query.user.findFirst({ where: eq(schema.user.id, userId) });
    assert.ok(user);
    return appRouter.createCaller({
      svc: { ...h.svc, entitlements: null },
      who: { user, via: "session", canAdminister: false, session: null, blocked: null } as never,
      req: new Request("http://test.local"),
      requestId: "test",
      log: h.svc.log,
    });
  };

  it("refuses more decisions than the limit before touching the project", async (t) => {
    if (skip) return t.skip(skip);
    const caller = await callerFor();
    const projectId = await h.makeProject(userId, "done");
    const decisions = Array.from({ length: MAX_REVIEW_DECISIONS + 1 }, (_, i) => ({ id: `f${i}`, status: "accepted" as const }));
    await assert.rejects(caller.transcripts.review({ projectId, decisions, rerender: false }), (e: { code?: string }) => e.code === "BAD_REQUEST");
  });

  it("allLikeThis rejects every name fix making the same change, and leaves the rest", async (t) => {
    if (skip) return t.skip(skip);
    const caller = await callerFor();
    const projectId = await h.makeProject(userId, "done");
    const words = ["Justin", "Brown,", "said", "Brown", "and", "Browne", "met", "Brown"].map((text, i) => ({ text, start: i, end: i + 0.8 }));
    const fix = (id: string, wordIndex: number, o: Record<string, unknown> = {}) => ({
      id,
      kind: "entity",
      wordIndex,
      span: 1,
      start: wordIndex,
      end: wordIndex + 0.8,
      heard: words[wordIndex]?.text ?? "",
      suggested: "Brian",
      confidence: 0.9,
      status: "pending",
      ...o,
    });
    const flags = [
      fix("a", 1, { status: "auto" }), // "Brown," is the same change as "Brown": punctuation and case do not count
      fix("b", 3),
      fix("c", 5), // "Browne" → "Brian" is another change
      fix("d", 7, { suggested: "Bryan" }), // so is "Brown" → "Bryan"
    ];
    await h.pool.query(`insert into transcripts (project_id, text, words, raw_words, segments, flags) values ($1, 'x', $2, $2, '[]', $3)`, [
      projectId,
      JSON.stringify(words),
      JSON.stringify(flags),
    ]);
    const r = await caller.transcripts.review({ projectId, decisions: [{ id: "b", status: "rejected", allLikeThis: true }], rerender: false });
    assert.equal(r.changed, 1); // only the auto-applied one had changed the words
    const t2 = await caller.transcripts.get({ projectId });
    assert.deepEqual(Object.fromEntries((t2?.flags ?? []).map((f) => [f.id, f.status])), { a: "rejected", b: "rejected", c: "pending", d: "pending" });
  });
});
