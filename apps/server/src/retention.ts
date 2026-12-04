/**
 * Retention: the scheduled clean-up of what finished projects keep, so storage follows what people still use.
 * The policy (numbers, precedence, notice rule) is retention-policy.ts; this file is the sweep that applies it, and
 * the per-project expiry the UI, `get_project` and the CLI show.
 *
 * Staged, oldest stage first, each step reversible until the last:
 * 1. notice (RETENTION_NOTICE_DAYS > 0): an item entering its window stamps the project (`retention_notice_at`) and
 *    emits `retention.notice` (activity). When the owner gets email, the stamp also marks the notice as still to be
 *    mailed (`retention_mail_pending`): nothing of the project goes while it is set, and the email (notify/retention.ts)
 *    clears it and moves the stamp to when it was sent. Nothing goes sooner than the notice days after the stamp.
 * 2. files: the source video (SOURCE_RETENTION_DAYS: store object, local copy, full-quality windows, and an upload's
 *    kept copy) and rendered clips (CLIP_RETENTION_DAYS: file and thumbnail). Rows stay with a mark the UI reads
 *    (`source_expired_at`; a clip with no `output_key`) and an event (`source.expired`, `clips.expired`), so the
 *    project still reads as history. A clip re-renders while the source is there; Retry fetches a link's source again.
 * 3. the project (PROJECT_RETENTION_DAYS): moved to Deleted like the owner's delete (`project.deleted`, reason
 *    "retention"), restorable for DELETED_RETENTION_DAYS; the existing purge (`purgeDeleted`) then removes rows and files.
 *
 * Every item is removed by a conditional update that repeats the whole due test, in its own unit of work: the row
 * changes and the event commit together, and the files go after commit (`afterCommit`), so a crash leaves a file
 * with no row (the scratch sweep's job), never a row pointing at a missing file. Two sweeps at once (the reconciler
 * runs one at a time across the fleet, `reelsaw retention` can run beside it) cannot both act: only the update that
 * gets the row back emits and deletes. Batched by keyset with a time budget per step, so a backlog continues next tick.
 * A project marked Keep (`retention_keep`) is skipped by every step. `dryRun` reads the same statements and changes nothing.
 *
 * The source and project numbers count from the project's activity (`projectActivitySql`: its `updated_at` or the last
 * edit of one of its live clips, whichever is later); a clip's number counts from the clip's own `updated_at`.
 */
import { eq, sql, type SQL } from "drizzle-orm";
import { addDays } from "date-fns";
import { schema, type Db } from "./db/index.js";
import type { Services } from "./services.js";
import { removeScratchClip, removeScratchSource } from "./storage/sweep.js";
import { releaseUpload } from "./storage/uploads.js";
import { dropWindows } from "./pipeline/windows.js";
import { lockProjectClips } from "./pipeline/lifecycle.js";
import { deleteProject } from "./projects/service.js";
import { deadlineIn, keysetLoop } from "./lib/batch.js";
import { retentionMailWanted } from "./notify/retention.js";
import { expiresAt, projectActivity, projectActivitySql, retentionOn, retentionPolicyOf, type RetentionPolicy } from "./retention-policy.js";

export const RETENTION_BATCH = 200;
export const RETENTION_BUDGET_MS = 30_000; // per step and tick; the backlog continues next tick (activity/id order is stable)
/** the dry run lists at most this many items (the counts and bytes cover everything it found) */
const REPORT_ITEMS = 500;
type Cur = { at: string; id: string };

/** Which accounts a policy covers: all of them (self-hosted, or every plan alike), the listed ones, or all but those. */
type Scope = { kind: "all" } | { kind: "in"; ids: string[] } | { kind: "notIn"; ids: string[] };
interface PolicyGroup {
  policy: RetentionPolicy;
  scope: Scope;
}
/** a group as the steps read it: whether this instance sends mail (a notice waiting for its email holds removal) */
type SweepGroup = PolicyGroup & { mailOn: boolean };
/** a notice whose email has not gone out is retried by stamping it again after this long (the send failed for good) */
const MAIL_REDRIVE = sql`interval '1 day'`;

/**
 * The policies in force, each with the accounts it covers: one for the whole instance, or on a hosted instance one per
 * set of plans that ends up with the same days (accounts on Free, or on a plan that sets nothing, share the instance's).
 */
