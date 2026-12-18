import type { Services } from "../services.js";
import { QUEUES, type ProjectJob, type RenderJob, type PrepareJob, type QueueName } from "./boss.js";
import { eventHandlerQueues, parseEventHandlerJob } from "../event-handlers.js";
import { prepareClip } from "../pipeline/manual.js";
import { withLlmContext } from "../ai/trace.js";
import { ingest } from "../pipeline/ingest.js";
import { transcribe } from "../pipeline/transcribe.js";
import { analyze } from "../pipeline/analyze.js";
import { refineEntities, refineDisfluency, refineScenes, refineStepFailed } from "../pipeline/refine.js";
import { renderClip, markClipFailed } from "../pipeline/render.js";
import { StageContext, failProject, stageFailedAttempt, ProjectGoneError, StaleJobError, NonRetryableError } from "../pipeline/common.js";
import { attemptOutcome } from "../pipeline/steps.js";
import { AccountCeilingError, ResourceExhaustedError } from "../resources.js";
import { withSpan } from "../otel.js";
import type { PipelineStage, RefineStep } from "@reelsaw/shared";
import { inflightJobs, setListeningQueues, trackJob } from "./inflight.js";
import { gauge, histogram, realtimeFactor, type MetricAttributes } from "../metrics.js";
import { createDiskGate, type DiskGate } from "./disk-gate.js";
import { SLOT_CHECK_MS, hostStageSlots, stageModelLimit, stageSlots } from "./slots.js";
import type { Logger } from "../log.js";
import { eq } from "drizzle-orm";
import { schema } from "../db/index.js";
import { checkout } from "../db/clients.js";
import { inLocaleOf } from "../i18n.js";

/**
 * A project's job renders its sentences (refusals, notices, failure text a person reads) in the owner's language and
 * time zone, not the worker process's (docs/I18N.md).
 */
async function inOwnerLocale<T>(svc: Services, projectId: string | undefined, fn: () => Promise<T>): Promise<T> {
  if (!projectId) return fn();
  const [owner] = await svc.database.db
    .select({ locale: schema.user.locale, timeZone: schema.user.timeZone })
    .from(schema.projects)
    .innerJoin(schema.user, eq(schema.user.id, schema.projects.userId))
    .where(eq(schema.projects.id, projectId));
  return owner ? inLocaleOf(owner, fn) : fn();
}

type Job<T> = { id: string; data: T; retryCount: number; signal: AbortSignal };

/**
 * Why did the previous attempt of this job end? pg-boss keeps it in `output`: our thrown error, or
 * "job heartbeat timeout" when the worker died (crash, deploy, OOM). Logged on every retry so a
 * retried job explains itself.
 */
async function previousAttempt(svc: Services, jobId: string): Promise<string | undefined> {
  try {
    const r = await svc.database.pool.query<{ output: { message?: string; value?: { message?: string } } | null }>(
      "select output from pgboss.job where id = $1",
      [jobId],
    );
    const o = r.rows[0]?.output;
    const msg = o?.message ?? o?.value?.message;
    return msg ? String(msg).slice(0, 500) : undefined;
  } catch {
    return undefined;
  }
}
/** The previous attempt's stored output string only (the current error is classified by type: StageTimeoutError, NonRetryableError). */
const interrupted = (reason?: string) => !!reason && /heartbeat|expired|abort|timed out/i.test(reason);

/**
 * The retries this job may still use: the queue's limit plus one for every attempt that made progress (below).
 * Read from the job row, which is where pg-boss decides between retrying and failing it.
 */
async function jobRetryLimit(svc: Pick<Services, "database">, jobId: string, fallback: number): Promise<number> {
  try {
    const r = await svc.database.pool.query<{ retry_limit: number }>("select retry_limit from pgboss.job where id = $1", [jobId]);
    return r.rows[0]?.retry_limit ?? fallback;
  } catch {
    return fallback;
  }
}

