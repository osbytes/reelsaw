/**
 * The words of a post, shaped for one platform (pure): the clip's title, caption and hashtags as defaults, the
 * platform's limit kept by shortening the text before dropping hashtags, and its own rules (YouTube's angle brackets,
 * X's weighted length, LinkedIn's escaped "little text", one topic tag on Threads).
 */
import { SOCIAL_PLATFORM_FACTS, truncate, type SocialPlatform } from "@reelsaw/shared";
import { uniqBy } from "lodash-es";
import type { PostText } from "./providers/types.js";

interface PostWords {
  title: string;
  description: string;
  hashtags: string[];
}

/** `#Big Tips` / `big_tips` → `BigTips` / `big_tips`: what a platform links as one tag; empty ones and repeats dropped. */
export function cleanHashtags(tags: readonly string[]): string[] {
  const cleaned = tags.map((t) => t.replace(/^#+/, "").replace(/[^\p{L}\p{N}_]+/gu, "")).filter(Boolean);
  return uniqBy(cleaned, (t) => t.toLowerCase());
}

/**
 * X counts most scripts' characters as 2 and Latin ones as 1 (twitter-text's weighting): what fits in 280. Emoji and
 * CJK count 2; links are not shortened here (a clip post carries none).
 */
export function xLength(s: string): number {
  let n = 0;
  for (const ch of s) {
    const c = ch.codePointAt(0) ?? 0;
    n += c <= 4351 || (c >= 8192 && c <= 8205) || (c >= 8208 && c <= 8223) || (c >= 8242 && c <= 8247) ? 1 : 2;
  }
  return n;
}
const chars = (s: string) => [...s].length;

/** LinkedIn's "little text": these characters are markup and must be escaped in post commentary. */
const escapeLittleText = (s: string) => s.replace(/[\\|{}@[\]()<>#*_~]/g, (c) => `\\${c}`);

/** Body then tags within `max` (as `len` counts): the body is shortened first; tags go only when they alone do not fit. */
function fit(body: string, tags: string[], max: number, len: (s: string) => number, sep = "\n\n"): string {
  let kept = [...tags];
  const join = (b: string, t: string[]) => [b, t.join(" ")].filter(Boolean).join(sep);
  while (kept.length && len(kept.join(" ")) > max / 2) kept = kept.slice(0, -1);
  const whole = join(body, kept);
  if (len(whole) <= max) return whole;
  const room = max - (kept.length ? len(sep) + len(kept.join(" ")) : 0);
  let cut = [...body];
  while (cut.length && len(`${cut.join("").trimEnd()}…`) > room) cut = cut.slice(0, -1);
  return join(cut.length ? `${cut.join("").trimEnd()}…` : "", kept);
}

export function composePost(platform: SocialPlatform, w: PostWords): PostText {
  const facts = SOCIAL_PLATFORM_FACTS[platform];
  const tags = cleanHashtags(w.hashtags);
  const title = w.title.trim();
  const description = w.description.trim();
  switch (platform) {
    case "youtube": {
      const strip = (s: string) => s.replace(/[<>]/g, "");
      return {
        title: truncate(strip(title || description || "Short"), facts.titleMax ?? 100),
        text: fit(
          strip(description),
          tags.map((t) => `#${t}`),
          facts.textMax,
          chars,
        ),
      };
    }
    case "linkedin":
      return {
        title: truncate(title, 200),
        text: fit(
          escapeLittleText(description || title),
          tags.map((t) => `{hashtag|\\#|${t}}`),
          facts.textMax,
          chars,
        ),
      };
    case "x":
      return {
        title,
        text: fit(
          description || title,
          tags.map((t) => `#${t}`),
          facts.textMax,
          xLength,
        ),
      };
    case "threads":
      // Threads links one topic tag per post
      return {
        title,
        text: fit(
          description || title,
          tags.slice(0, 1).map((t) => `#${t}`),
          facts.textMax,
          chars,
        ),
      };
    case "instagram":
      // Instagram allows 30 hashtags in a caption
      return {
        title,
        text: fit(
          description || title,
          tags.slice(0, 30).map((t) => `#${t}`),
          facts.textMax,
          chars,
        ),
      };
    case "tiktok":
    case "facebook":
      return {
        title,
        text: fit(
          description || title,
          tags.map((t) => `#${t}`),
          facts.textMax,
          chars,
        ),
      };
  }
}
