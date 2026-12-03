/**
 * "Post new clips automatically" (projects.settings.autoPost, docs/SOCIAL.md): a clip created after auto-post was turned
 * on (`autoPost.since`) is posted to the chosen accounts with its own title, caption and hashtags when its first render
 * is done. Clips that existed before are never posted by it, however often they re-render (a new style for every clip
 * re-renders them all), and neither is a re-render of a clip it already posted: a person posts those by hand. A clip is
 * auto-posted to an account at most once (social_posts_auto_idx) as the last guard.
 */
import { and, eq } from "drizzle-orm";
import type { AutoPostSetting } from "@reelsaw/shared";
import { schema } from "../db/index.js";
import type { EventHandler } from "../event-handlers.js";
import { AppError } from "../i18n.js";
import { postClip, usableAccountIds } from "./posts.js";

/**
 * Whether auto-post takes this clip (pure): it must have been created after auto-post was turned on, and not have been
 * auto-posted before (its first finished render after that, not a re-render). No `since` (a setting written before the
 * server stamped it) takes nothing: it cannot tell new clips from old ones.
 */
export function autoPostTakes(auto: AutoPostSetting, clip: { createdAt: Date }, alreadyAutoPosted: boolean): boolean {
  if (!auto?.accountIds.length || !auto.since || alreadyAutoPosted) return false;
  const since = new Date(auto.since);
  return Number.isFinite(since.getTime()) && clip.createdAt.getTime() >= since.getTime();
}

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
    const db = svc.database.db;
    const [p] = await db
      .select({ userId: schema.projects.userId, settings: schema.projects.settings, deletedAt: schema.projects.deletedAt })
      .from(schema.projects)
      .where(eq(schema.projects.id, event.payload.projectId));
    const auto = p?.settings.autoPost;
    if (!p || p.deletedAt || !auto) return;
    const [clip] = await db.select({ createdAt: schema.clips.createdAt }).from(schema.clips).where(eq(schema.clips.id, event.payload.clipId));
    if (!clip) return;
    const [earlier] = await db
      .select({ id: schema.socialPosts.id })
      .from(schema.socialPosts)
      .where(and(eq(schema.socialPosts.clipId, event.payload.clipId), eq(schema.socialPosts.origin, "auto")))
      .limit(1);
    if (!autoPostTakes(auto, clip, !!earlier)) {
      log.debug({ since: auto.since ?? null, clipCreatedAt: clip.createdAt.toISOString(), reRender: !!earlier }, "auto-post leaves this clip");
      return;
    }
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