async function policyGroups(svc: Pick<Services, "settings" | "entitlements" | "database">): Promise<PolicyGroup[]> {
  const instance = svc.settings.get();
  const ent = svc.entitlements?.retentionGroups ? await svc.entitlements.retentionGroups(svc.database.db) : null;
  if (!ent) return [{ policy: retentionPolicyOf(instance, null), scope: { kind: "all" } }];
  const free = retentionPolicyOf(instance, ent.free);
  const freeKey = JSON.stringify(free.days);
  const other = new Map<string, { policy: RetentionPolicy; ids: string[] }>();
  for (const g of ent.plans) {
    const policy = retentionPolicyOf(instance, g.retention);
    const k = JSON.stringify(policy.days);
    if (k === freeKey) continue; // same days as everyone else: the "all but" group covers them
    const cur = other.get(k) ?? { policy, ids: [] };
    cur.ids.push(...g.userIds);
    other.set(k, cur);
  }
  if (!other.size) return [{ policy: free, scope: { kind: "all" } }];
  const listed = [...other.values()].flatMap((o) => o.ids);
  return [
    { policy: free, scope: { kind: "notIn", ids: listed } },
    ...[...other.values()].map((o) => ({ policy: o.policy, scope: { kind: "in" as const, ids: o.ids } })),
  ];
}

/** The accounts as one array parameter: a plan can hold more accounts than Postgres takes bind parameters (65535). */
function scopeSql(scope: Scope): SQL {
  switch (scope.kind) {
    case "all":
      return sql`true`;
    case "in":
      return sql`projects.user_id = any(${sql.param(scope.ids)}::text[])`;
    case "notIn":
      return sql`not (projects.user_id = any(${sql.param(scope.ids)}::text[]))`;
  }
}

const at = (d: Date) => sql`${d.toISOString()}::timestamptz`;
const daysSql = (n: number) => sql`make_interval(days => ${n}::int)`;

/**
 * activity ≤ now − days can only hold where updated_at ≤ now − days (`projectActivitySql` is never earlier): the index
 * narrows, the activity test decides
 */
const projectsIdle = (days: number, now: Date) => sql`projects.updated_at <= ${at(now)} - ${daysSql(days)}`;

/**
 * May it go now: due (`activity` + days ≤ now) and, with notice on, a covering notice at least the notice days old.
 * The SQL of `removableNow` (retention-policy.ts); every statement below reads `projects` under that name.
 */
function dueSql(activity: SQL, days: number, noticeDays: number, now: Date, mailOn: boolean): SQL {
  const due = sql`${activity} <= ${at(now)} - ${daysSql(days)}`;
  if (noticeDays <= 0) return due;
  return sql`(${due} and ${coveredSql(activity, days, noticeDays)}
    and projects.retention_notice_at <= ${at(now)} - ${daysSql(noticeDays)}
    ${mailOn ? sql`and not projects.retention_mail_pending` : sql``})`;
}

/** The project's notice covers the item: stamped inside its window (`noticeCovers`, retention-policy.ts). */
function coveredSql(activity: SQL, days: number, noticeDays: number): SQL {
  return sql`coalesce(projects.retention_notice_at >= ${activity} + ${daysSql(days - noticeDays)}, false)`;
}

/** Inside its notice window with no notice covering it yet: the SQL of `needsNotice` (retention-policy.ts). */
function noticeSql(activity: SQL, days: number, noticeDays: number, now: Date): SQL {
  return sql`(${activity} <= ${at(now)} - ${daysSql(days - noticeDays)} and not ${coveredSql(activity, days, noticeDays)})`;
}

/** What a project's notice covers and is still due under its activity now, per item. */
export type NoticedItems = {
  source: boolean;
  clips: number;
  project: boolean;
};

/**
 * Per project, the items its notice (`retention_notice_at`) covers under their current clocks: the source and the
 * project by the project's activity, each clip by its own. What the sweep reports when it stamps, and what the email
 * lists: an item edited since the notice is no longer covered and drops out, while the rest of the project's notice
 * still applies.
 */
