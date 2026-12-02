import { test } from "node:test";
import assert from "node:assert/strict";
import { durationExpiryModel, expireInSecondsFor, MAX_JOB_EXPIRE_SECONDS, QUEUES, SELF_HOSTED_EXPIRY_FACTOR } from "../src/queue/boss.js";

test("long LLM stages get the queue default plus the media duration, up to 24 h", () => {
  assert.equal(expireInSecondsFor(QUEUES.analyze, 300), 2100);
  assert.equal(expireInSecondsFor(QUEUES.analyze, 3600), 5400);
  assert.equal(expireInSecondsFor(QUEUES.refineEntities, 5 * 3600), 1800 + 5 * 3600);
  assert.equal(expireInSecondsFor(QUEUES.analyze, 40 * 3600), MAX_JOB_EXPIRE_SECONDS);
});

test("a self-hosted language model gets four times the duration", () => {
  assert.equal(SELF_HOSTED_EXPIRY_FACTOR, 4);
  assert.equal(expireInSecondsFor(QUEUES.analyze, 3600, true), 1800 + 4 * 3600);
  assert.equal(expireInSecondsFor(QUEUES.analyze, 3397, true), 1800 + 4 * 3397);
  assert.equal(expireInSecondsFor(QUEUES.refineDisfluency, 5 * 3600, true), 1800 + 4 * 5 * 3600);
});

test("transcribe is sized from the duration on the transcription model", () => {
  assert.equal(durationExpiryModel(QUEUES.transcribe), "transcription");
  assert.equal(expireInSecondsFor(QUEUES.transcribe, 3600), 3 * 3600 + 3600);
  // a self-hosted whisper (gate limit 1): its own chunks at up to twice real time, plus another project's ahead of it
  assert.equal(expireInSecondsFor(QUEUES.transcribe, 3600, true), 3 * 3600 + 4 * 3600);
  assert.equal(expireInSecondsFor(QUEUES.transcribe, 6 * 3600, true), MAX_JOB_EXPIRE_SECONDS);
});

test("prepare keeps 15 min on a hosted model and waits out the project's analyze on a self-hosted one", () => {
  assert.equal(durationExpiryModel(QUEUES.prepare), "language");
  assert.equal(expireInSecondsFor(QUEUES.prepare, 3600), undefined);
  assert.equal(expireInSecondsFor(QUEUES.prepare, 3600, true), 900 + 4 * 3600);
  // even a short source outlasts two 600 s self-hosted calls queued behind analyze's
  assert.ok((expireInSecondsFor(QUEUES.prepare, 600, true) ?? 0) >= 900 + 2 * 600 + 600);
});

test("the backstop never passes 24 h, the most pg-boss and the disk leases allow", () => {
  assert.equal(MAX_JOB_EXPIRE_SECONDS, 24 * 3600);
  assert.equal(expireInSecondsFor(QUEUES.analyze, 10 * 24 * 3600, true), 24 * 3600);
});

test("other queues and unknown durations keep the queue default", () => {
  assert.equal(durationExpiryModel(QUEUES.render), undefined);
  assert.equal(durationExpiryModel(QUEUES.ingest), undefined);
  assert.equal(expireInSecondsFor(QUEUES.render, 7200), undefined);
  assert.equal(expireInSecondsFor(QUEUES.render, 7200, true), undefined);
  assert.equal(expireInSecondsFor(QUEUES.ingest, 7200, true), undefined);
  assert.equal(expireInSecondsFor(QUEUES.analyze, null), undefined);
  assert.equal(expireInSecondsFor(QUEUES.transcribe, 0, true), undefined);
});