/**
 * Whether this failed attempt is the job's last, judged by the job's own row and not the queue's limit: a render put back
 * for capacity (`deferForCapacity`) returns with only the attempts it had left and its count back at 0, and an attempt
 * that made progress gets one more (`grantRetry`). Against the queue's limit, a deferred render's real last attempt looked
 * like a retry still to come: pg-boss failed the job, the clip was never marked failed, and the reconciler queued it
 * again with a full budget.
 */
export async function isLastAttempt(svc: Pick<Services, "database">, job: { id: string; retryCount: number }, queueLimit: number): Promise<boolean> {
  return job.retryCount >= (await jobRetryLimit(svc, job.id, queueLimit));
}

/**
 * An attempt that finished steps does not use up a retry: the job gets one more. pg-boss will not take a second job
 * for the same project and queue while this one is still active (exclusive policy), and settles an attempt against its
 * retry_count, so the budget is raised on the running row and the attempt then fails as usual and comes back.
 */
async function grantRetry(svc: Services, jobId: string): Promise<void> {
  await svc.database.pool.query("update pgboss.job set retry_limit = retry_limit + 1 where id = $1 and state = 'active'", [jobId]);
}

/**
 * Most points a render gains in its queue from going back for capacity: one per deferral, up to this. Below the lowest
 * paid plan's queue priority (Starter +2), so aging orders Free work among itself (the longest waiting first) and never
 * lifts it past a paying account's job (Slurm's capped age factor; docs/specs/resource-leases.md).
 */
export const DEFERRAL_AGING_MAX = 1;

/** Seconds before a deferred render is tried again: 15, 30, then 60 with ±20% jitter, so deferred renders do not return in step. */
export function deferralDelaySeconds(deferrals: number, random = Math.random): number {
  const base = Math.min(60, 15 * 2 ** Math.max(0, deferrals - 1));
  return Math.round(base * (0.8 + 0.4 * random()));
}

/**
 * A render refused by its account's ceiling or the paid reserve (resources.ts `AccountCeilingError`) goes back to the
 * queue through pg-boss's own API, as one transaction: the running attempt is deleted (fenced to this attempt, so a
 * worker that lost its claim changes nothing) and the job is sent again under the same id and singleton key, with one
 * more deferral in its data (past RESERVE_BYPASS_DEFERRALS the reserve lets it through), up to DEFERRAL_AGING_MAX
 * points of priority, `startAfter` the backoff, and the attempts it has left (a wait spends none). pg-boss's own
 * completion of the handler then finds no active row and leaves it. Its slot takes the next job in fair-share order.
 * False when the attempt was no longer this worker's to put back.
 */
export async function deferForCapacity(
  svc: Pick<Services, "database" | "queue">,
  queue: string,
  job: { id: string; retryCount: number },
  deferrals: number,
): Promise<boolean> {
  const { boss } = svc.queue;
  const lease = await checkout(svc.database.pool);
  const { client } = lease;
  const db = { executeSql: (text: string, values?: unknown[]) => client.query(text, values) };
  try {
    await client.query("begin");
    const row = await boss.getJobById<Record<string, unknown>>(queue, job.id, { db });
    const gone = row?.state === "active" ? await boss.deleteJob(queue, { id: job.id, retryCount: job.retryCount }, { db }) : null;
    if (!row || !(gone as { affected?: number } | null)?.affected) {
      await client.query("rollback");
      return false;
    }
    // null: another job for this clip was queued meanwhile (a re-render); it renders the clip instead
    await boss.send(
      queue,
      { ...row.data, deferrals },
      {
        id: job.id,
        ...(row.singletonKey ? { singletonKey: row.singletonKey } : {}),
        priority: row.priority + (deferrals <= DEFERRAL_AGING_MAX ? 1 : 0),
        startAfter: deferralDelaySeconds(deferrals),
        expireInSeconds: row.expireInSeconds,
        retryLimit: Math.max(0, row.retryLimit - row.retryCount),
        db,
      },
    );
    await client.query("commit");
    return true;
  } catch (err) {
    await client.query("rollback").catch(() => {});
    throw err;
  } finally {
    lease.release();
  }
}