export async function noticedItems(db: Db, policy: RetentionPolicy, projectIds: readonly string[]): Promise<Map<string, NoticedItems>> {
  const out = new Map<string, NoticedItems>();
  const { days, noticeDays: N } = policy;
  if (!projectIds.length || N <= 0) return out;
  const S = days.SOURCE_RETENTION_DAYS;
  const C = days.CLIP_RETENTION_DAYS;
  const P = days.PROJECT_RETENTION_DAYS;
  const rows = await db.execute<NoticedItems & { id: string }>(sql`
    select projects.id,
      ${S > 0 ? sql`(${finishedSql} and ${sourceSql} and ${coveredSql(projectActivitySql, S, N)})` : sql`false`} as source,
      ${C > 0 ? sql`(select count(*) from clips where clips.project_id = projects.id and ${clipSql} and ${coveredSql(sql`clips.updated_at`, C, N)})::int` : sql`0`} as clips,
      ${P > 0 ? sql`(${finishedSql} and ${coveredSql(projectActivitySql, P, N)})` : sql`false`} as project
    from projects where projects.id = any(${sql.param([...projectIds])}::text[])`);
  for (const r of rows.rows) out.set(r.id, { source: !!r.source, clips: Number(r.clips ?? 0), project: !!r.project });
  return out;
}

/** live, not pinned, in the policy's accounts */
const liveSql = (scope: Scope) => sql`projects.deleted_at is null and not projects.retention_keep and ${scopeSql(scope)}`;
const finishedSql = sql`projects.status in ('done', 'failed')`;
const sourceSql = sql`projects.source_key is not null and projects.source_expired_at is null`;
const clipSql = sql`clips.output_key is not null and clips.status = 'done' and clips.deleted_at is null`;

interface RetentionReport {
  dryRun: boolean;
  /** projects told (or, dry, to be told) that something of theirs is about to go */
  notices: number;
  sources: number;
  clips: number;
  projects: number;
  /** stored bytes the removed sources and clips free now */
  bytes: number;
  /** stored bytes the projects moved to Deleted still hold, freed when the purge removes them (not counted in `bytes`) */
  purgeBytes: number;
  /** what was (or would be) done, the first REPORT_ITEMS; a project's `bytes` are freed at its purge */
  items: Array<{ kind: "notice" | "source" | "clip" | "project"; projectId: string; clipId?: string; bytes: number }>;
}

/** Run every step for every policy. `dryRun`: report what would happen and change nothing. */
export async function sweepRetention(svc: Services, opts: { dryRun?: boolean; now?: Date } = {}): Promise<RetentionReport> {
  const now = opts.now ?? new Date();
  const dryRun = !!opts.dryRun;
  const log = svc.log.child({ module: "retention" });
  const report: RetentionReport = { dryRun, notices: 0, sources: 0, clips: 0, projects: 0, bytes: 0, purgeBytes: 0, items: [] };
  // bytes the source and clip steps freed (or, dry, would free) per project: the project step does not count them again
  const freedNow = new Map<string, number>();
  const note = (item: RetentionReport["items"][number]) => {
    if (item.kind === "project") report.purgeBytes += item.bytes;
    else {
      report.bytes += item.bytes;
      if (item.bytes) freedNow.set(item.projectId, (freedNow.get(item.projectId) ?? 0) + item.bytes);
    }
    if (report.items.length < REPORT_ITEMS) report.items.push(item);
  };
  for (const g of await policyGroups(svc)) {
    const group: SweepGroup = { ...g, mailOn: svc.email.enabled };
    if (!retentionOn(group.policy.days)) continue;
    if (group.policy.noticeDays > 0) await sendNotices(svc, group, now, dryRun, report, note);
    await expireSources(svc, group, now, dryRun, report, note, log);
    await expireClips(svc, group, now, dryRun, report, note, log);
    await expireProjects(svc, group, now, dryRun, report, note, freedNow);
  }
  if (!dryRun && (report.notices || report.sources || report.clips || report.projects))
    log.info(
      { notices: report.notices, sources: report.sources, clips: report.clips, projects: report.projects, bytes: report.bytes, purgeBytes: report.purgeBytes },
      "retention sweep",
    );
  return report;
}

type Note = (item: RetentionReport["items"][number]) => void;

