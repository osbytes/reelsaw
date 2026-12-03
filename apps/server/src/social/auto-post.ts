/**
 * "Post new clips automatically" (projects.settings.autoPost, docs/SOCIAL.md): when a clip of such a project finishes
 * rendering, it is posted to the chosen accounts with its own title, caption and hashtags. A clip is auto-posted to an
 * account once (social_posts_auto_idx), so its re-renders are not posted again; a person posts those by hand.
 */
import { eq } from "drizzle-orm";
import { schema } from "../db/index.js";
import type { EventHandler } from "../event-handlers.js";
import { AppError } from "../i18n.js";
import { postClip, usableAccountIds } from "./posts.js";

export const autoPost: EventHandler<"clip.done"> = {
  async key({ event, db }) {
    const [p] = await db.select({ settings: schema.projects.settings }).from(schema.projects).where(eq(schema.projects.id, event.payload.projectId));
    return p?.settings.autoPost?.accountIds.length ? `autopost:${event.payload.clipId}` : null;
  },
  // one run per clip at a time; a second clip.done while one waits (a quick re-render) adds nothing
  coalesce: true,
  oneAtATime: true,
  async handle({ event, svc }) {
    const log = svc.log.child({ module: "social", projectId: event.payload.projectId, clipId: event.payload.clipId });
    const [p] = await svc.database.db
      .select({ userId: schema.projects.userId, settings: schema.projects.settings, deletedAt: schema.projects.deletedAt })
      .from(schema.projects)
      .where(eq(schema.projects.id, event.payload.projectId));
    const auto = p?.settings.autoPost;
    if (!p || p.deletedAt || !auto) return;
    const ids = await usableAccountIds(svc, p.userId, auto.accountIds);
    const skipped = auto.accountIds.filter((id) => !ids.includes(id));
    if (skipped.length) log.warn({ accountIds: skipped }, "auto-post skips accounts that are gone or need reconnecting");
    // one account at a time, so one that refuses (a clip too long for X) does not hold back the others
    for (const accountId of ids) {
      try {
        await postClip(svc, p.userId, { clipId: event.payload.clipId, accountIds: [accountId], privacy: auto.privacy, origin: "auto" });
      } catch (err) {
        if (!(err instanceof AppError)) throw err;
        log.warn({ accountId, reason: err.message }, "auto-post skipped an account");
      }
    }
  },
};
