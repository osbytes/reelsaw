/**
 * The retention sweep (retention.ts) against Postgres: the dry run changes nothing, each step removes what is due and
 * records it, Keep exempts a project, a second sweep finds nothing, and with notice on nothing goes before the
 * notice days. The instance's numbers stay 0; the test's account gets its days as a plan would
 * (`entitlements.retentionGroups`), so the sweep never touches other rows of the dev database.
 * Postgres only.  node --import tsx --test test/retention-sweep.test.ts
 */
import { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import { addDays } from "date-fns";
import { lifecycleHarness } from "./lifecycle-harness.js";
import { projectRetention, sweepRetention } from "../src/retention.js";
import type { RetentionDays } from "../src/retention-policy.js";
import type { Services } from "../src/services.js";

const h = lifecycleHarness();
const notReady = await h.ready();
const runtime = h.svc.settings.get() as unknown as Record<string, number>;
Object.assign(runtime, { SOURCE_RETENTION_DAYS: 0, CLIP_RETENTION_DAYS: 0, PROJECT_RETENTION_DAYS: 0, RETENTION_NOTICE_DAYS: 0, DELETED_RETENTION_DAYS: 7 });

after(() => h.cleanup());

describe("retention sweep", { skip: notReady ?? false }, () => {
  let userId: string;
  let plan: Partial<RetentionDays> = {};
  let svc: Services;
  before(async () => {
    userId = await h.makeUser();
    svc = {
      ...h.svc,
      entitlements: {
        grantsFor: async () => ({ plan: "test", planLabel: "Test", limits: {}, watermark: null, retention: plan, period: null }),
        retentionGroups: async () => ({ free: {}, plans: [{ plan: "test", retention: plan, userIds: [userId] }] }),
      },
    } as Services;
  });

  async function project(o: { idleDays: number; source?: boolean; keep?: boolean; clipIdleDays?: number }) {
    const id = await h.makeProject(userId, "done");
    await h.pool.query(
      `update projects set updated_at = now() - make_interval(days => $2::int), source_key = $3, source_bytes = $4, retention_keep = $5 where id = $1`,
      [id, o.idleDays, o.source ? `projects/${id}/source.mp4` : null, o.source ? 1000 : null, !!o.keep],
    );
    let clipId = "";
    if (o.clipIdleDays !== undefined) {
      clipId = await h.makeClip(id, 0, "done", { outputKey: `projects/${id}/clips/c.mp4` });
      await h.pool.query(`update clips set updated_at = now() - make_interval(days => $2::int), output_bytes = 500 where id = $1`, [clipId, o.clipIdleDays]);
    }
    return { id, clipId };
  }
  const row = async (id: string) =>
    (await h.pool.query(`select source_expired_at, source_bytes, deleted_at, retention_notice_at from projects where id = $1`, [id])).rows[0];
  const clipKey = async (id: string) => (await h.pool.query(`select output_key from clips where id = $1`, [id])).rows[0].output_key;

  it("reports without changing anything, then removes what is due, records it, and leaves Keep alone", async () => {
    plan = { SOURCE_RETENTION_DAYS: 14, CLIP_RETENTION_DAYS: 30, PROJECT_RETENTION_DAYS: 60 };
    const a = await project({ idleDays: 20, source: true, clipIdleDays: 40 });
    const kept = await project({ idleDays: 90, source: true, keep: true, clipIdleDays: 90 });
    const idle = await project({ idleDays: 70 });
    const fresh = await project({ idleDays: 1, source: true, clipIdleDays: 1 });

    const dry = await sweepRetention(svc, { dryRun: true });
    assert.equal(dry.dryRun, true);
    const mine = (kind: string) => dry.items.filter((i) => i.kind === kind).map((i) => i.projectId);
    assert.ok(mine("source").includes(a.id));
    assert.ok(mine("clip").includes(a.id));
    assert.ok(mine("project").includes(idle.id));
    for (const k of ["source", "clip", "project"]) assert.ok(!mine(k).includes(kept.id) && !mine(k).includes(fresh.id), k);
    assert.equal((await row(a.id)).source_expired_at, null);
    assert.ok(await clipKey(a.clipId));
    assert.equal((await row(idle.id)).deleted_at, null);

    await sweepRetention(svc);
    const ra = await row(a.id);
    assert.ok(ra.source_expired_at);
    assert.equal(ra.source_bytes, null);
    assert.equal(await clipKey(a.clipId), null);
    assert.ok(h.deletedKeys.includes(`projects/${a.id}/source.mp4`));
    assert.ok(h.deletedKeys.includes(`projects/${a.id}/clips/c.mp4`));
    assert.equal(await h.eventCount(a.id, "source.expired"), 1);
    assert.equal(await h.eventCount(a.id, "clips.expired"), 1);
    assert.ok((await row(idle.id)).deleted_at);
    const del = await h.pool.query(`select payload from events where project_id = $1 and type = 'project.deleted'`, [idle.id]);
    assert.equal(del.rows[0].payload.reason, "retention");
    assert.equal(del.rows[0].payload.idleDays, 60);
    const rk = await row(kept.id);
    assert.equal(rk.source_expired_at, null);
    assert.equal(rk.deleted_at, null);
    assert.ok(await clipKey(kept.clipId));
    assert.equal((await row(fresh.id)).source_expired_at, null);

    // idempotent: nothing of these is left to do
    const again = await sweepRetention(svc);
    const touched = again.items.filter((i) => [a.id, kept.id, idle.id, fresh.id].includes(i.projectId));
    assert.deepEqual(touched, []);
  });

  it("with notice on, announces first and removes only once the notice days have passed", async () => {
    plan = { SOURCE_RETENTION_DAYS: 14, CLIP_RETENTION_DAYS: 0, PROJECT_RETENTION_DAYS: 0 };
    runtime.RETENTION_NOTICE_DAYS = 3;
    try {
      const p = await project({ idleDays: 20, source: true });
      const r1 = await sweepRetention(svc);
      assert.ok(r1.items.some((i) => i.kind === "notice" && i.projectId === p.id));
      assert.ok(!r1.items.some((i) => i.kind === "source" && i.projectId === p.id));
      const stamped = await row(p.id);
      assert.ok(stamped.retention_notice_at);
      assert.equal(stamped.source_expired_at, null);
      const ev = await h.pool.query(`select payload from events where project_id = $1 and type = 'retention.notice'`, [p.id]);
      assert.equal(ev.rows.length, 1);
      assert.equal(ev.rows[0].payload.source, true);
      // what get_project shows: the notice plus three days
      const shown = await projectRetention(svc, p.id);
      assert.equal(shown?.sourceExpiresAt, addDays(stamped.retention_notice_at, 3).toISOString());

      // a day later: still there, and no second notice
      const r2 = await sweepRetention(svc, { now: addDays(new Date(), 1) });
      assert.ok(!r2.items.some((i) => i.projectId === p.id));
      assert.equal((await row(p.id)).source_expired_at, null);

      // past the notice days: removed
      await sweepRetention(svc, { now: addDays(new Date(), 3.1) });
      assert.ok((await row(p.id)).source_expired_at);
      assert.equal(await h.eventCount(p.id, "retention.notice"), 1);
    } finally {
      runtime.RETENTION_NOTICE_DAYS = 0;
    }
  });
});
