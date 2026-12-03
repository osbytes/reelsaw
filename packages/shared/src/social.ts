/**
 * Posting rendered clips to social platforms (docs/SOCIAL.md): the platforms, what each accepts, and the input shape
 * the web app, the tRPC procedures, the `post_clip` MCP tool and `reelsaw social` share. The server owns the
 * providers (apps/server/src/social); this file only holds the facts every surface shows or validates against.
 */
import { z } from "zod";

/** Every platform Reelsaw knows. Which ones an instance offers depends on its configured developer apps. */
export const SOCIAL_PLATFORMS = ["youtube", "tiktok", "instagram", "facebook", "x", "linkedin", "threads"] as const;
export type SocialPlatform = (typeof SOCIAL_PLATFORMS)[number];
export const socialPlatformSchema = z.enum(SOCIAL_PLATFORMS);

/**
 * Who sees a post. Each platform maps these to its own words and offers the ones it can honour (`privacy` below):
 * YouTube public/unlisted/private, TikTok everyone/friends/only me, LinkedIn anyone/connections; the rest post publicly.
 * A post is never made more visible than asked: a privacy the platform lacks is refused (an auto-post records the
 * account as skipped, with the reason).
 */
export const SOCIAL_PRIVACY = ["public", "unlisted", "private"] as const;
export type SocialPrivacy = (typeof SOCIAL_PRIVACY)[number];

/**
 * A post's life: scheduled (waits for its time) → queued (waits for a worker) → posting (uploading, or the platform
 * is processing it) → published, or failed / cancelled. A failed post can be retried; a published one is never posted
 * again by a retry.
 */
export const SOCIAL_POST_STATUSES = ["scheduled", "queued", "posting", "published", "failed", "cancelled"] as const;
export type SocialPostStatus = (typeof SOCIAL_POST_STATUSES)[number];

export interface SocialPlatformFacts {
  label: string;
  /** what a post is called there */
  kind: string;
  /** the privacy values the platform can honour; a post asking for another is refused, never widened */
  privacy: readonly SocialPrivacy[];
  /** a separate title field, and its limit in characters (YouTube) */
  titleMax: number | null;
  /** the post text (description, caption, tweet) limit in characters */
  textMax: number;
  /** longest video the platform accepts through its API, seconds */
  maxDurationSec: number;
}

export const SOCIAL_PLATFORM_FACTS: Record<SocialPlatform, SocialPlatformFacts> = {
  youtube: { label: "YouTube", kind: "Short", privacy: ["public", "unlisted", "private"], titleMax: 100, textMax: 5000, maxDurationSec: 180 },
  tiktok: { label: "TikTok", kind: "video", privacy: ["public", "unlisted", "private"], titleMax: null, textMax: 2200, maxDurationSec: 600 },
  instagram: { label: "Instagram", kind: "Reel", privacy: ["public"], titleMax: null, textMax: 2200, maxDurationSec: 900 },
  facebook: { label: "Facebook", kind: "Reel", privacy: ["public"], titleMax: null, textMax: 2200, maxDurationSec: 90 },
  x: { label: "X", kind: "post", privacy: ["public"], titleMax: null, textMax: 280, maxDurationSec: 140 },
  linkedin: { label: "LinkedIn", kind: "post", privacy: ["public", "unlisted"], titleMax: null, textMax: 3000, maxDurationSec: 900 },
  threads: { label: "Threads", kind: "post", privacy: ["public"], titleMax: null, textMax: 500, maxDurationSec: 300 },
};

/** The words of one post; anything left out comes from the clip (title, caption, hashtags). */
export const socialPostTextSchema = z.object({
  title: z.string().trim().max(200).optional().describe("Title (YouTube) or first line; default: the clip's title"),
  description: z.string().trim().max(5000).optional().describe("Post text; default: the clip's caption"),
  hashtags: z.array(z.string().trim().min(1).max(60)).max(30).optional().describe("Hashtags without #; default: the clip's hashtags"),
});
export type SocialPostText = z.infer<typeof socialPostTextSchema>;

/** Post (or schedule) one clip to one or more connected accounts. */
export const postClipInputSchema = socialPostTextSchema.extend({
  clipId: z.string().min(1).max(100),
  accountIds: z.array(z.string().min(1).max(100)).min(1).max(10).describe("Connected account ids (post_clip action accounts)"),
  privacy: z.enum(SOCIAL_PRIVACY).default("public").describe("public, unlisted or private where the platform has it"),
  at: z.coerce.date().optional().describe("Post at this time (ISO 8601, up to a year ahead); omit to post now"),
});
export type PostClipInput = z.infer<typeof postClipInputSchema>;

/**
 * A project's "post new clips automatically" choice (projects.settings.autoPost): every clip created after it was
 * turned on is posted to these accounts once its first render is done, with its own title, caption and hashtags.
 * Clips that existed before, and re-renders, are not posted. An account whose platform lacks the privacy (Instagram,
 * Facebook, X and Threads only post publicly) is skipped, and the clip's posts say why. null or unset = off.
 */
export const autoPostSettingSchema = z
  .object({
    accountIds: z.array(z.string().min(1).max(100)).min(1).max(10).describe("post_clip account ids"),
    privacy: z.enum(SOCIAL_PRIVACY).default("private").describe("Where the platform has it; else skipped"),
    /** set by the server when auto-post is turned on (stampAutoPost): clips created before it are not posted */
    since: z.string().optional().describe("Server-set"),
  })
  .nullable()
  .optional()
  .describe("Post each new clip once rendered; null = off");
export type AutoPostSetting = z.infer<typeof autoPostSettingSchema>;

/**
 * The auto-post setting to store (pure): `since` is the server's, never the caller's. Turning auto-post on stamps
 * `now`; changing its accounts or privacy while it is on keeps the time it was turned on.
 */
export function stampAutoPost(before: AutoPostSetting, next: AutoPostSetting, now: Date): AutoPostSetting {
  if (!next) return next;
  return { ...next, since: before?.since ?? now.toISOString() };
}
