/** Where a retry resumes. Run: node --import tsx --test test/retry-queue.test.ts (no stack needed) */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { retryQueueFor } from "../src/projects/service.js";
import { QUEUE_STAGE, QUEUES } from "../src/queue/boss.js";
import { projectEventSchemas } from "@reelsaw/shared";

const base = { clips: [], transcript: true, refineDone: true, stage: null, sourceKey: "k" };

describe("retryQueueFor", () => {
  it("renders when live clips exist", () => {
    assert.equal(retryQueueFor({ ...base, clips: [{ origin: "ai" }], stage: "render" }), QUEUES.render);
  });
  it("picks again when analyze failed and only clips the user kept survived", () => {
    assert.equal(retryQueueFor({ ...base, clips: [{ origin: "manual" }], stage: "analyze" }), QUEUES.analyze);
  });
  it("renders when analyze failed but AI picks are there", () => {
    assert.equal(retryQueueFor({ ...base, clips: [{ origin: "ai" }], stage: "analyze" }), QUEUES.render);
  });
  it("fetches the source again first when retention removed it", () => {
    assert.equal(retryQueueFor({ ...base, clips: [{ origin: "ai" }], stage: "render", sourceExpired: true }), QUEUES.ingest);
  });
  it("falls back to the furthest finished stage without clips", () => {
    assert.equal(retryQueueFor(base), QUEUES.analyze);
    assert.equal(retryQueueFor({ ...base, refineDone: false }), QUEUES.refineEntities);
    assert.equal(retryQueueFor({ ...base, transcript: false }), QUEUES.transcribe);
    assert.equal(retryQueueFor({ ...base, transcript: false, sourceKey: null }), QUEUES.ingest);
  });
  it("transcribes the rest when an extension stopped before its words were in, clips or not", () => {
    assert.equal(retryQueueFor({ ...base, clips: [{ origin: "ai" }], stage: "transcribe", transcriptCovers: false }), QUEUES.transcribe);
  });
  it("finishes an extension's refine and picks, not just the old part's renders", () => {
    const extending = { ...base, clips: [{ origin: "ai" }], stage: "analyze", extending: true };
    assert.equal(retryQueueFor(extending), QUEUES.analyze);
    assert.equal(retryQueueFor({ ...extending, refineDone: false }), QUEUES.refineEntities);
  });
  it("still fetches an expired source first during an extension", () => {
    assert.equal(retryQueueFor({ ...base, clips: [{ origin: "ai" }], extending: true, transcriptCovers: false, sourceExpired: true }), QUEUES.ingest);
  });
});

describe("QUEUE_STAGE", () => {
  it("names a stage the stage.started event accepts for every queue a retry can resume on", () => {
    for (const queue of Object.values(QUEUES)) {
      const stage = QUEUE_STAGE[queue];
      assert.ok(projectEventSchemas["stage.started"].safeParse({ projectId: "p", stage }).success, `${queue} → ${stage}`);
      assert.ok(!stage.includes("."), `${queue} maps to a queue name`);
    }
  });
});
