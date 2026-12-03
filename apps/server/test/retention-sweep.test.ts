/**
 * The retention sweep (retention.ts) against Postgres: the dry run changes nothing, each step removes what is due and
 * records it, Keep exempts a project, a second sweep finds nothing, and with notice on nothing goes before the
 * notice days. A clip edit counts as project activity; each notice is in exactly one email, nothing goes until the notice
 * days after that email, and the email lists a project while any item it was noticed for is still due; an upload shared by projects whose sources all expired is released, work that
 * needs a source that cannot come back is refused before it is billed, and the dry run counts each byte once. The instance's numbers stay 0; the test's account gets its days as a plan would
 * (`entitlements.retentionGroups`), so the sweep never touches other rows of the dev database.
 * Postgres only.  node --import tsx --test test/retention-sweep.test.ts
 */
import { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import { addDays, addHours } from "date-fns";
import { lifecycleHarness } from "./lifecycle-harness.js";
import { projectRetention, sweepRetention } from "../src/retention.js";
import { deliverRetentionNotice, retentionEmail } from "../src/notify/retention.js";
import { extendProject, retryProject } from "../src/projects/service.js";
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

  async function project(o: { idleDays: number; source?: boolean; keep?: boolean; clipIdleDays?: number; clipEditedDays?: number; uploadId?: string }) {
    const id = await h.makeProject(userId, "done");
    await h.pool.query(
      `update projects set updated_at = now() - make_interval(days => $2::int), source_key = $3, source_bytes = $4, retention_keep = $5,
         source_type = case when $6::text is null then source_type else 'upload' end,
         source_meta = case when $6::text is null then source_meta else jsonb_build_object('uploadId', $6::text) end
       where id = $1`,
      [id, o.idleDays, o.source ? `projects/${id}/source.mp4` : null, o.source ? 1000 : null, !!o.keep, o.uploadId ?? null],
    );
    let clipId = "";
    if (o.clipIdleDays !== undefined) {
      clipId = await h.makeClip(id, 0, "done", { outputKey: `projects/${id}/clips/c.mp4` });
      await h.pool.query(
        `update clips set updated_at = now() - make_interval(days => $2::int), output_bytes = 500,
           edited_at = case when $3::int is null then null else now() - make_interval(days => $3::int) end where id = $1`,
        [clipId, o.clipIdleDays, o.clipEditedDays ?? null],
      );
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

  it("counts a clip edit that rendered nothing as the project's activity, in the sweep and in the dates it shows", async () => {
    plan = { SOURCE_RETENTION_DAYS: 14, CLIP_RETENTION_DAYS: 0, PROJECT_RETENTION_DAYS: 60 };
    // the project row is 90 days old, but a clip's title was edited 2 days ago
    const edited = await project({ idleDays: 90, source: true, clipIdleDays: 90, clipEditedDays: 2 });
    const idle = await project({ idleDays: 90, source: true, clipIdleDays: 90 });
    await sweepRetention(svc);
    const re = await row(edited.id);
    assert.equal(re.source_expired_at, null);
    assert.equal(re.deleted_at, null);
    const ri = await row(idle.id);
    assert.ok(ri.source_expired_at);
    assert.ok(ri.deleted_at);
    // get_project's dates count from the edit too
    const shown = await projectRetention(svc, edited.id);
    const editedAt = (await h.pool.query(`select edited_at from clips where id = $1`, [edited.clipId])).rows[0].edited_at as Date;
    assert.equal(shown?.sourceExpiresAt, addDays(editedAt, 14).toISOString());
    assert.equal(shown?.projectExpiresAt, addDays(editedAt, 60).toISOString());
    // a deleted clip's edit no longer counts
    await h.pool.query(`update clips set deleted_at = now() where id = $1`, [edited.clipId]);
    await sweepRetention(svc);
    assert.ok((await row(edited.id)).source_expired_at);
  });

  it("dry run counts each byte once, and reports what moving projects to Deleted frees at the purge apart", async () => {
    plan = { SOURCE_RETENTION_DAYS: 14, CLIP_RETENTION_DAYS: 30, PROJECT_RETENTION_DAYS: 60 };
    const p = await project({ idleDays: 70, source: true, clipIdleDays: 70 });
    // a deleted clip's file stays until the purge: the project step's bytes
    const gone = await h.makeClip(p.id, 1, "done", { outputKey: `projects/${p.id}/clips/d.mp4` });
    await h.pool.query(`update clips set deleted_at = now() - interval '70 days', updated_at = now() - interval '70 days', output_bytes = 300 where id = $1`, [
      gone,
    ]);
    const dry = await sweepRetention(svc, { dryRun: true });
    const of = (kind: string) => dry.items.filter((i) => i.kind === kind && i.projectId === p.id);
    assert.equal(of("source")[0]?.bytes, 1000);
    assert.equal(of("clip")[0]?.bytes, 500);
    assert.equal(of("project")[0]?.bytes, 300); // not the source's 1000 and the clip's 500 again
    assert.ok(dry.bytes >= 1500);
    assert.ok(dry.purgeBytes >= 300);
    const real = await sweepRetention(svc);
    const done = real.items.filter((i) => i.projectId === p.id);
    assert.deepEqual(
      done.map((i) => [i.kind, i.bytes]),
      [
        ["source", 1000],
        ["clip", 500],
        ["project", 300],
      ],
    );
  });

  it("releases an upload shared by projects once each one's source has expired", async () => {
    plan = { SOURCE_RETENTION_DAYS: 14, CLIP_RETENTION_DAYS: 0, PROJECT_RETENTION_DAYS: 0 };
    const uploadId = `u-${userId}-${Date.now()}`;
    await h.pool.query(`insert into uploads (id, user_id, filename, storage_key, size_bytes) values ($1, $2, 'v.mp4', $3, 1000)`, [
      uploadId,
      userId,
      `uploads/${uploadId}.mp4`,
    ]);
    const a = await project({ idleDays: 20, source: true, uploadId });
    const b = await project({ idleDays: 20, source: true, uploadId });
    await sweepRetention(svc);
    assert.ok((await row(a.id)).source_expired_at);
    assert.ok((await row(b.id)).source_expired_at);
    assert.equal((await h.pool.query(`select 1 from uploads where id = $1`, [uploadId])).rows.length, 0);
    assert.ok(h.deletedKeys.includes(`uploads/${uploadId}.mp4`));

    // with the upload gone, clipping more or retrying is refused before any minute is counted
    const before = (await h.pool.query(`select count(*)::int as n from source_usage where project_id = $1`, [a.id])).rows[0].n;
    await assert.rejects(
      extendProject(svc, { id: userId, admin: false }, a.id, { ranges: [{ startSec: 0, endSec: 30, mode: "find" }] }),
      /removed under the retention policy/,
    );
    await assert.rejects(
      svc.tx((u) => retryProject(svc, u, a.id)),
      /removed under the retention policy/,
    );
    assert.equal((await h.pool.query(`select count(*)::int as n from source_usage where project_id = $1`, [a.id])).rows[0].n, before);
  });

  /** the sweep and the email with mail on: every email captured, the test's account approved to get it */
  function mailing() {
    const sent: Array<{ text: string; key?: string }> = [];
    const m = {
      ...svc,
      config: { ...h.svc.config, APP_URL: "https://app.example.test/", BETTER_AUTH_SECRET: "s".repeat(32) },
      email: {
        enabled: true,
        send: async (mail: { text: string }, o?: { idempotencyKey?: string }) => void sent.push({ text: mail.text, key: o?.idempotencyKey }),
      },
    } as unknown as Services;
    return { m, sent };
  }
  const pendingOf = async (id: string) =>
    (await h.pool.query(`select retention_mail_pending as pending, retention_notice_at as at from projects where id = $1`, [id])).rows[0] as {
      pending: boolean;
      at: Date;
    };

  it("puts each notice in exactly one email, and removes nothing until the notice days after that email", async () => {
    plan = { SOURCE_RETENTION_DAYS: 14, CLIP_RETENTION_DAYS: 0, PROJECT_RETENTION_DAYS: 0 };
    runtime.RETENTION_NOTICE_DAYS = 3;
    await h.pool.query(`update "user" set approved_at = now() where id = $1`, [userId]);
    const { m, sent } = mailing();
    try {
      const t0 = new Date();
      const p1 = await project({ idleDays: 20, source: true });
      await sweepRetention(m, { now: t0 });
      assert.equal((await pendingOf(p1.id)).pending, true);
      const [ev] = (await h.pool.query(`select payload from events where type = 'retention.notice' and project_id = $1`, [p1.id])).rows;
      const deps = { ...m, email: { enabled: true } } as unknown as Parameters<typeof retentionEmail.key>[0]["deps"];
      assert.equal(await retentionEmail.key({ event: { payload: ev.payload } as never, db: h.svc.database.db as never, deps }), `retention:${userId}`);

      // the email an hour later lists it; its days count from the send
      await deliverRetentionNotice(m, userId, addHours(t0, 1));
      assert.equal(sent.length, 1);
      assert.match(sent[0]?.text ?? "", new RegExp(p1.id));
      const after1 = await pendingOf(p1.id);
      assert.equal(after1.pending, false);
      assert.equal(after1.at.getTime(), addHours(t0, 1).getTime());
      await deliverRetentionNotice(m, userId, addHours(t0, 1.5)); // nothing pending: nothing sent
      assert.equal(sent.length, 1);

      // a project noticed after that email went out waits for an email of its own: past the notice days nothing of it
      // goes (p1, mailed, does), and a day without its email stamps it again, which queues another try
      const p2 = await project({ idleDays: 20, source: true });
      await sweepRetention(m, { now: addHours(t0, 2) });
      assert.equal((await pendingOf(p2.id)).pending, true);
      await sweepRetention(m, { now: addHours(t0, 3 * 24 + 2) });
      assert.ok((await row(p1.id)).source_expired_at);
      assert.equal((await row(p2.id)).source_expired_at, null);
      assert.equal(await h.eventCount(p2.id, "retention.notice"), 2);
      assert.equal((await pendingOf(p2.id)).pending, true);

      // its email lists it alone, once
      await deliverRetentionNotice(m, userId, addHours(t0, 3 * 24 + 3));
      assert.equal(sent.length, 2);
      assert.match(sent[1]?.text ?? "", new RegExp(p2.id));
      assert.doesNotMatch(sent[1]?.text ?? "", new RegExp(p1.id));
      assert.notEqual(sent[0]?.key, sent[1]?.key);
      await sweepRetention(m, { now: addHours(t0, 6 * 24 + 2) });
      assert.equal((await row(p2.id)).source_expired_at, null);
      await sweepRetention(m, { now: addHours(t0, 6 * 24 + 4) });
      assert.ok((await row(p2.id)).source_expired_at);
      assert.equal(await h.eventCount(p1.id, "retention.notice"), 1);
    } finally {
      runtime.RETENTION_NOTICE_DAYS = 0;
    }
  });

  it("keeps a project in the email while any item it was noticed for is still due, and drops it when none is", async () => {
    plan = { SOURCE_RETENTION_DAYS: 0, CLIP_RETENTION_DAYS: 14, PROJECT_RETENTION_DAYS: 0 };
    runtime.RETENTION_NOTICE_DAYS = 3;
    await h.pool.query(`update "user" set approved_at = now() where id = $1`, [userId]);
    const { m, sent } = mailing();
    try {
      const t0 = new Date();
      const a = await project({ idleDays: 20, clipIdleDays: 20 });
      const other = await h.makeClip(a.id, 1, "done", { outputKey: `projects/${a.id}/clips/o.mp4` });
      await h.pool.query(`update clips set updated_at = now() - interval '20 days' where id = $1`, [other]);
      const b = await project({ idleDays: 20, clipIdleDays: 20 });
      await sweepRetention(m, { now: t0 });
      assert.equal((await pendingOf(a.id)).pending, true);
      assert.equal((await pendingOf(b.id)).pending, true);
      // within the email's delay: one clip of a re-rendered (its clock and the project's restart), b's only clip too
      await h.pool.query(`update clips set updated_at = $2 where id = $1`, [a.clipId, addHours(t0, 0.5)]);
      await h.pool.query(`update projects set updated_at = $2 where id = $1`, [a.id, addHours(t0, 0.5)]);
      await h.pool.query(`update clips set updated_at = $2 where id = $1`, [b.clipId, addHours(t0, 0.5)]);
      await deliverRetentionNotice(m, userId, addHours(t0, 1));
      const mail = sent.at(-1)?.text ?? "";
      assert.match(mail, new RegExp(a.id)); // its other clip's notice still applies
      assert.match(mail, /1 rendered clip/);
      assert.doesNotMatch(mail, new RegExp(b.id)); // nothing it was noticed for is due any more
      assert.equal((await pendingOf(b.id)).pending, false);
      // a's untouched clip goes three days after the email, the re-rendered one stays
      await sweepRetention(m, { now: addHours(t0, 3 * 24 + 2) });
      assert.equal(await clipKey(other), null);
      assert.ok(await clipKey(a.clipId));
    } finally {
      runtime.RETENTION_NOTICE_DAYS = 0;
    }
  });
});
