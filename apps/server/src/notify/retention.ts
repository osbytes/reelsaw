/**
 * The email before the retention policy removes anything (retention.ts). Every notice the sweep stamps for an owner who
 * gets email is marked `retention_mail_pending`; while it is set nothing of the project goes. This handler sends one
 * email per account listing every pending notice that still applies, then clears the mark and moves each listed
 * notice's stamp to the send, so removal waits the notice days after the email that covered it. Each notice is in
 * exactly one email: a batch is what was pending when the email was built, and a notice stamped meanwhile stays pending
 * for the next one.
 *
 * A `retention.notice` handler (event-handler-map.ts) keyed by the account and held back an hour (`MAIL_DELAY_S`): the
 * sweep stamps projects as they enter their window, a few minutes apart, and the waiting job absorbs the later ones
 * (coalesce), so a burst becomes one email. The mail's idempotency key names the batch (the account and each notice in
 * it), so a retry after a send that went through is dropped. Read when it runs: a project kept or deleted, or whose
 * noticed items were all changed since (`noticedItems`, per item: a re-render of one clip leaves the others' notice
 * standing), is left out and its mark cleared. An owner who gets no email (turned the `retention` topic off, no
 * address, suspended) gets nothing, and the mark is cleared without moving the stamp: the notice days count from the
 * stamp, as when the instance sends no mail. A send that keeps failing leaves the mark, so nothing goes; the sweep
 * stamps such a notice again after a day (retention.ts `MAIL_REDRIVE`), which queues another try.
 */
import { createHash } from "node:crypto";
import { addDays } from "date-fns";
import { and, eq, sql } from "drizzle-orm";
import { msg, plural } from "@lingui/core/runtime-macro";
import { formatDay } from "@reelsaw/shared";
import type { EventHandler } from "../event-handlers.js";
import { schema, type Db } from "../db/index.js";
import type { Services } from "../services.js";
import { templates } from "../email.js";
import { noticedItems, retentionPolicyFor, type NoticedItems } from "../retention.js";
import { inLocaleOf, t } from "../i18n.js";
import { unsubscribeUrl, wantsEmail } from "./preferences.js";

const SHOW = 10;
/** how long the first unmailed notice of an account waits for the ones the next sweeps stamp */
const MAIL_DELAY_S = 3600;

/** "the source video, 3 rendered clips and the project itself", in the current locale. */
function whatGoes(p: NoticedItems): string {
  if (p.project) return t(msg`the whole project (it moves to Deleted, where you can still restore it for a while)`);
  const clips = p.clips;
  const parts = [
    p.source ? t(msg`the source video`) : null,
    clips > 0 ? t(msg({ id: "retention.clips", message: plural({ clips }, { one: "# rendered clip", other: "# rendered clips" }) })) : null,
  ].filter((s): s is string => !!s);
  return parts.join(", ");
}

const goes = (p: NoticedItems | undefined): p is NoticedItems => !!p && (p.source || p.project || p.clips > 0);

/** The account the email would go to, or null when it gets none (no address, not approved, suspended, topic off). */
async function mailTarget(db: Db, userId: string) {
  const user = await db.query.user.findFirst({
    where: eq(schema.user.id, userId),
    columns: { id: true, email: true, banned: true, approvedAt: true, locale: true, timeZone: true },
  });
  if (!user || user.banned || !user.approvedAt || !user.email) return null;
  return (await wantsEmail(db, userId, "retention")) ? { ...user, email: user.email } : null;
}

/** Does this account get the retention email (the sweep asks when it stamps; the instance's mail is checked by it)? */
export async function retentionMailWanted(db: Db, userId: string): Promise<boolean> {
  return !!(await mailTarget(db, userId));
}

/** Email the account's pending notices (see the file comment). Exported for the stack test. */
export async function deliverRetentionNotice(svc: Services, userId: string, now = new Date()): Promise<void> {
  const log = svc.log.child({ module: "notify", userId });
  const db = svc.database.db;
  const p = schema.projects;
  const pending = await db
    .select({ id: p.id, title: p.title, deletedAt: p.deletedAt, keep: p.retentionKeep, noticeAt: sql<string>`${p.retentionNoticeAt}::text` })
    .from(p)
    .where(and(eq(p.userId, userId), eq(p.retentionMailPending, true)));
  if (!pending.length) return;
  const user = svc.email.enabled ? await mailTarget(db, userId) : null;
  const policy = await retentionPolicyFor(svc, db, userId);
  const live = pending.filter((r) => !r.deletedAt && !r.keep);
  const items = user
    ? await noticedItems(
        db,
        policy,
        live.map((r) => r.id),
      )
    : new Map<string, NoticedItems>();
  const listed = live.flatMap((r) => {
    const what = items.get(r.id);
    return goes(what) ? [{ ...r, what }] : [];
  });
  if (user && listed.length) {
    const shown = listed.slice(0, SHOW);
    // the batch: the same notices are the same email, so a retry after a send that went through is dropped
    const batch = listed.map((r) => `${r.id}@${r.noticeAt}`).sort();
    const key = `retention-${createHash("sha256")
      .update(`${userId}:${batch.join(",")}`)
      .digest("hex")
      .slice(0, 40)}`;
    await svc.email.send(
      {
        to: user.email,
        ...inLocaleOf(user, () =>
          templates.retentionNotice(svc.config.APP_URL, {
            on: formatDay(addDays(now, policy.noticeDays)),
            projects: shown.map((r) => ({ id: r.id, title: r.title, what: whatGoes(r.what) })),
            hidden: listed.length - shown.length,
            unsubscribeUrl: unsubscribeUrl(svc.config.APP_URL, svc.config.BETTER_AUTH_SECRET, userId, "retention"),
          }),
        ),
      },
      { strict: true, idempotencyKey: key },
    );
    log.info({ projects: listed.length }, "retention notice sent");
  } else if (!user) log.debug({ reason: svc.email.enabled ? "no email for this account" : "email off" }, "retention notice skipped");
  // clear the mark on every notice read (unless stamped again since); the listed ones count their days from the send
  const mailed = user ? listed.map((r) => r.id) : [];
  await db.execute(sql`
    update projects set retention_mail_pending = false,
      retention_notice_at = case when projects.id = any(${sql.param(mailed)}::text[])
        then greatest(projects.retention_notice_at, ${now.toISOString()}::timestamptz) else projects.retention_notice_at end
    from unnest(${sql.param(pending.map((r) => r.id))}::text[], ${sql.param(pending.map((r) => r.noticeAt))}::timestamptz[]) as read(id, notice_at)
    where projects.id = read.id and projects.retention_mail_pending
      and projects.retention_notice_at is not distinct from read.notice_at`);
}

/** `retention.notice` → the account's pending notices in one email, an hour after the first (key `retention:<account>`). */
export const retentionEmail: EventHandler<"retention.notice"> = {
  async key({ event, db, deps }) {
    if (!deps.email.enabled) return null;
    const [row] = await db.select({ userId: schema.projects.userId }).from(schema.projects).where(eq(schema.projects.id, event.payload.projectId));
    return row ? `retention:${row.userId}` : null;
  },
  // the sweep stamps an account's projects over several ticks: the first waits for the rest, so they share one email
  delaySeconds: () => MAIL_DELAY_S,
  coalesce: true,
  oneAtATime: true,
  // a provider outage keeps the notices pending (nothing goes): keep trying for a while, then the sweep's re-stamp does
  queue: { expireInSeconds: 120, retryLimit: 8 },
  handle: ({ key, svc }) => deliverRetentionNotice(svc, key.split(":")[1] ?? ""),
};