async function sendNotices(svc: Services, group: SweepGroup, now: Date, dryRun: boolean, report: RetentionReport, note: Note) {
  const { days, noticeDays: N } = group.policy;
  const S = days.SOURCE_RETENTION_DAYS;
  const C = days.CLIP_RETENTION_DAYS;
  const P = days.PROJECT_RETENTION_DAYS;
  const pAct = projectActivitySql;
  const cUpd = sql`clips.updated_at`;
  const wanted = sql`(${S > 0 ? sql`(${finishedSql} and ${sourceSql} and ${projectsIdle(S - N, now)} and ${noticeSql(pAct, S, N, now)})` : sql`false`}
    or ${C > 0 ? sql`exists (select 1 from clips where clips.project_id = projects.id and ${clipSql} and ${noticeSql(cUpd, C, N, now)})` : sql`false`}
    or ${P > 0 ? sql`(${finishedSql} and ${projectsIdle(P - N, now)} and ${noticeSql(pAct, P, N, now)})` : sql`false`}
    or ${group.mailOn ? sql`(projects.retention_mail_pending and projects.retention_notice_at <= ${at(now)} - ${MAIL_REDRIVE})` : sql`false`})`;
  // does the owner get the email (asked once per account and sweep): then the notice waits for it before anything goes
  const mails = new Map<string, Promise<boolean>>();
  const mailsTo = (userId: string) => {
    let m = mails.get(userId);
    if (!m) mails.set(userId, (m = group.mailOn ? retentionMailWanted(svc.database.db, userId) : Promise.resolve(false)));
    return m;
  };
  await keysetLoop<{ id: string; userId: string }, string>({
    size: RETENTION_BATCH,
    deadline: deadlineIn(RETENTION_BUDGET_MS),
    start: null,
    fetch: async (cur, size) =>
      (
        await svc.database.db.execute<{ id: string; userId: string }>(sql`
          select projects.id, projects.user_id as "userId" from projects where ${liveSql(group.scope)} and ${wanted} ${cur ? sql`and projects.id > ${cur}` : sql``}
          order by projects.id limit ${size}`)
      ).rows,
    cursorOf: (r) => r.id,
    handle: async (rows) => {
      for (const r of rows) {
        if (dryRun) {
          report.notices++;
          note({ kind: "notice", projectId: r.id, bytes: 0 });
          continue;
        }
        const mail = await mailsTo(r.userId);
        await svc.tx(async (u) => {
          // stamped only while it still wants a notice: a sweep beside this one, a Keep or an edit since the read wins
          const stamped = await u.db.execute<{ id: string }>(sql`
            update projects set retention_notice_at = ${at(now)}, retention_mail_pending = ${mail}
            where projects.id = ${r.id} and ${liveSql(group.scope)} and ${wanted} returning projects.id`);
          if (!stamped.rows.length) return;
          // everything inside its window is covered by this stamp, and goes notice-days from now (from the email's send)
          const what = (await noticedItems(u.db, group.policy, [r.id])).get(r.id);
          await u.emit("retention.notice", {
            projectId: r.id,
            expiresAt: addDays(now, N).toISOString(),
            source: !!what?.source,
            clips: Number(what?.clips ?? 0),
            project: !!what?.project,
          });
          report.notices++;
          note({ kind: "notice", projectId: r.id, bytes: 0 });
        });
      }
    },
  });
}

