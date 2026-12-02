/**
 * The reconciler re-enqueues a stage that lost its job exactly once (pg-boss exclusive queue + singletonKey),
 * and leaves a project that already has a live job alone. Postgres only. Other projects in the database are
 * hidden from it by the harness queue, so a dev database with real work in it is safe.
 * node --import tsx --test test/reconcile-idempotent.test.ts
 */
import { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import { lifecycleHarness } from "./lifecycle-harness.js";
import { reconcile } from "../src/queue/reconcile.js";
import { QUEUES } from "../src/queue/boss.js";

const h = lifecycleHarness();
const notReady = await h.ready();

describe("reconcile", { skip: notReady ?? false }, () => {
  let userId: string;
  before(async () => {
    userId = await h.makeUser();
  });
  after(() => h.cleanup());

  it("an analyzing project with no live job gets exactly one job, however often the reconciler runs", async () => {
    const orphan = await h.makeProject(userId, "analyzing");
    assert.deepEqual(await h.jobsFor([orphan]), []);

    const first = await reconcile(h.svc);
    assert.equal(first.requeued, 1);
    const second = await reconcile(h.svc);
    assert.equal(second.requeued, 0, "the second pass sees the live job");

    const jobs = await h.jobsFor([orphan]);
    assert.equal(jobs.length, 1);
    assert.equal(jobs[0]!.name, QUEUES.analyze);
  });

  it("two reconcilers racing still leave one job (singletonKey dedupes)", async () => {
    const orphan = await h.makeProject(userId, "transcribing");
    await Promise.all([reconcile(h.svc), reconcile(h.svc)]);
    const jobs = await h.jobsFor([orphan]);
    assert.equal(jobs.length, 1);
    assert.equal(jobs[0]!.name, QUEUES.transcribe);
  });

  it("does not enqueue for a project that already has an active job", async () => {
    const busy = await h.makeProject(userId, "analyzing");
    await h.svc.queue.enqueue(QUEUES.analyze, { projectId: busy });
    await h.pool.query(`update pgboss.job set state = 'active', started_on = now() where singleton_key = $1`, [busy]);

    const r = await reconcile(h.svc);
    assert.equal(r.requeued, 0);
    const jobs = await h.jobsFor([busy]);
    assert.deepEqual(
      jobs.map((j) => j.state),
      ["active"],
    );
  });

  it("a rendering project re-queues a clip without a render job once, at the clip's current generation", async () => {
    const projectId = await h.makeProject(userId, "rendering");
    const clipId = await h.makeClip(projectId, 0, "pending");
    await h.pool.query(`update clips set render_gen = 4 where id = $1`, [clipId]);

    assert.equal((await reconcile(h.svc)).requeued, 1);
    assert.equal((await reconcile(h.svc)).requeued, 0);
    const jobs = await h.pool.query(`select data from pgboss.job where singleton_key = $1`, [clipId]);
    assert.equal(jobs.rowCount, 1);
    assert.equal(jobs.rows[0].data.gen, 4);
    assert.equal(
      (await h.pool.query(`select render_gen from clips where id = $1`, [clipId])).rows[0].render_gen,
      4,
      "reconciling does not bump the generation",
    );
  });

  it("projects that are done, failed or only scheduled are left alone", async () => {
    const ids = [await h.makeProject(userId, "done"), await h.makeProject(userId, "failed")];
    assert.equal((await reconcile(h.svc)).requeued, 0);
    assert.deepEqual(await h.jobsFor(ids), []);
  });

  it("pages through the active projects: an orphan on every page is re-queued", async () => {
    const ids = [await h.makeProject(userId, "analyzing"), await h.makeProject(userId, "transcribing"), await h.makeProject(userId, "ingesting")];
    // pages of one: every other active project in the database is a page of its own (and looks busy to the harness)
    assert.equal((await reconcile(h.svc, { batchSize: 1 })).requeued, 3);
    assert.deepEqual((await h.jobsFor(ids)).map((j) => j.name).sort(), [QUEUES.analyze, QUEUES.ingest, QUEUES.transcribe].sort());
  });

  it("a rendering project whose clips are all terminal is finalized; one with an open clip is not", async () => {
    const finished = await h.makeProject(userId, "rendering");
    await h.makeClip(finished, 0, "done", { outputKey: "clips/x.mp4" });
    await h.makeClip(finished, 1, "failed");
    const open = await h.makeProject(userId, "rendering");
    await h.makeClip(open, 0, "done", { outputKey: "clips/y.mp4" });
    const pending = await h.makeClip(open, 1, "pending");

    assert.equal((await reconcile(h.svc)).requeued, 1, "the open clip's render is re-queued");
    const status = async (id: string) => (await h.pool.query(`select status from projects where id = $1`, [id])).rows[0].status;
    assert.equal(await status(finished), "done");
    assert.equal(await h.eventCount(finished, "project.done"), 1);
    assert.equal(await status(open), "rendering");
    assert.deepEqual(
      (await h.jobsFor([pending])).map((j) => j.name),
      [QUEUES.render],
    );
  });

  it("a refining project re-queues only the steps that lost their job, and moves on once every step is finished", async () => {
    const transcript = (projectId: string, refine: object) =>
      h.pool.query(`insert into transcripts (project_id, language, text, words, segments, refine) values ($1, 'en', 'x', '[]', '[]', $2)`, [
        projectId,
        JSON.stringify(refine),
      ]);
    const stuck = await h.makeProject(userId, "refining");
    await transcript(stuck, { entities: "done", disfluency: "running", scenes: "queued" });
    await h.svc.queue.enqueue(QUEUES.refineDisfluency, { projectId: stuck });
    const finished = await h.makeProject(userId, "refining");
    await transcript(finished, { entities: "done", disfluency: "failed", scenes: "done" });

    assert.equal((await reconcile(h.svc)).requeued, 1);
    assert.deepEqual((await h.jobsFor([stuck])).map((j) => j.name).sort(), [QUEUES.refineDisfluency, QUEUES.refineScenes].sort());
    assert.equal((await h.pool.query(`select status from projects where id = $1`, [finished])).rows[0].status, "analyzing");
    assert.deepEqual(
      (await h.jobsFor([finished])).map((j) => j.name),
      [QUEUES.analyze],
    );
  });
});
