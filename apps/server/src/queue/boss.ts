import { PgBoss } from "pg-boss";
import type { EventHandlerQueue } from "../event-handlers.js";
import type pg from "pg";
import type { Config } from "../config.js";
import type { Logger } from "../log.js";
import { poolCounts } from "../db/index.js";
import type { PipelineStage } from "@reelsaw/shared";

export const QUEUES = {
  ingest: "project.ingest",
  transcribe: "project.transcribe",
  refineEntities: "refine.entities",
  refineDisfluency: "refine.disfluency",
  refineScenes: "refine.scenes",
  analyze: "project.analyze",
  render: "clip.render",
  prepare: "clip.prepare",
} as const;
export type QueueName = (typeof QUEUES)[keyof typeof QUEUES];

/**
 * The stage a queue's work belongs to, as `stage.started` and the other project events name it. Events carry the
 * stage, never the queue: the activity feed, run timings (pipeline/runs.ts) and get_project_events read these names.
 */
export const QUEUE_STAGE: Record<QueueName, PipelineStage | "prepare"> = {
  [QUEUES.ingest]: "ingest",
  [QUEUES.transcribe]: "transcribe",
  [QUEUES.refineEntities]: "refine",
  [QUEUES.refineDisfluency]: "refine",
  [QUEUES.refineScenes]: "refine",
  [QUEUES.analyze]: "analyze",
  [QUEUES.render]: "render",
  [QUEUES.prepare]: "prepare",
};

/**
 * Event handler queues (event-handlers.ts) are named `event.<type>.<handler>`. They are not pipeline
 * stages, so they stay out of `QUEUES` and out of fair-share admission.
 */
export const EVENT_HANDLER_QUEUE_LIKE = "event.%";

/**
 * Webhook deliveries (webhooks/deliver.ts): outside the pipeline, no admission. pg-boss retries are off: the retry
 * schedule is the delivery row's (each attempt is a new job with startAfter), so it is visible in the delivery log.
 */
export const WEBHOOK_QUEUE = "webhooks.deliver";

/**
 * Social posts (social/publish.ts): one job per attempt, retries off in pg-boss (the post row keeps the schedule,
 * as webhooks do). An upload of a long clip on a slow link takes minutes, so the expiry is an hour.
 */
export const SOCIAL_QUEUE = "social.publish";

export interface ProjectJob {
  projectId: string;
  /** the project's owner, written by `enqueue` (fairness: live jobs are counted per user) */
  userId?: string;
  /** "user" when a person asked for this job (create, retry, re-render, new clip); absent for pipeline hand-offs */
  by?: "user";
  /**
   * Stage jobs only: projects.stage_seq when queued, filled in by `enqueue`. The job commits only while it is still
   * current (a retry or re-analyze bumped it: stale, exits quietly). Absent on jobs queued before it existed: current.
   */
  seq?: number;
}
export interface RenderJob extends ProjectJob {
  clipId: string;
  /** clips.render_gen this job renders; a stale job (gen moved on) exits without writing */
  gen?: number;
  /** times it went back to the queue for its account's capacity (queue/workers.ts `deferForCapacity`) */
  deferrals?: number;
}
export interface PrepareJob extends RenderJob {
  mode: "exact" | "ai";
}
export type JobData = ProjectJob | RenderJob | PrepareJob;
/** run the queue operation on a transaction's connection (see uow.ts) */
export interface TxOpts {
  db?: { executeSql(text: string, values?: unknown[]): Promise<{ rows: unknown[] }> };
}

/**
 * What the queue knows about a job's owner at enqueue time, from one statement: the owner, how many of
 * their jobs are queued or running (any queue), how many of those they asked for themselves, how many renders, new
 * clips and re-runs (analysis, refinement) they asked for in the last hour, and an admin's queue priority for them. Jobs enqueued before `userId` was carried in
 * job data are not counted.
 */
export interface Admission {
  userId: string | null;
  /** every live job of the owner, pipeline hand-offs included: the fair-share priority */
  live: number;
  /** live jobs tagged `by: "user"`: what MAX_LIVE_JOBS_PER_USER counts, so a project's own renders never block the next request */
  userLive: number;
  userRendersLastHour: number;
  /** the admin's per-user queue priority (user_settings.queue_priority); null/absent = follow the plan (quota.ts `queuePriorityOf`) */
  queuePriority?: number | null;
}