/** Seconds of media a job worked on: the source's length, or the clip's for prepare and render. Null before ingest knows it. */
async function mediaSeconds(svc: Services, projectId: string, clipId?: string): Promise<number | null> {
  try {
    const r = await svc.database.pool.query<{ project: number | null; clip: number | null }>(
      "select p.duration_sec as project, c.end_sec - c.start_sec as clip from projects p left join clips c on c.id = $2 and c.project_id = p.id where p.id = $1",
      [projectId, clipId ?? null],
    );
    const row = r.rows[0];
    const sec = clipId ? row?.clip : row?.project;
    return sec != null && Number.isFinite(Number(sec)) ? Number(sec) : null;
  } catch {
    return null;
  }
}

/**
 * Wall time of one stage job, by outcome; for a job that finished, also the media it covered and the
 * seconds of work per second of media, so a long video and a short one compare. Render waits for a
 * slot outside this, so its numbers are encode time. Ids stay off the attributes (metrics.ts).
 */
async function measured<T>(svc: Services, stage: string, scope: { projectId: string; clipId?: string }, fn: () => Promise<T>): Promise<T> {
  const t0 = performance.now();
  let outcome = "ok";
  try {
    return await fn();
  } catch (err) {
    outcome = err instanceof StaleJobError ? "superseded" : err instanceof ProjectGoneError ? "gone" : "error";
    throw err;
  } finally {
    const sec = (performance.now() - t0) / 1000;
    const attrs: MetricAttributes = stage === "render" ? { stage, encoder: svc.media.encoder().name } : { stage };
    histogram("reelsaw.pipeline.stage.duration", sec, "s", { ...attrs, outcome }, "Wall time of one pipeline stage job, by outcome");
    if (outcome === "ok") {
      void mediaSeconds(svc, scope.projectId, scope.clipId).then((media) => {
        if (media === null) return;
        histogram(
          "reelsaw.pipeline.media.duration",
          media,
          "s",
          attrs,
          "Seconds of media a finished stage job covered (source length; clip length for prepare and render)",
        );
        const rtf = realtimeFactor(sec, media);
        if (rtf !== null) histogram("reelsaw.pipeline.realtime_factor", rtf, "1", attrs, "Stage wall seconds per second of media; 1 = as long as the video");
      });
    }
  }
}

function runTracked<T>(job: Job<ProjectJob>, queue: QueueName, extra: { clipId?: string }, fn: () => Promise<T>): Promise<T> {
  return trackJob(
    { jobId: job.id, queue, projectId: job.data.projectId, ...(extra.clipId ? { clipId: extra.clipId } : {}), startedAt: new Date().toISOString() },
    fn,
  );
}

/**
 * A job that could not get its disk on this worker, even after eviction. With another live worker
 * that has the room it goes back to the queue (this worker pauses its disk queues first, so the
 * retry lands there); the project sees a plain-language attempt. Null: nobody has the room, and the
 * caller fails the run with the reason, as a single box always did.
 */
async function diskHandOff(gate: DiskGate, queue: QueueName, err: ResourceExhaustedError, log: Logger): Promise<Error | null> {
  const other = await gate.handOff(queue, err.requiredMB);
  if (!other) return null;
  log.warn({ requiredMB: err.requiredMB, freeMB: err.freeMB, workerId: other.workerId }, "handing the job to a worker with disk");
  return new Error(`Not enough disk on this worker (${err.freeMB} MB free, needs ${err.requiredMB}); another worker will pick it up.`);
}

