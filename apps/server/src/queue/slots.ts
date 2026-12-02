/**
 * How many jobs of a stage this worker process takes at once (pg-boss `localConcurrency`).
 *
 * A job slot is not where the work is limited. Model calls wait on the provider gate (ai/gate.ts: a self-hosted server
 * gets a few calls in flight across every process, a cloud provider is unlimited), ffmpeg passes on CPU leases and
 * scratch on disk leases (resources.ts). What a slot still costs is the job's own memory in this process and its share
 * of the Postgres pool, so:
 *
 *   - a stage whose work waits on a model gets as many slots as the gate lets that model run (at least 2, so a job's
 *     own steps overlap another's model call): more jobs than model slots only spread one server's time thinner and
 *     finish every project later. A cloud model (no gate) gets the host's slots;
 *   - ingest (downloads, probes, encodes under CPU and disk leases) gets the host's slots;
 *   - the host's slots come from its memory (`STAGE_JOB_MEM_MB` per job, 2 to `MAX_HOST_STAGE_SLOTS`);
 *   - `STAGE_CONCURRENCY` pins every one of them.
 *
 * The model in use and its provider's limit can change while the process runs (an admin swaps a cloud model for a local
 * one), so the worker asks again every `SLOT_CHECK_MS` and re-registers a queue whose answer changed (queue/workers.ts).
 */
import { clamp } from "lodash-es";
import { providerOf } from "@reelsaw/shared";
import type { ModelIds } from "../ai/models.js";
import type { ProviderGate } from "../ai/gate.js";
import { QUEUES, type QueueName } from "./boss.js";

/** Which model a stage's jobs spend their time waiting on. */
export const STAGE_MODEL: Partial<Record<QueueName, "language" | "transcription">> = {
  [QUEUES.transcribe]: "transcription",
  [QUEUES.analyze]: "language",
  [QUEUES.refineEntities]: "language",
  [QUEUES.refineDisfluency]: "language",
  [QUEUES.prepare]: "language",
};

/** Memory one in-flight stage job may hold in this process (transcript, candidates, child processes' pipes). */
const STAGE_JOB_MEM_MB = 1024;
/** Ceiling on a stage's host slots, so the job slots of a big box stay within its Postgres pool. */
export const MAX_HOST_STAGE_SLOTS = 8;
/** Floor for every sized stage: one job's own steps overlap another's model call. */
export const MIN_STAGE_SLOTS = 2;
export const SLOT_CHECK_MS = 15_000;

/** Pure: the slots this host's memory allows one stage. */
export function hostStageSlots(memTotalMB: number): number {
  return clamp(Math.floor(memTotalMB / STAGE_JOB_MEM_MB), MIN_STAGE_SLOTS, MAX_HOST_STAGE_SLOTS);
}

type SlotReason = "pinned" | "host" | "model gate";

/**
 * Pure: a stage's job slots. `modelLimit` is the gate's limit for the model the stage uses (0 = unlimited, a cloud
 * provider), or null for a stage that waits on no model.
 */
export function stageSlots(p: { pinned: number | null; hostSlots: number; modelLimit: number | null }): { slots: number; reason: SlotReason } {
  if (p.pinned) return { slots: p.pinned, reason: "pinned" };
  if (p.modelLimit === null || p.modelLimit <= 0) return { slots: p.hostSlots, reason: "host" };
  return { slots: Math.max(MIN_STAGE_SLOTS, Math.min(p.modelLimit, p.hostSlots)), reason: "model gate" };
}

/** The model a stage uses now and its provider's gate limit, or null for a stage that uses none. */
export function stageModelLimit(queue: QueueName, models: ModelIds, gate: Pick<ProviderGate, "limitOf">): { model: string; limit: number } | null {
  const kind = STAGE_MODEL[queue];
  if (!kind) return null;
  const model = models[kind];
  return { model, limit: gate.limitOf(providerOf(model)) };
}