/**
 * pg-boss fetches `priority desc, created_on`, so a job's priority is minus its owner's live jobs when it was
 * queued: the first job of someone with nothing in flight goes ahead of the 20th of someone with a backlog,
 * and within one user (and between users with equal backlogs) the order stays first-come first-served.
 * Bounded so a huge backlog can't overflow and so ties form among heavy users.
 */
export const fairPriority = (live: number) => -Math.min(Math.max(0, live), 1000);

/** queues whose user-requested jobs count toward MAX_RERENDERS_PER_HOUR: renders and new clips, and re-runs of analysis and refinement */
export const USER_RERUN_QUEUES: QueueName[] = [
  QUEUES.render,
  QUEUES.prepare,
  QUEUES.analyze,
  QUEUES.refineEntities,
  QUEUES.refineDisfluency,
  QUEUES.refineScenes,
];

// Jobs lose their heartbeat within seconds of a worker crash, which lets pg-boss
// hand them to another worker long before the hard expiry hits.
const HEARTBEAT_SECONDS = 15;

// expireInSeconds is the queue DEFAULT. The stages that wait on a model are sized per job from the project's
// duration (`expireInSecondsFor`); every other queue (ingest, render) uses its value here as the hard cap.
export const queueDefs: Array<{ name: QueueName; expireInSeconds: number; retryLimit: number }> = [
  { name: QUEUES.ingest, expireInSeconds: 3 * 3600, retryLimit: 3 },
  { name: QUEUES.transcribe, expireInSeconds: 3 * 3600, retryLimit: 3 },
  { name: QUEUES.refineEntities, expireInSeconds: 1800, retryLimit: 3 },
  { name: QUEUES.refineDisfluency, expireInSeconds: 1800, retryLimit: 3 },
  { name: QUEUES.refineScenes, expireInSeconds: 1800, retryLimit: 2 },
  { name: QUEUES.analyze, expireInSeconds: 1800, retryLimit: 3 },
  { name: QUEUES.render, expireInSeconds: 3600, retryLimit: 4 }, // deploy restarts also consume retries
  { name: QUEUES.prepare, expireInSeconds: 900, retryLimit: 3 },
];

/** The model a stage's calls go to: whether it is self-hosted decides how far the stage's expiry stretches. */
type ExpiryModel = "language" | "transcription";

/**
 * Stages whose wall-clock time grows with the media, and the model that decides by how much. `hosted` is the factor on
 * the project's duration for a hosted model; a self-hosted one gets `SELF_HOSTED_EXPIRY_FACTOR`. Prepare's own work is
 * a few calls on one clip, so on a hosted model its default stands (factor 0); on a self-hosted one it queues for the
 * same provider slots (ai/gate.ts) as the project's analyze, for as long as that may hold them.
 */
const DURATION_EXPIRY: Partial<Record<QueueName, { model: ExpiryModel; hosted: number }>> = {
  [QUEUES.transcribe]: { model: "transcription", hosted: 1 },
  [QUEUES.analyze]: { model: "language", hosted: 1 },
  [QUEUES.refineEntities]: { model: "language", hosted: 1 },
  [QUEUES.refineDisfluency]: { model: "language", hosted: 1 },
  [QUEUES.refineScenes]: { model: "language", hosted: 1 },
  [QUEUES.prepare]: { model: "language", hosted: 0 },
};

/**
 * A self-hosted model on a CPU can take a few times the video's length, and its provider gate lets one or two calls
 * through at a time, so a job also waits for the jobs ahead of it. The step's own limit pauses during that wait
 * (ai/slot-wait.ts); pg-boss's expiry cannot, so it has to cover it.
 */
export const SELF_HOSTED_EXPIRY_FACTOR = 4;

/** No job may be given longer than this: pg-boss caps a job's expiry at 24 h, and resource leases (resource-leases.ts) live as long. */
export const MAX_JOB_EXPIRE_SECONDS = 24 * 3600;