async function expireSources(svc: Services, group: SweepGroup, now: Date, dryRun: boolean, report: RetentionReport, note: Note, log: Services["log"]) {
  const days = group.policy.days.SOURCE_RETENTION_DAYS;
  if (days <= 0) return;
  const due = sql`${liveSql(group.scope)} and ${finishedSql} and ${sourceSql} and ${projectsIdle(days, now)} and ${dueSql(projectActivitySql, days, group.policy.noticeDays, now, group.mailOn)}`;
  type Row = { id: string; sourceKey: string; bytes: number | null; at: string };
  await keysetLoop<Row, Cur>({
    size: RETENTION_BATCH,
    deadline: deadlineIn(RETENTION_BUDGET_MS),
    start: null,
    // keyset over (updated_at, id), a stable order the index serves; the timestamp travels as text (microseconds)
    fetch: async (cur, size) =>
      (
        await svc.database.db.execute<Row>(sql`
          select projects.id, projects.source_key as "sourceKey", projects.source_bytes as bytes, projects.updated_at::text as at from projects
          where ${due} ${cur ? sql`and (projects.updated_at, projects.id) > (${cur.at}::timestamptz, ${cur.id})` : sql``}
          order by projects.updated_at, projects.id limit ${size}`)
      ).rows,
    cursorOf: (r) => ({ at: r.at, id: r.id }),
    handle: async (rows) => {
      for (const p of rows) {
        if (dryRun) {
          report.sources++;
          note({ kind: "source", projectId: p.id, bytes: Number(p.bytes ?? 0) });
          continue;
        }
        await svc.tx(async (u) => {
          const [cur] = (
            await u.db.execute<{ id: string; sourceType: string; uploadId: string | null }>(sql`
              update projects set source_expired_at = ${at(now)}, source_bytes = null
              where projects.id = ${p.id} and projects.source_key = ${p.sourceKey} and ${due}
              returning projects.id, projects.source_type as "sourceType", projects.source_meta->>'uploadId' as "uploadId"`)
          ).rows;
          if (!cur) return;
          await u.emit("source.expired", { projectId: p.id, days });
          // an upload's kept copy is the same video: it goes too, or the bytes stay stored (and counted) under another name
          if (cur.sourceType === "upload") await releaseUpload(svc, u, p.id, cur.uploadId);
          u.afterCommit(async () => {
            await svc.storage.delete(p.sourceKey).catch((err) => log.warn({ err, projectId: p.id }, "source delete failed"));
            await removeScratchSource(svc, p.id); // the local store hardlinks it: without this no disk is freed
            await dropWindows(svc, p.id).catch((err) => log.warn({ err, projectId: p.id }, "section delete failed")); // full-quality windows of a preview source
          });
          report.sources++;
          note({ kind: "source", projectId: p.id, bytes: Number(p.bytes ?? 0) });
        });
      }
    },
  });
}

async function expireClips(svc: Services, group: SweepGroup, now: Date, dryRun: boolean, report: RetentionReport, note: Note, log: Services["log"]) {
  const days = group.policy.days.CLIP_RETENTION_DAYS;
  if (days <= 0) return;
  const due = sql`${liveSql(group.scope)} and ${clipSql} and ${dueSql(sql`clips.updated_at`, days, group.policy.noticeDays, now, group.mailOn)}`;
  type Row = { id: string; projectId: string; outputKey: string; thumbnailKey: string | null; bytes: number | null; at: string };
  await keysetLoop<Row, Cur>({
    size: RETENTION_BATCH,
    deadline: deadlineIn(RETENTION_BUDGET_MS),
    start: null,
    fetch: async (cur, size) =>
      (
        await svc.database.db.execute<Row>(sql`
          select clips.id, clips.project_id as "projectId", clips.output_key as "outputKey", clips.thumbnail_key as "thumbnailKey",
            clips.output_bytes as bytes, clips.updated_at::text as at
          from clips join projects on projects.id = clips.project_id
          where ${due} ${cur ? sql`and (clips.updated_at, clips.id) > (${cur.at}::timestamptz, ${cur.id})` : sql``}
          order by clips.updated_at, clips.id limit ${size}`)
      ).rows,
    cursorOf: (r) => ({ at: r.at, id: r.id }),
    handle: async (rows) => {
      const byProject = new Map<string, Row[]>();
      for (const r of rows) byProject.set(r.projectId, [...(byProject.get(r.projectId) ?? []), r]);
      for (const [projectId, list] of byProject) {
        if (dryRun) {
          for (const c of list) {
            report.clips++;
            note({ kind: "clip", projectId, clipId: c.id, bytes: Number(c.bytes ?? 0) });
          }
          continue;
        }
        await svc.tx(async (u) => {
          const expired: string[] = [];
          for (const c of list) {
            const [cur] = (
              await u.db.execute<{ id: string }>(sql`
                update clips set output_key = null, thumbnail_key = null, updated_at = ${at(now)}
                from projects where projects.id = clips.project_id and clips.id = ${c.id} and clips.output_key = ${c.outputKey} and ${due}
                returning clips.id`)
            ).rows;
            if (!cur) continue;
            // the store object and the scratch copy: the local store hardlinks them, so both must go to free disk
            u.afterCommit(async () => {
              for (const key of [c.outputKey, c.thumbnailKey]) {
                if (!key) continue;
                await svc.storage.delete(key).catch((err) => log.warn({ err, clipId: c.id }, "clip delete failed"));
                await removeScratchClip(svc, projectId, key);
              }
            });
            expired.push(c.id);
            report.clips++;
            note({ kind: "clip", projectId, clipId: c.id, bytes: Number(c.bytes ?? 0) });
          }
          if (expired.length) await u.emit("clips.expired", { projectId, clips: expired.length, clipIds: expired, days });
        });
      }
    },
  });
}

