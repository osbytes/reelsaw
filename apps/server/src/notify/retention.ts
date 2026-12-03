/**
 * The note before the retention policy removes anything (retention.ts): at most one email per account and removal
 * day (UTC), listing every project noticed for that day and what of each goes. A `retention.notice` handler
 * (event-handler-map.ts) keyed by the account and the day: the sweep emits one event per project, every few minutes
 * as projects enter their window, and they all name the same key, so a waiting job absorbs the rest (coalesce) and the
 * mail's idempotency key (the same account and day) drops a later job's repeat. Read when it runs: a project kept,
 * deleted, or changed since its notice (the notice no longer applies, retention-policy.ts `projectActivitySql`) is left out,
 * and an account that turned the `retention` topic off gets nothing (the project's activity still shows the notice,
 * and the removal still waits the notice days).
 */
import { createHash } from "node:crypto";
import { maxBy } from "lodash-es";
import { and, desc, eq, isNull, sql } from "drizzle-orm";
import { msg, plural } from "@lingui/core/runtime-macro";
import { formatDay } from "@reelsaw/shared";
import type { EventHandler } from "../event-handlers.js";
import { schema } from "../db/index.js";
import type { Services } from "../services.js";
import { templates } from "../email.js";
import { projectActivitySql } from "../retention-policy.js";
import { inLocaleOf, t } from "../i18n.js";
import { unsubscribeUrl, wantsEmail } from "./preferences.js";

const SHOW = 10;

/** "the source video, 3 rendered clips and the project itself", in the current locale. */
function whatGoes(p: { source: boolean; clips: number; project: boolean }): string {
  if (p.project) return t(msg`the whole project (it moves to Deleted, where you can still restore it for a while)`);
  const clips = p.clips;
  const parts = [
    p.source ? t(msg`the source video`) : null,
    clips > 0 ? t(msg({ id: "retention.clips", message: plural({ clips }, { one: "# rendered clip", other: "# rendered clips" }) })) : null,
  ].filter((s): s is string => !!s);
  return parts.join(", ");
}

/** The removal day a notice names, as the key and the email group it: the UTC date of its `expiresAt`. */
const removalDay = (expiresAt: string) => new Date(expiresAt).toISOString().slice(0, 10);

async function deliverRetentionNotice(svc: Services, userId: string, day: string): Promise<void> {
  const log = svc.log.child({ module: "notify", userId });
  if (!svc.email.enabled) return;
  const db = svc.database.db;
  const user = await db.query.user.findFirst({
    where: eq(schema.user.id, userId),
    columns: { id: true, email: true, banned: true, approvedAt: true, locale: true, timeZone: true },
  });
  if (!user || user.banned || !user.approvedAt || !user.email) return;
  if (!(await wantsEmail(db, userId, "retention"))) {
    log.debug({ reason: "turned off" }, "retention notice skipped");
    return;
  }
  const rows = await db
    .selectDistinctOn([schema.projects.id], { id: schema.projects.id, title: schema.projects.title, payload: schema.events.payload })
    .from(schema.events)
    .innerJoin(schema.projects, eq(schema.projects.id, schema.events.projectId))
    .where(
      and(
        eq(schema.projects.userId, userId),
        isNull(schema.projects.deletedAt),
        eq(schema.projects.retentionKeep, false),
        eq(schema.events.type, "retention.notice"),
        sql`left(${schema.events.payload}->>'expiresAt', 10) = ${day}`,
        // the notice still applies: nothing of the project changed after it was stamped (a later edit restarted its
        // clock); the same activity the sweep reads
        sql`${schema.projects.retentionNoticeAt} >= ${projectActivitySql}`,
      ),
    )
    .orderBy(schema.projects.id, desc(schema.events.id));
  if (!rows.length) return;
  const expiresAt = maxBy(rows, (r) => String(r.payload["expiresAt"]))?.payload["expiresAt"];
  const projects = rows.map((r) => ({
    id: r.id,
    title: r.title,
    goes: { source: r.payload["source"] === true, clips: Number(r.payload["clips"]) || 0, project: r.payload["project"] === true },
  }));
  const shown = projects.slice(0, SHOW);
  const key = `retention-${createHash("sha256").update(`${userId}:${day}`).digest("hex").slice(0, 40)}`;
  await svc.email.send(
    {
      to: user.email,
      ...inLocaleOf(user, () =>
        templates.retentionNotice(svc.config.APP_URL, {
          on: formatDay(typeof expiresAt === "string" ? expiresAt : day),
          projects: shown.map((p) => ({ id: p.id, title: p.title, what: whatGoes(p.goes) })),
          hidden: projects.length - shown.length,
          unsubscribeUrl: unsubscribeUrl(svc.config.APP_URL, svc.config.BETTER_AUTH_SECRET, userId, "retention"),
        }),
      ),
    },
    // the same account and day is the same note: a retry, or a later job for the day, is dropped by the provider
    { strict: true, idempotencyKey: key },
  );
  log.info({ projects: projects.length, day }, "retention notice sent");
}

/** `retention.notice` → one note per account and removal day (key `retention:<account>:<day>`). Nothing when email is off. */
export const retentionEmail: EventHandler<"retention.notice"> = {
  async key({ event, db, deps }) {
    if (!deps.email.enabled) return null;
    const [p] = await db.select({ userId: schema.projects.userId }).from(schema.projects).where(eq(schema.projects.id, event.payload.projectId));
    return p ? `retention:${p.userId}:${removalDay(event.payload.expiresAt)}` : null;
  },
  // the sweep emits the account's notices one project at a time: give the batch a minute to land in one job
  delaySeconds: () => 60,
  coalesce: true,
  oneAtATime: true,
  queue: { expireInSeconds: 120 },
  handle: ({ event, key, svc }) => deliverRetentionNotice(svc, key.split(":")[1] ?? "", removalDay(event.payload.expiresAt)),
};
