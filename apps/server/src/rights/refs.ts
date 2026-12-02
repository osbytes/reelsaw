/**
 * Refs: one spelling for "this channel" and "this video" across sites, so a link in a campaign brief and the source of
 * a project meet in one indexed column: `<site>:video:<id>`, `<site>:channel:<id>`, `<site>:handle:@name`.
 *
 * Both sides come from yt-dlp's answer about a URL (`refsFromInfo`): the project's source at ingest, and each link in a
 * brief when the campaign index is refreshed (campaigns/resolve.ts). yt-dlp knows ~1,800 sites and asks each for its
 * canonical ids, so a `/c/Name` or `@handle` link and the channel's `UC…` id meet, and a new site needs no code here.
 * `refsFromUrl` reads the few URL shapes whose ids are in the URL itself; it is the fallback when yt-dlp cannot
 * answer (a Twitch channel that is offline, a rate limit). Lower-cased where the site ignores case (handles, logins),
 * kept where it does not (YouTube ids). Pure.
 */
import { getDomainWithoutSuffix } from "tldts";

/** The site a URL is on, by its registrable domain: "youtube" for m.youtube.com and youtu.be, "twitch" for clips.twitch.tv. */
export function siteOf(raw: string | null): string | null {
  if (!raw) return null;
  let host: string;
  try {
    host = new URL(raw).hostname.toLowerCase();
  } catch {
    return null;
  }
  if (host === "youtu.be") return "youtube";
  return getDomainWithoutSuffix(host) || null;
}

/** The refs a URL names by its shape alone: a channel, a video, or nothing we recognise. */
export function refsFromUrl(raw: string): string[] {
  let u: URL;
  try {
    u = new URL(raw.trim());
  } catch {
    return [];
  }
  const host = u.hostname.toLowerCase().replace(/^(www|m|music)\./, "");
  const parts = u.pathname.split("/").filter(Boolean);
  const [a, b] = parts;
  if (host === "youtube.com" || host === "youtu.be") {
    if (host === "youtu.be") return a ? [`youtube:video:${a}`] : [];
    const v = u.searchParams.get("v");
    if (a === "watch" && v) return [`youtube:video:${v}`];
    if ((a === "shorts" || a === "live" || a === "embed") && b) return [`youtube:video:${b}`];
    if (a === "channel" && b?.startsWith("UC")) return [`youtube:channel:${b}`];
    if (a?.startsWith("@")) return [`youtube:handle:${a.toLowerCase()}`];
    return [];
  }
  if (host === "twitch.tv") {
    if (a === "videos" && b) return [`twitch:video:${b}`];
    // a site page ("directory", "search") becomes a ref no channel has: it never matches, so it needs no list
    if (a) return [`twitch:channel:${a.toLowerCase()}`, ...(b === "video" && parts[2] ? [`twitch:video:${parts[2]}`] : [])];
    return [];
  }
  if (host === "kick.com") return a ? [`kick:channel:${a.toLowerCase()}`] : [];
  if (host === "tiktok.com") return a?.startsWith("@") ? [`tiktok:handle:${a.toLowerCase()}`] : [];
  return [];
}

/** Every http(s) link in free text (a campaign brief), trailing punctuation off, deduplicated. Pure. */
export function linksIn(text: string): string[] {
  const urls = text.match(/https?:\/\/[^\s"'<>)\]]+/g) ?? [];
  return [...new Set(urls.map((u) => u.replace(/[.,;:!?]+$/, "")))];
}

/** What yt-dlp says about a URL that names its video and channel (a source's sourceMeta, or a brief link's lookup). */
export interface InfoIds {
  /** the canonical page (`webpage_url`), else the URL asked about */
  url: string | null;
  extractor: string | null;
  /** "playlist" for a channel or list page; anything else is one video */
  type?: string | null;
  /** the video's id, or the channel's for a channel page */
  videoId: string | null;
  channelUrl: string | null;
  channelId: string | null;
  uploaderId: string | null;
}

/** The refs yt-dlp's answer names: the video (when it is one), then the channel, id before handle. Pure. */
export function refsFromInfo(s: InfoIds): { video: string | null; channels: string[] } {
  const site = siteOf(s.url) ?? siteOf(s.channelUrl) ?? ((s.extractor ?? "").toLowerCase().match(/^[a-z0-9]+/)?.[0] || null);
  if (!site) return { video: null, channels: [] };
  const page = s.type === "playlist";
  const video = !page && s.videoId ? `${site}:video:${s.videoId}` : null;
  const channels = new Set<string>();
  const channelId = s.channelId ?? (page && site === "youtube" ? s.videoId : null);
  if (channelId && (site !== "youtube" || channelId.startsWith("UC"))) channels.add(`${site}:channel:${channelId}`);
  for (const r of [...(s.channelUrl ? refsFromUrl(s.channelUrl) : []), ...(s.url ? refsFromUrl(s.url) : [])]) if (!r.includes(":video:")) channels.add(r);
  if (s.uploaderId) {
    const id = s.uploaderId.toLowerCase();
    if (id.startsWith("@")) channels.add(`${site}:handle:${id}`);
    // Twitch logins and Kick slugs are the channel's own name, the spelling a channel URL gives
    else if (site === "twitch" || site === "kick") channels.add(`${site}:channel:${id}`);
    else channels.add(`${site}:uploader:${id}`);
  }
  return { video, channels: [...channels] };
}