/** The model whose hosting sizes this queue's expiry by the project's duration (so enqueue must read it), if any. */
export const durationExpiryModel = (queue: QueueName): ExpiryModel | undefined => DURATION_EXPIRY[queue]?.model;

/**
 * Backstop wall for one job, in seconds: the longest an attempt may run before pg-boss expires it. It is not the
 * time budget (that is the per-call and idle timeouts, and steps that survive an attempt: pipeline/steps.ts), only
 * what stops a runaway; a crashed worker is caught by the heartbeat long before. The rule is
 * clamp(default, default + duration × factor, 24 h), factor `SELF_HOSTED_EXPIRY_FACTOR` when the stage's model
 * (`durationExpiryModel`) is self-hosted and the queue's hosted factor otherwise. Other queues, a hosted factor of
 * 0, and projects without a duration yet use the queue default (`undefined`: pg-boss applies the queue's value).
 */
export function expireInSecondsFor(queue: QueueName, durationSec: number | null | undefined, selfHosted = false): number | undefined {
  const rule = DURATION_EXPIRY[queue];
  if (!rule || !durationSec || !Number.isFinite(durationSec) || durationSec <= 0) return undefined;
  const factor = selfHosted ? SELF_HOSTED_EXPIRY_FACTOR : rule.hosted;
  if (factor <= 0) return undefined;
  const base = queueDefs.find((q) => q.name === queue)?.expireInSeconds ?? 1800;
  return Math.round(Math.min(Math.max(base, base + durationSec * factor), MAX_JOB_EXPIRE_SECONDS));
}

/** A member of `Queue.liveJobs`' answer: this queue has a live job for this key. */
export const liveJobKey = (queue: QueueName, key: string) => `${queue} ${key}`;

export interface Queue {
  boss: PgBoss;
  retryLimitOf(queue: QueueName): number;
  /**
   * Enqueue a stage job. Deduped per project/clip via singletonKey + exclusive policy. Carries the owner's
   * `userId` and a fair `priority` (see `fairPriority`) plus the owner's `priorityBoost` (quota.ts `queuePriorityFor`);
   * pass `admission` when the caller already looked it up.
   */
  enqueue(queue: QueueName, data: JobData, opts?: TxOpts & { admission?: Admission; priorityBoost?: number; expireInSeconds?: number }): Promise<string | null>;
  /** A job on any queue the caller created itself (ee/ billing): plain pg-boss send on the transaction's connection when given. */
  send(queue: string, data: object, opts?: TxOpts & { singletonKey?: string | undefined; startAfterSeconds?: number | undefined }): Promise<string | null>;
  /** The job owner's in-flight work (see `Admission`), on the transaction's connection when given. */
  admission(data: JobData, opts?: TxOpts): Promise<Admission>;
  /** True if a job for this key is created, retrying, or active. */
  hasLiveJob(queue: QueueName, key: string, opts?: TxOpts): Promise<boolean>;
  /**
   * `hasLiveJob` for a batch, one query: the `liveJobKey(queue, key)` of every created, retrying or active job on
   * these queues for these keys. For background loops that check a page of rows at once (queue/reconcile.ts).
   */
  liveJobs(queues: readonly QueueName[], keys: readonly string[]): Promise<Set<string>>;
  /** Cancel every live job for a key so it can be re-enqueued cleanly. */
  cancelLiveJobs(queue: QueueName, key: string, opts?: TxOpts): Promise<void>;
  /** Start pg-boss (runs its own migrations) and create the queues. */
  start(): Promise<void>;
  /** Has `start()` completed and `stop()` not begun (the health check)? */
  started(): boolean;
  stop(): Promise<void>;
}

/**
 * `selfHosted(model)`: is the language or transcription model in force right now (the environment or an admin's
 * override) a self-hosted one? Asked at enqueue time, to size the backstop wall of the stages that wait on it.
 */
