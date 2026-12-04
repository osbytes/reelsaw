/**
 * The retention policy as numbers and dates, with no database access: which days apply to an account, and when one
 * item (a project's source, a rendered clip, the project itself) goes. The sweep (retention.ts) asks the same question
 * in SQL (`dueSql` / `noticeSql` there, and `projectActivitySql` here, beside its formula); the formulas below are the
 * definition both follow, and the tests hold them equal.
 *
 * Precedence (README, "Settings and precedence"): the environment, then the admin's runtime override (instance
 * settings), then what the account's plan sets (ee/billing/plans.ts `retention`, hosted only; a key the plan leaves
 * out falls through). 0 = keep forever. A project the owner marked Keep is exempt from all three.
 *
 * Every number counts from the item's last change: a clip's `updated_at`, and a project's activity
 * (`projectActivity`): the later of its `updated_at` and the last edit (`edited_at`) of one of its live clips, so a
 * title, caption or layer edit that renders nothing still counts. Opening a project does not move it; editing,
 * re-rendering, a transcript fix, retrying or restoring does.
 *
 * Notice (RETENTION_NOTICE_DAYS = N > 0): an item enters its notice window N days before it is due; the sweep then
 * stamps the project (`retention_notice_at`) and tells the owner. An item goes only when it is due AND a notice that
 * covered it (stamped inside its window) is at least N days old, so a lowered number, a plan change or a sweep that
 * was down for a while never removes anything without N days' warning. When the owner gets email, the notice also
 * waits for it (`retention_mail_pending`): the email moves the stamp to its send, so the N days count from the email.
 */
import { addDays, max as maxDate, subDays } from "date-fns";
import { sql } from "drizzle-orm";

const RETENTION_KEYS = ["SOURCE_RETENTION_DAYS", "CLIP_RETENTION_DAYS", "PROJECT_RETENTION_DAYS"] as const;
export type RetentionKey = (typeof RETENTION_KEYS)[number];
export type RetentionDays = Record<RetentionKey, number>;
export type RetentionSource = "instance" | "plan";

/** What the instance settings hold for retention (`svc.settings.get()`). */
type InstanceRetention = RetentionDays & { RETENTION_NOTICE_DAYS: number };

export interface RetentionPolicy {
  days: RetentionDays;
  /** where each number came from */
  source: Record<RetentionKey, RetentionSource>;
  /** RETENTION_NOTICE_DAYS: warning given before anything goes (0 = none) */
  noticeDays: number;
}

/** The days in force for one account: the plan's number where it sets one, else the instance's. */
export function retentionPolicyOf(instance: InstanceRetention, plan: Partial<RetentionDays> | null | undefined): RetentionPolicy {
  const fromPlan = (k: RetentionKey) => {
    const p = plan?.[k];
    return typeof p === "number" && p >= 0 ? p : null;
  };
  const daysOf = (k: RetentionKey) => fromPlan(k) ?? instance[k];
  const src = (k: RetentionKey): RetentionSource => (fromPlan(k) === null ? "instance" : "plan");
  return {
    days: {
      SOURCE_RETENTION_DAYS: daysOf("SOURCE_RETENTION_DAYS"),
      CLIP_RETENTION_DAYS: daysOf("CLIP_RETENTION_DAYS"),
      PROJECT_RETENTION_DAYS: daysOf("PROJECT_RETENTION_DAYS"),
    },
    source: {
      SOURCE_RETENTION_DAYS: src("SOURCE_RETENTION_DAYS"),
      CLIP_RETENTION_DAYS: src("CLIP_RETENTION_DAYS"),
      PROJECT_RETENTION_DAYS: src("PROJECT_RETENTION_DAYS"),
    },
    noticeDays: Math.max(0, instance.RETENTION_NOTICE_DAYS),
  };
}

/**
 * When the project last changed, for its source and project numbers: the later of the project's own `updated_at` and
 * the newest `edited_at` of its live clips (`clips.updated_at` is not used: rendering and retention itself write it).
 * The SQL twin is `projectActivitySql` below.
 */
export function projectActivity(updatedAt: Date, clips: ReadonlyArray<{ editedAt: Date | null; deletedAt: Date | null }>): Date {
  return maxDate([updatedAt, ...clips.flatMap((c) => (c.editedAt && !c.deletedAt ? [c.editedAt] : []))]);
}

/**
 * `projectActivity` in SQL, for a statement that reads `projects` under that name (the sweep, the notice email).
 * `clips.updated_at` is not used: renders and the clip step of the sweep write it.
 */
export const projectActivitySql = sql`greatest(projects.updated_at,
  (select max(ce.edited_at) from clips ce where ce.project_id = projects.id and ce.deleted_at is null))`;

/** Does any of the three numbers remove anything? */
export const retentionOn = (days: RetentionDays) => RETENTION_KEYS.some((k) => days[k] > 0);

/** A notice stamped at `noticeAt` covers an item whose clock reads `activityAt` when it was sent inside the item's window. */
export function noticeCovers(activityAt: Date, days: number, noticeDays: number, noticeAt: Date | null): boolean {
  return !!noticeAt && noticeAt.getTime() >= addDays(activityAt, days - noticeDays).getTime();
}

/**
 * When the item goes, or null when the policy keeps it (days 0). With notice: once a covering notice went out, that
 * notice plus N days; before it, the later of the due day and N days from now (the next sweep sends the notice).
 * The sweep runs every few minutes, so the moment itself can be a sweep later than this.
 */
export function expiresAt(activityAt: Date, days: number, noticeDays: number, noticeAt: Date | null, now: Date): Date | null {
  if (days <= 0) return null;
  const due = addDays(activityAt, days);
  if (noticeDays <= 0) return due;
  if (noticeCovers(activityAt, days, noticeDays, noticeAt) && noticeAt) return addDays(noticeAt, noticeDays);
  return maxDate([due, addDays(now, noticeDays)]);
}

/** May the sweep remove it now? The predicate `dueSql` (retention.ts) writes in SQL. */
export function removableNow(activityAt: Date, days: number, noticeDays: number, noticeAt: Date | null, now: Date): boolean {
  if (days <= 0 || addDays(activityAt, days) > now) return false;
  if (noticeDays <= 0) return true;
  return noticeCovers(activityAt, days, noticeDays, noticeAt) && !!noticeAt && noticeAt <= subDays(now, noticeDays);
}

/** Does it need a notice now (inside its window, none covering it yet)? The predicate `noticeSql` (retention.ts) writes in SQL. */
export function needsNotice(activityAt: Date, days: number, noticeDays: number, noticeAt: Date | null, now: Date): boolean {
  if (days <= 0 || noticeDays <= 0) return false;
  return addDays(activityAt, days - noticeDays) <= now && !noticeCovers(activityAt, days, noticeDays, noticeAt);
}
