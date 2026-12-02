/**
 * Stop and Re-run (projects/service.ts `stopOwnedProject`, `rerunProject`): stopping ends the run as stopped, not
 * failed, and supersedes the work still running; re-running starts over from the source with a new transcript and new
 * picks, keeping the clips the user made. Postgres only.
 * node --import tsx --test test/stop-rerun.test.ts
 */
import { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { lifecycleHarness } from "./lifecycle-harness.js";
import { rerunProject, stopOwnedProject } from "../src/projects/service.js";
import { failedCounts } from "../src/search.js";
import { QUEUES } from "../src/queue/boss.js";

const h = lifecycleHarness();
const notReady = await h.ready();

describe("stop and re-run", { skip: notReady ?? false }, () => {
  let userId: string;
  before(async () => {
    userId = await h.makeUser();
  });
  after(() => h.cleanup());

  const owner = () => ({ id: userId, admin: false });
  const project = async (id: string) =>
    (await h.pool.query(`select status, stage, stage_seq, failure_cause, run_seq, run_reason, deleted_at from projects where id = $1`, [id])).rows[0];
  const clip = async (id: string) => (await h.pool.query(`select status, failure_cause, render_gen, deleted_at from clips where id = $1`, [id])).rows[0];
  const lastPayload = async (id: string, type: string) =>
    (await h.pool.query(`select payload from events where project_id = $1 and type = $2 order by id desc limit 1`, [id, type])).rows[0]?.payload;
  const queued = async (id: string) =>
    (await h.pool.query(`select name from pgboss.job where singleton_key = $1 and state in ('created','retry')`, [id])).rows.map((r) => r.name);
  const withTranscript = async (id: string) => {
    await h.pool.query(`insert into transcripts (project_id, text, words, segments) values ($1, 'hi', '[]'::jsonb, '[]'::jsonb)`, [id]);
    await h.pool.query(`insert into transcript_chunks (id, project_id, index, offset_sec, text, segments) values ($1, $2, 0, 0, 'hi', '[]'::jsonb)`, [
      `tc-${randomUUID().slice(0, 8)}`,
      id,
    ]);
  };
  const count = async (table: "transcripts" | "transcript_chunks", id: string) =>
    (await h.pool.query(`select count(*)::int as n from ${table} where project_id = $1`, [id])).rows[0].n;

  it("stopping a working project ends its run as stopped: a newer version, in-flight clips failed, finished ones kept", async () => {
    const id = await h.makeProject(userId, "rendering");
    const done = await h.makeClip(id, 0, "done");
    const rendering = await h.makeClip(id, 1, "rendering");
    const before = await project(id);
    const r = await stopOwnedProject(h.svc, owner(), id);
    assert.equal(r.changed, true);
    const after = await project(id);
    assert.equal(after.status, "failed");
    assert.equal(after.failure_cause, "stopped");
    assert.equal(after.stage_seq, before.stage_seq + 1, "a stage job still running commits nothing");
    assert.equal((await clip(done)).status, "done");
    const c = await clip(rendering);
    assert.equal(c.status, "failed");
    assert.equal(c.failure_cause, "stopped");
    assert.equal(c.render_gen, 1, "a render still running discards its output");
    assert.equal((await lastPayload(id, "project.failed")).cancelled, true);
  });

  it("a stop sends no project.failed webhook: integrations hear about failures, not a person's Stop", async () => {
    const id = await h.makeProject(userId, "transcribing");
    await h.pool.query(
      `insert into webhook_endpoints (id, user_id, url, events, secret_sealed) values ($1, $2, 'https://example.test/hook', '{project.failed}', 'v1:x')`,
      [`we-${randomUUID().slice(0, 8)}`, userId],
    );
    await stopOwnedProject(h.svc, owner(), id);
    assert.equal(await h.eventCount(id, "project.failed"), 1, "the event feed still ends the run");
    const n = (await h.pool.query(`select count(*)::int as n from webhook_deliveries where project_id = $1`, [id])).rows[0].n;
    assert.equal(n, 0);
  });

  it("stopped work is not a failure: the account's failure counts leave it out", async () => {
    const id = await h.makeProject(userId, "transcribing");
    await stopOwnedProject(h.svc, owner(), id);
    const counts = await failedCounts(h.svc.database.db, userId);
    assert.ok(!counts.failedProjectIds.includes(id));
  });

  it("stopping a project that is not working changes nothing", async () => {
    const id = await h.makeProject(userId, "done");
    const before = await project(id);
    const r = await stopOwnedProject(h.svc, owner(), id);
    assert.equal(r.changed, false);
    const after = await project(id);
    assert.equal(after.status, "done");
    assert.equal(after.stage_seq, before.stage_seq);
    assert.equal(await h.eventCount(id, "project.failed"), 0);
  });

  it("re-run starts over from the source: transcript replaced, AI picks replaced, clips made by hand kept", async () => {
    const id = await h.makeProject(userId, "done");
    await withTranscript(id);
    const aiPick = await h.makeClip(id, 0, "done");
    const mine = await h.makeClip(id, 1, "done");
    await h.pool.query(`update clips set origin = 'manual' where id = $1`, [mine]);
    const before = await project(id);
    const r = await rerunProject(h.svc, owner(), id);
    assert.equal(r.stage, "ingest", "no stored source: the link brings it back");
    assert.equal(r.kept, 1);
    assert.equal(r.replaced, 1);
    const after = await project(id);
    assert.equal(after.status, "queued");
    assert.equal(after.run_reason, "rerun");
    assert.equal(after.run_seq, before.run_seq + 1);
    assert.equal(await count("transcripts", id), 0);
    assert.equal(await count("transcript_chunks", id), 0, "a chunk row would be reused whatever model wrote it");
    assert.ok((await clip(aiPick)).deleted_at, "the untouched AI pick is replaced (restorable)");
    assert.equal((await clip(mine)).deleted_at, null);
    assert.deepEqual(await queued(id), [QUEUES.ingest]);
    assert.equal(await h.eventCount(id, "project.failed"), 0, "nothing was working, so nothing was stopped");
  });

  it("re-running a working project stops it first, then starts a new run", async () => {
    const id = await h.makeProject(userId, "analyzing");
    await withTranscript(id);
    const r = await rerunProject(h.svc, owner(), id);
    assert.equal(r.stopped, true);
    assert.equal((await lastPayload(id, "project.failed")).cancelled, true);
    assert.equal((await lastPayload(id, "run.started")).reason, "rerun");
    assert.equal((await project(id)).status, "queued");
  });

  it("an upload whose file is gone cannot start over, and is left as it was", async () => {
    const id = await h.makeProject(userId, "done");
    await h.pool.query(`update projects set source_type = 'upload', source_url = null, source_meta = '{"uploadId":"gone"}'::jsonb where id = $1`, [id]);
    await withTranscript(id);
    await assert.rejects(rerunProject(h.svc, owner(), id), /no longer stored/);
    assert.equal(await count("transcripts", id), 1);
    assert.equal((await project(id)).status, "done");
  });
});