async function expireProjects(
  svc: Services,
  group: SweepGroup,
  now: Date,
  dryRun: boolean,
  report: RetentionReport,
  note: Note,
  freedNow: ReadonlyMap<string, number>,
) {
  const days = group.policy.days.PROJECT_RETENTION_DAYS;
  if (days <= 0) return;
  const due = sql`${liveSql(group.scope)} and ${finishedSql} and ${projectsIdle(days, now)} and ${dueSql(projectActivitySql, days, group.policy.noticeDays, now, group.mailOn)}`;
  type Row = { id: string; bytes: number | null; at: string };
  await keysetLoop<Row, Cur>({
    size: RETENTION_BATCH,
    deadline: deadlineIn(RETENTION_BUDGET_MS),
    start: null,
    fetch: async (cur, size) =>
      (
        await svc.database.db.execute<Row>(sql`
          select projects.id, projects.updated_at::text as at,
            coalesce(projects.source_bytes, 0) + coalesce((select sum(c.output_bytes) from clips c where c.project_id = projects.id and c.output_key is not null), 0) as bytes
          from projects where ${due} ${cur ? sql`and (projects.updated_at, projects.id) > (${cur.at}::timestamptz, ${cur.id})` : sql``}
          order by projects.updated_at, projects.id limit ${size}`)
      ).rows,
    cursorOf: (r) => ({ at: r.at, id: r.id }),
    handle: async (rows) => {
      for (const r of rows) {
        // what it still holds once this sweep's source and clip removals are done (a dry run changed no row, so subtract them)
        const bytes = Math.max(0, Number(r.bytes ?? 0) - (dryRun ? (freedNow.get(r.id) ?? 0) : 0));
        if (dryRun) {
          report.projects++;
          note({ kind: "project", projectId: r.id, bytes });
          continue;
        }
        const done = await svc.tx(async (u) => {
          // clips, then the project (lock order), and the due test again under the lock: a Keep, an edit or a delete since the read wins
          await lockProjectClips(u, r.id);
          const still = await u.db.execute<{ id: string }>(sql`select projects.id from projects where projects.id = ${r.id} and ${due} for no key update`);
          if (!still.rows.length) return false;
          return deleteProject(svc, u, r.id, { retention: { idleDays: days } });
        });
        if (done) {
          report.projects++;
          note({ kind: "project", projectId: r.id, bytes });
        }
      }
    },
  });
}

/** What the retention policy means for one project, for `get_project`, the project page and `reelsaw project`. */
interface ProjectRetention {
  /** the owner marked it Keep: nothing of it is removed */
  keep: boolean;
  /** the days in force for its owner (0 = kept) and where each came from */
  policy: {
    sourceDays: number;
    clipDays: number;
    projectDays: number;
    noticeDays: number;
    deletedDays: number;
    source: RetentionPolicy["source"];
  };
  /** when the stored source goes (null = kept, already gone, or not finished yet) */
  sourceExpiresAt: string | null;
  /** when the first rendered clip file goes (null = none goes) */
  clipsExpireAt: string | null;
  /** when the project moves to Deleted (null = kept) */
  projectExpiresAt: string | null;
  /** the last notice the owner got about it */
  noticeAt: string | null;
}

type RetentionProject = Pick<
  typeof schema.projects.$inferSelect,
  "userId" | "status" | "updatedAt" | "retentionKeep" | "retentionNoticeAt" | "retentionMailPending" | "sourceKey" | "sourceExpiredAt" | "deletedAt"
>;
type RetentionClip = Pick<typeof schema.clips.$inferSelect, "updatedAt" | "editedAt" | "outputKey" | "status" | "deletedAt">;