function projectStage(svc: Services, gate: DiskGate, queue: QueueName, stage: PipelineStage, fn: (ctx: StageContext) => Promise<void>) {
  return async (jobs: Job<ProjectJob>[]) => {
    const job = jobs[0]!;
    const { projectId } = job.data;
    const max = svc.queue.retryLimitOf(queue);
    const attempt = job.retryCount + 1;
    const log = svc.log.child({ module: "worker", queue, jobId: job.id, projectId });
    let seq = job.data.seq; // the version this job belongs to; StageContext.open resolves a missing one to the current
    let current: StageContext | undefined; // this attempt's context: its idle timeout and finished steps decide what a failure means
    return runTracked(job, queue, {}, async () => {
      try {
        const prev = job.retryCount ? await previousAttempt(svc, job.id) : undefined;
        log.info(
          { attempt, maxAttempts: max + 1, seq, ...(prev ? { previousAttempt: prev, interrupted: interrupted(prev) } : {}) },
          job.retryCount ? "job retry" : "job start",
        );
        const t0 = Date.now();
        await measured(svc, stage, { projectId }, () =>
          withSpan(`pipeline.${stage}`, { "reelsaw.project_id": projectId, "reelsaw.attempt": attempt }, () =>
            withLlmContext({ projectId, stage, jobId: job.id }, async () => {
              const ctx = await StageContext.open(svc, projectId, stage, job.signal, { jobId: job.id, queue }, seq);
              current = ctx;
              seq = ctx.seq;
              try {
                return await fn(ctx);
              } finally {
                await ctx.close(); // the disk it leased and the idle timer, however the stage ended
              }
            }),
          ),
        );
        log.info({ ms: Date.now() - t0 }, "job done");
      } catch (thrown) {
        // the stage idled out: that, not whatever the abort surfaced as inside a model call, is why it ended (unless the
        // handler itself saw the project deleted or the job superseded: that is not a failure)
        const err = thrown instanceof ProjectGoneError || thrown instanceof StaleJobError ? thrown : (current?.timedOut ?? thrown);
        if (err instanceof ProjectGoneError) return log.warn({ reason: err.message }, "job skipped");
        // cancelling a pg-boss job does not stop a running handler: the superseded one ends here, writing nothing
        if (err instanceof StaleJobError) return log.info({ reason: err.message, seq }, "job skipped: superseded");
        // disk will not free itself on the next attempt here: fail the run, unless another worker has the room
        const handOff = err instanceof ResourceExhaustedError && job.retryCount < max ? await diskHandOff(gate, queue, err, log) : null;
        const noDisk = err instanceof ResourceExhaustedError && !handOff;
        // a video refused for its length, a source that is gone: trying again changes nothing, so the run fails now
        const permanent = err instanceof NonRetryableError;
        const progressed = (current?.stepsCompleted ?? 0) > 0;
        const outcome = attemptOutcome({ progressed, retryable: !permanent && !noDisk, nonRetryable: permanent });
        const limit = permanent || noDisk ? max : await jobRetryLimit(svc, job.id, max);
        const last = permanent || noDisk || (outcome !== "requeue" && job.retryCount >= limit);
        // a fault on its last attempt is an error (log.ts reports it); a retry still to come, or a refusal, is not
        log[last && !permanent ? "error" : "warn"]({ err, attempt, maxAttempts: max + 1 }, "job failed");
        if (last) {
          await failProject(svc, projectId, stage, err, seq);
        } else {
          if (outcome === "requeue") {
            log.warn({ attempt, seq, steps: current?.stepsCompleted }, "attempt made progress; re-queueing with a fresh budget");
            await grantRetry(svc, job.id);
          }
          await stageFailedAttempt(svc, projectId, stage, handOff ?? err, attempt, limit + 1 + (outcome === "requeue" ? 1 : 0), seq);
        }
        // returning marks the job done so a shortfall does not loop on this worker
        if (permanent || noDisk) return;
        throw handOff ?? err; // let pg-boss apply the retry policy
      }
    });
  };
}

/** The pool a worker with `slots` job slots needs: half of them at once, plus pg-boss fetching and heartbeats. */
export function poolForJobSlots(slots: number): number {
  return Math.ceil(slots / 2) + 4;
}

/** One queue's worker on this process: its size now, and how to register it (again) at the size in force. */
interface Registration {
  register: () => Promise<void>;
  /** the slots the queue should have now */
  slots: () => number;
  /** the slots it was registered with */
  size: number;
  /** pg-boss's id for the registration, so a resize stops exactly that one */
  workId: string | null;
}