export function createQueue(
  config: Config,
  pool: pg.Pool,
  otelEnabled: boolean,
  log: Logger,
  selfHosted: (model: ExpiryModel) => boolean = () => false,
  handlerQueues: readonly EventHandlerQueue[] = [],
): Queue {
  const boss = new PgBoss({
    db: { executeSql: (text, values) => pool.query(text, values) },
    schema: "pgboss",
    useListenNotify: false,
    instanceName: config.RUN_WORKERS ? "reelsaw-worker" : "reelsaw-api",
    openTelemetry: { enabled: otelEnabled, propagateContext: true },
  });
  // a failed poll or maintenance pass is retried on the next tick; one that keeps failing shows as stalled jobs
  boss.on("error", (err) => log.warn({ err, ...poolCounts(pool) }, "pg-boss error"));
  boss.on("warning", (w) => log.warn({ warning: w }, "pg-boss warning"));
  let started = false;

  const admission: Queue["admission"] = async (data, opts) => {
    const exec = opts?.db ?? { executeSql: (t: string, v?: unknown[]) => pool.query(t, v) };
    // one statement; data->>'userId' has no index, but the live states are few rows next to completed history.
    // event handler jobs can carry userId too, and are not pipeline work, so they are left out of the live count ($4).
    const res = await exec.executeSql(
      `with o as (select coalesce($2::text, (select user_id from projects where id = $1)) as uid)
       select o.uid as "userId",
         l.live, l."userLive",
         (select s.queue_priority from user_settings s where s.user_id = o.uid) as "queuePriority",
         (select count(*)::int from pgboss.job j where j.name = any($3::text[]) and j.data->>'by' = 'user' and j.data->>'userId' = o.uid and j.created_on > now() - interval '1 hour') as "userRendersLastHour"
       from o, lateral (
         select count(*)::int as live, (count(*) filter (where j.data->>'by' = 'user'))::int as "userLive"
         from pgboss.job j where j.state in ('created','retry','active') and j.data->>'userId' = o.uid and j.name not like $4
       ) l`,
      [data.projectId, data.userId ?? null, USER_RERUN_QUEUES, EVENT_HANDLER_QUEUE_LIKE],
    );
    const r = res.rows[0] as Admission | undefined;
    return {
      userId: r?.userId ?? null,
      live: Number(r?.live ?? 0),
      userLive: Number(r?.userLive ?? 0),
      userRendersLastHour: Number(r?.userRendersLastHour ?? 0),
      queuePriority: r?.queuePriority ?? null,
    };
  };

  return {
    boss,
    retryLimitOf: (queue) => queueDefs.find((q) => q.name === queue)?.retryLimit ?? 0,
    async start() {
      if (started) return;
      try {
        await boss.start();
      } catch (err) {
        throw new Error(`pg-boss failed to start: ${(err as Error).message}`);
      }
      for (const q of queueDefs) {
        await boss.createQueue(q.name, {
          policy: "exclusive",
          expireInSeconds: q.expireInSeconds,
          retryLimit: q.retryLimit,
          retryDelay: 15,
          retryBackoff: true,
          heartbeatSeconds: HEARTBEAT_SECONDS,
          deleteAfterSeconds: 3 * 24 * 3600,
        });
        // createQueue is a no-op for existing queues; keep retry/expiry in sync with the code
        await boss
          .updateQueue(q.name, { expireInSeconds: q.expireInSeconds, retryLimit: q.retryLimit })
          .catch((err) => log.warn({ err, queue: q.name }, "updateQueue failed"));
      }
      // one queue per event handler; its policy is the concurrency the handler opted into (policyOf)
      for (const q of handlerQueues) {
        const o = q.options;
        const opts = {
          retryLimit: o.retryLimit,
          retryDelay: o.retryDelaySeconds,
          retryBackoff: o.retryBackoff,
          expireInSeconds: o.expireInSeconds,
          deleteAfterSeconds: o.deleteAfterSeconds,
        };
        await boss.createQueue(q.name, { policy: q.policy, ...opts });
        // createQueue is a no-op for an existing queue; keep its options in sync with the definition
        await boss.updateQueue(q.name, opts).catch((err) => log.warn({ err, queue: q.name }, "updateQueue failed"));
      }
      // the http process sends to it too (test, resend), so it exists wherever the queue starts
      await boss.createQueue(WEBHOOK_QUEUE, { policy: "standard", retryLimit: 0, expireInSeconds: 120, deleteAfterSeconds: 3 * 24 * 3600 });
      await boss.createQueue(SOCIAL_QUEUE, { policy: "standard", retryLimit: 0, expireInSeconds: 3600, deleteAfterSeconds: 3 * 24 * 3600 });
      started = true;
    },
    started: () => started,
    async stop() {
      if (!started) return;
      // graceful: stop fetching, let running jobs finish (deploys shouldn't kill a 5-minute render)
      await boss.stop({ graceful: true, timeout: config.SHUTDOWN_GRACE_SECONDS * 1000, close: false });
      started = false;
    },
    admission,
    send: (queue, data, opts) =>
      boss.send(queue, data, {
        ...(opts?.singletonKey ? { singletonKey: opts.singletonKey } : {}),
        ...(opts?.startAfterSeconds ? { startAfter: opts.startAfterSeconds } : {}),
        ...(opts?.db ? { db: opts.db } : {}),
      }),
    async enqueue(queue, data, opts) {
      const singletonKey = "clipId" in data ? data.clipId : data.projectId;
      const a = opts?.admission ?? (await admission(data, opts));
      let payload: JobData = a.userId ? { ...data, userId: a.userId } : data;
      // every stage job carries the version it belongs to, read in the caller's transaction (after any bump it made)
      // (the same read gives the media duration, which sizes the expiry of the stages that wait on a model)
      let expireInSeconds = opts?.expireInSeconds;
      const needSeq = !("clipId" in data) && data.seq === undefined;
      const model = expireInSeconds === undefined ? durationExpiryModel(queue) : undefined;
      if (needSeq || model) {
        const exec = opts?.db ?? { executeSql: (t: string, v?: unknown[]) => pool.query(t, v) };
        const r = (await exec.executeSql(`select stage_seq as seq, duration_sec as "durationSec" from projects where id = $1`, [data.projectId])).rows[0] as
          | { seq?: number; durationSec?: number | null }
          | undefined;
        if (needSeq && r?.seq !== undefined) payload = { ...payload, seq: r.seq };
        if (model) expireInSeconds = expireInSecondsFor(queue, r?.durationSec, selfHosted(model));
      }
      // the owner's queue priority (quota.ts `queuePriorityFor`: an admin's override, else the plan's) moves the account by that many
      // jobs of backlog: ahead of others with the same backlog, never ahead of an idle account's first job by more than the boost
      return boss.send(queue, payload, {
        singletonKey,
        priority: fairPriority(a.live) + (opts?.priorityBoost ?? 0),
        ...(expireInSeconds ? { expireInSeconds } : {}),
        ...(opts?.db ? { db: opts.db } : {}),
      });
    },
    async hasLiveJob(queue, key, opts) {
      const exec = opts?.db ?? { executeSql: (t: string, v?: unknown[]) => pool.query(t, v) };
      const res = await exec.executeSql(
        `select count(*)::text as n from pgboss.job where name = $1 and singleton_key = $2 and state in ('created','retry','active')`,
        [queue, key],
      );
      return Number((res.rows[0] as { n?: string } | undefined)?.n ?? 0) > 0;
    },
    async liveJobs(queues, keys) {
      if (!queues.length || !keys.length) return new Set();
      const res = await pool.query<{ name: string; singleton_key: string }>(
        `select distinct name, singleton_key from pgboss.job where name = any($1) and singleton_key = any($2) and state in ('created','retry','active')`,
        [queues, keys],
      );
      return new Set(res.rows.map((r) => liveJobKey(r.name as QueueName, r.singleton_key)));
    },
    async cancelLiveJobs(queue, key, opts) {
      const exec = opts?.db ?? { executeSql: (t: string, v?: unknown[]) => pool.query(t, v) };
      const res = await exec.executeSql(`select id from pgboss.job where name = $1 and singleton_key = $2 and state in ('created','retry','active')`, [
        queue,
        key,
      ]);
      const ids = (res.rows as Array<{ id: string }>).map((r) => r.id);
      if (ids.length) await boss.cancel(queue, ids, opts?.db ? { db: opts.db } : undefined);
    },
  };
}