/** The same answers as the sweep, from the rows the caller already read (retention-policy.ts `expiresAt`). */
export function retentionOf(policy: RetentionPolicy, deletedDays: number, p: RetentionProject, clips: RetentionClip[], now = new Date()): ProjectRetention {
  const { days, noticeDays: N } = policy;
  const finished = p.status === "done" || p.status === "failed";
  const live = !p.deletedAt && !p.retentionKeep;
  // a notice still waiting for its email has not started the notice days: they count from the email's send
  const noticeAt = p.retentionMailPending ? null : p.retentionNoticeAt;
  const when = (activity: Date, d: number) => expiresAt(activity, d, N, noticeAt, now)?.toISOString() ?? null;
  const activity = projectActivity(p.updatedAt, clips);
  const clipTimes = clips
    .filter((c) => c.outputKey && c.status === "done" && !c.deletedAt)
    .map((c) => when(c.updatedAt, days.CLIP_RETENTION_DAYS))
    .filter((s): s is string => !!s)
    .sort();
  return {
    keep: p.retentionKeep,
    policy: {
      sourceDays: days.SOURCE_RETENTION_DAYS,
      clipDays: days.CLIP_RETENTION_DAYS,
      projectDays: days.PROJECT_RETENTION_DAYS,
      noticeDays: N,
      deletedDays: deletedDays,
      source: policy.source,
    },
    sourceExpiresAt: live && finished && p.sourceKey && !p.sourceExpiredAt ? when(activity, days.SOURCE_RETENTION_DAYS) : null,
    clipsExpireAt: live ? (clipTimes[0] ?? null) : null,
    projectExpiresAt: live && finished ? when(activity, days.PROJECT_RETENTION_DAYS) : null,
    noticeAt: p.retentionNoticeAt?.toISOString() ?? null,
  };
}

/** The policy in force for one account: the instance's, or its plan's where the plan sets a number. */
export async function retentionPolicyFor(svc: Pick<Services, "settings" | "entitlements">, db: Db, userId: string): Promise<RetentionPolicy> {
  const grants = svc.entitlements ? await svc.entitlements.grantsFor(db, userId) : null;
  return retentionPolicyOf(svc.settings.get(), grants?.retention);
}

/** `retentionOf` for one project by id, reading what it needs (the CLI and tools that have no rows in hand). */
export async function projectRetention(svc: Pick<Services, "settings" | "entitlements" | "database">, projectId: string): Promise<ProjectRetention | null> {
  const db = svc.database.db;
  const p = await db.query.projects.findFirst({ where: eq(schema.projects.id, projectId) });
  if (!p) return null;
  const clips = await db
    .select({
      updatedAt: schema.clips.updatedAt,
      editedAt: schema.clips.editedAt,
      outputKey: schema.clips.outputKey,
      status: schema.clips.status,
      deletedAt: schema.clips.deletedAt,
    })
    .from(schema.clips)
    .where(eq(schema.clips.projectId, projectId));
  return retentionOf(await retentionPolicyFor(svc, db, p.userId), svc.settings.get().DELETED_RETENTION_DAYS, p, clips);
}

/**
 * Drop the checkpoints (job_steps) of projects that finished (done or failed) and have not changed for
 * STEP_RETENTION_DAYS; 0 keeps them. A project that is working, or was touched recently (a Retry soon after a failure
 * reuses its steps), keeps them. Runs from the hourly sweep, a few projects per statement within a time budget.
 */
export async function pruneJobSteps(svc: Services): Promise<number> {
  const days = svc.settings.get().STEP_RETENTION_DAYS;
  if (days <= 0) return 0;
  const cutoff = new Date(Date.now() - days * 86_400_000);
  const deadline = deadlineIn(RETENTION_BUDGET_MS);
  let deleted = 0;
  for (;;) {
    const res = await svc.database.pool.query(
      `delete from job_steps where project_id in (
         select p.id from projects p where p.status in ('done', 'failed') and p.updated_at < $1
           and exists (select 1 from job_steps s where s.project_id = p.id) limit 200)`,
      [cutoff],
    );
    deleted += res.rowCount ?? 0;
    if (!res.rowCount || Date.now() >= deadline) break;
  }
  if (deleted) svc.log.child({ module: "retention" }).info({ rows: deleted, days }, "pruned old pipeline checkpoints");
  return deleted;
}