export async function startWorkers(svc: Services): Promise<{ diskGate: DiskGate; stopSlots: () => void }> {
  const { boss } = svc.queue;
  const common = { pollingIntervalSeconds: 2 };
  // every queue's registration, so the disk gate can take a queue off this process and put it back, and the slot check
  // can register it again with a new size
  const registrations = new Map<QueueName, Registration>();
  const work = async <T extends ProjectJob>(queue: QueueName, slots: () => number, handler: (jobs: Job<T>[]) => Promise<void>) => {
    const inLocale = (jobs: Job<T>[]) => inOwnerLocale(svc, jobs[0]?.data.projectId, () => handler(jobs));
    const reg: Registration = {
      slots,
      size: slots(),
      workId: null,
      // registering always takes the size in force now: the disk gate's resume picks up a change made while it was paused
      register: async () => {
        reg.size = slots();
        reg.workId = await boss.work<T>(queue, { ...common, localConcurrency: reg.size }, inLocale);
      },
    };
    registrations.set(queue, reg);
    await reg.register();
  };
  // pipeline stages: sized from the model they wait on and the host (queue/slots.ts), asked again while running
  const pinned = svc.config.STAGE_CONCURRENCY === "auto" ? null : svc.config.STAGE_CONCURRENCY;
  const hostSlots = hostStageSlots((await svc.resources.snapshot()).memTotalMB);
  const stageSizing = (queue: QueueName) => {
    const model = stageModelLimit(queue, svc.models.get(), svc.gate);
    return { ...stageSlots({ pinned, hostSlots, modelLimit: model?.limit ?? null }), model: model?.model ?? null, limit: model?.limit ?? null };
  };
  const stage = (queue: QueueName) => () => stageSizing(queue).slots;
  const diskGate = createDiskGate(svc, async (queue) => {
    await registrations.get(queue)?.register();
  });
  setListeningQueues(() => diskGate.listening());

  await work<ProjectJob>(QUEUES.ingest, stage(QUEUES.ingest), projectStage(svc, diskGate, QUEUES.ingest, "ingest", ingest));
  await work<ProjectJob>(QUEUES.transcribe, stage(QUEUES.transcribe), projectStage(svc, diskGate, QUEUES.transcribe, "transcribe", transcribe));
  await work<ProjectJob>(QUEUES.analyze, stage(QUEUES.analyze), projectStage(svc, diskGate, QUEUES.analyze, "analyze", analyze));

  // refine steps: independent, each marks itself failed (never the project) after its last retry
  const refineStage = (queue: QueueName, step: RefineStep, fn: (ctx: StageContext) => Promise<void>) => async (jobs: Job<ProjectJob>[]) => {
    const job = jobs[0]!;
    const { projectId } = job.data;
    const max = svc.queue.retryLimitOf(queue);
    const log = svc.log.child({ module: "worker", queue, jobId: job.id, projectId });
    let seq = job.data.seq;
    return runTracked(job, queue, {}, async () => {
      try {
        log.info({ attempt: job.retryCount + 1, maxAttempts: max + 1, seq }, "job start");
        await measured(svc, `refine.${step}`, { projectId }, () =>
          withSpan(`pipeline.refine.${step}`, { "reelsaw.project_id": projectId, "reelsaw.attempt": job.retryCount + 1 }, () =>
            withLlmContext({ projectId, stage: `refine.${step}`, jobId: job.id }, async () => {
              const ctx = await StageContext.open(svc, projectId, "refine", job.signal, { jobId: job.id, queue, step }, seq);
              seq = ctx.seq;
              try {
                return await fn(ctx);
              } finally {
                await ctx.release();
              }
            }),
          ),
        );
      } catch (err) {
        if (err instanceof ProjectGoneError) return;
        if (err instanceof StaleJobError) return log.info({ reason: err.message, seq }, "job skipped: superseded");
        if (err instanceof NonRetryableError) {
          // retrying cannot bring the source back: fail the step now (the project's Retry fetches it again)
          log.warn({ step, reason: err.message }, "refine step failed without retry");
          await refineStepFailed(svc, projectId, step, err, seq);
          return;
        }
        const last = await isLastAttempt(svc, job, max);
        log[last ? "error" : "warn"]({ err, step, attempt: job.retryCount + 1 }, "job failed");
        if (last) {
          await refineStepFailed(svc, projectId, step, err, seq);
          return; // handled: don't make pg-boss retry further
        }
        await stageFailedAttempt(svc, projectId, "refine", err, job.retryCount + 1, max + 1, seq);
        throw err;
      }
    });
  };
  await work<ProjectJob>(QUEUES.refineEntities, stage(QUEUES.refineEntities), refineStage(QUEUES.refineEntities, "entities", refineEntities));
  await work<ProjectJob>(QUEUES.refineDisfluency, stage(QUEUES.refineDisfluency), refineStage(QUEUES.refineDisfluency, "disfluency", refineDisfluency));
  // a full decode of the source plus OCR: one at a time per process, whatever the models
  await work<ProjectJob>(QUEUES.refineScenes, () => 1, refineStage(QUEUES.refineScenes, "scenes", refineScenes));

  // clips carved out of the transcript by the user: AI packaging (and bounds for "ai" mode), then render
  await work<PrepareJob>(QUEUES.prepare, stage(QUEUES.prepare), async (jobs: Job<PrepareJob>[]) => {
    const job = jobs[0]!;
    const { projectId, clipId, mode } = job.data;
    const max = svc.queue.retryLimitOf(QUEUES.prepare);
    const log = svc.log.child({ module: "worker", queue: QUEUES.prepare, jobId: job.id, projectId, clipId, mode });
    return runTracked(job, QUEUES.prepare, { clipId }, async () => {
      try {
        const prev = job.retryCount ? await previousAttempt(svc, job.id) : undefined;
        log.info(
          { attempt: job.retryCount + 1, maxAttempts: max + 1, ...(prev ? { previousAttempt: prev, interrupted: interrupted(prev) } : {}) },
          job.retryCount ? "job retry" : "job start",
        );
        if (prev)
          await svc.events
            .emit("clip.retrying", {
              projectId: projectId,
              clipId,
              step: "prepare",
              attempt: job.retryCount + 1,
              max: max + 1,
              reason: interrupted(prev) ? "interrupted (worker restarted or crashed)" : prev.slice(0, 300),
            })
            .catch(() => {});
        await measured(svc, "prepare", { projectId, clipId }, () =>
          withSpan("pipeline.prepare", { "reelsaw.project_id": projectId, "reelsaw.clip_id": clipId }, () =>
            withLlmContext({ projectId, clipId, stage: "prepare", jobId: job.id }, async () => {
              const ctx = await StageContext.open(svc, projectId, "render", job.signal, { jobId: job.id, clipId, queue: QUEUES.prepare });
              try {
                await prepareClip(ctx, clipId, mode);
              } finally {
                await ctx.close(); // the disk it leased and the idle timer
              }
            }),
          ),
        );
      } catch (err) {
        if (err instanceof ProjectGoneError) return;
        if (err instanceof NonRetryableError) {
          log.warn({ reason: err.message }, "prepare failed without retry");
          await markClipFailed(svc, projectId, clipId, err);
          return; // handled: retrying cannot bring the source back
        }
        const last = await isLastAttempt(svc, job, max);
        log[last ? "error" : "warn"]({ err, attempt: job.retryCount + 1 }, "job failed");
        // short of disk even after eviction: with another worker that has room, pause this one so the retry lands there
        if (err instanceof ResourceExhaustedError) await diskGate.handOff(QUEUES.prepare, err.requiredMB);
        if (last) {
          await markClipFailed(svc, projectId, clipId, err, undefined, { ifStatus: "preparing" });
        }
        throw err;
      }
    });
  });

  // slots up to the machine's ceiling; renderSlot() decides how many actually run (CPU and memory now)
  await work<RenderJob>(
    QUEUES.render,
    () => svc.resources.maxRenders(),
    async (jobs: Job<RenderJob>[]) => {
      const job = jobs[0]!;
      const { projectId, clipId, gen } = job.data;
      const max = svc.queue.retryLimitOf(QUEUES.render);
      const log = svc.log.child({ module: "worker", queue: QUEUES.render, jobId: job.id, projectId, clipId });
      return runTracked(job, QUEUES.render, { clipId }, async () => {
        try {
          const prev = job.retryCount ? await previousAttempt(svc, job.id) : undefined;
          log.info(
            { attempt: job.retryCount + 1, maxAttempts: max + 1, ...(prev ? { previousAttempt: prev, interrupted: interrupted(prev) } : {}) },
            job.retryCount ? "job retry" : "job start",
          );
          if (prev)
            await svc.events
              .emit("clip.retrying", {
                projectId: projectId,
                clipId,
                step: "render",
                attempt: job.retryCount + 1,
                max: max + 1,
                reason: interrupted(prev) ? "interrupted (worker restarted or crashed)" : prev.slice(0, 300),
              })
              .catch(() => {});
          const release = await svc.resources.renderSlot({
            signal: job.signal,
            onWait: (reason) => log.info({ reason }, "waiting for a render slot"),
            ids: { jobId: job.id, projectId },
            deferrals: job.data.deferrals ?? 0,
          });
          try {
            await measured(svc, "render", { projectId, clipId }, () =>
              withSpan("pipeline.render", { "reelsaw.project_id": projectId, "reelsaw.clip_id": clipId, "reelsaw.attempt": job.retryCount + 1 }, async () => {
                const ctx = await StageContext.open(svc, projectId, "render", job.signal, { jobId: job.id, clipId, queue: QUEUES.render });
                try {
                  await renderClip(ctx, clipId, gen);
                } finally {
                  await ctx.release();
                }
              }),
            );
          } finally {
            release();
          }
        } catch (err) {
          if (err instanceof ProjectGoneError) return;
          if (err instanceof AccountCeilingError) {
            // never wait in this slot for the account's own work to end: back to the queue, the slot takes the next job
            const deferrals = (job.data.deferrals ?? 0) + 1;
            log.info({ reason: err.message, bound: err.bound, deferrals }, "render back to the queue until the account has capacity");
            await deferForCapacity(svc, QUEUES.render, job, deferrals);
            // once per job: the owner sees why the clip waits (and, on a plan with a next one, the upgrade offer)
            if (deferrals === 1) await svc.events.emit("clip.capacity_wait", { projectId, clipId, bound: err.bound }).catch(() => {});
            return;
          }
          if (err instanceof NonRetryableError) {
            log.warn({ reason: err.message }, "render failed without retry");
            await markClipFailed(svc, projectId, clipId, err, gen);
            return; // handled: retrying cannot bring the source back
          }
          // a render that waited for capacity came back with fewer attempts than the queue's limit: ask its row
          const last = await isLastAttempt(svc, job, max);
          log[last ? "error" : "warn"]({ err, attempt: job.retryCount + 1 }, "job failed");
          if (err instanceof ResourceExhaustedError) await diskGate.handOff(QUEUES.render, err.requiredMB);
          if (last) {
            await markClipFailed(svc, projectId, clipId, err, gen);
          }
          throw err;
        }
      });
    },
  );

  // event handlers (event-handlers.ts): one queue each; the queue's policy is the concurrency it opted into
  const handlerQueues = eventHandlerQueues(...svc.eventHandlers);
  for (const q of handlerQueues) {
    await boss.work(q.name, { pollingIntervalSeconds: q.options.pollingIntervalSeconds, localConcurrency: q.options.localConcurrency }, async (jobs) => {
      const job = jobs[0]!;
      const log = svc.log.child({ module: "events", handler: q.handler, event: q.type, jobId: job.id });
      let parsed: ReturnType<typeof parseEventHandlerJob>;
      try {
        parsed = parseEventHandlerJob(q.type, job.data);
      } catch (err) {
        // a job that does not match its event's schema (written before a deploy changed it) can never succeed: drop it, don't retry it
        log.error({ err }, "event handler job malformed; dropped");
        return;
      }
      const { event, key } = parsed;
      try {
        await q.def.handle({
          event,
          key,
          svc,
          signal: job.signal,
        });
      } catch (err) {
        log.error({ err, key, attempt: job.retryCount + 1 }, "event handler failed");
        throw err;
      }
    });
  }

  // this process only; pg-boss reports the cluster-wide backlog as pgboss.queue.jobs (OTLP)
  gauge(
    "reelsaw.render.slots",
    "{render}",
    () => {
      const r = svc.resources.renders();
      return [
        [r.running, { state: "running" }],
        [r.limit, { state: "limit" }],
      ];
    },
    "Renders running in this worker and the limit CPU and memory allow right now",
  );
  gauge(
    "reelsaw.worker.jobs.active",
    "{job}",
    () => {
      const by = new Map<string, number>(Object.values(QUEUES).map((q) => [q, 0]));
      for (const j of inflightJobs()) by.set(j.queue, (by.get(j.queue) ?? 0) + 1);
      return [...by].map(([queue, n]) => [n, { queue }]);
    },
    "Jobs this worker process is running, by queue",
  );

  svc.log.info(
    {
      module: "worker",
      queues: [...Object.values(QUEUES), ...handlerQueues.map((q) => q.name)],
      renders: svc.resources.renders().mode === "auto" ? `auto, up to ${svc.resources.maxRenders()}` : svc.resources.maxRenders(),
      jobSlots: Object.fromEntries([...registrations].map(([q, r]) => [q, r.size])),
      stageSlots: pinned ? `pinned ${pinned}` : `auto, host ${hostSlots}`,
    },
    "workers listening",
  );
  // a running job takes a pooled connection only for its writes and pg-boss needs some for fetching and heartbeats. Job slots
  // can outnumber connections (they are rarely all busy), but past twice the pool queries queue on it and a heartbeat can be
  // missed. With DB_POOL_MAX unset the pool grows to half the slots plus a few, so a worker with more render slots fits by
  // itself; set explicitly, the operator's number stands and is warned about. (Model-call slots use their own pool, ai/gate.ts.)
  // Asked again whenever the slots change: the pool grows with them (it never shrinks; idle connections close on their own).
  const fitPool = () => {
    const slots = [...registrations.values()].reduce((n, r) => n + r.size, 0);
    const fits = poolForJobSlots(slots);
    if (svc.config.DB_POOL_MAX === undefined && fits > svc.database.poolMax) {
      const from = svc.database.poolMax;
      svc.database.growPool(fits);
      svc.log.info({ module: "worker", jobSlots: slots, from, poolMax: svc.database.poolMax }, "postgres pool sized to the job slots");
    }
    if (slots > svc.database.poolMax * 2) {
      svc.log.warn(
        { module: "worker", jobSlots: slots, poolMax: svc.database.poolMax },
        "job concurrency exceeds the Postgres pool; raise DB_POOL_MAX to at least the job slots plus a few",
      );
    }
  };
  fitPool();

  // the model a stage uses, and so its slots, can change while this process runs (an admin swaps a cloud model for a
  // local one, or the other way): register a queue again with its new size. The worker it replaces stops fetching and
  // its running jobs finish on their own (wait: false, as the disk gate does), so for a moment both may run; the
  // provider gate still bounds the model calls. A queue the disk gate holds is left alone: its resume registers the new size.
  let checking = false;
  const checkSlots = async () => {
    if (checking) return;
    checking = true;
    try {
      let changed = false;
      for (const [queue, reg] of registrations) {
        const next = reg.slots();
        if (next === reg.size) continue;
        if (!diskGate.listening().includes(queue)) continue;
        const sizing = stageSizing(queue);
        svc.log.info(
          { module: "worker", queue, from: reg.size, to: next, reason: sizing.reason, model: sizing.model, modelLimit: sizing.limit },
          "job slots resized",
        );
        if (reg.workId) await boss.offWork(queue, { id: reg.workId, wait: false });
        // the disk gate may have paused the queue meanwhile; its resume registers it then
        if (diskGate.listening().includes(queue)) await reg.register();
        changed = true;
      }
      if (changed) fitPool();
    } finally {
      checking = false;
    }
  };
  const slotTimer = setInterval(() => void checkSlots().catch((err) => svc.log.warn({ module: "worker", err }, "job slot check failed")), SLOT_CHECK_MS);
  slotTimer.unref();

  // room is made (or the gate closes) before the first job lands, not after it fails
  await diskGate.check().catch((err) => svc.log.warn({ module: "worker", err }, "disk gate check failed"));
  return { diskGate, stopSlots: () => clearInterval(slotTimer) };
}
