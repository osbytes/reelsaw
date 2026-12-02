/**
 * Refs: one spelling for "this channel" and "this video" across sites, so a link in a campaign brief and the source of
 * a project meet in one indexed column. `youtube:channel:UC…`, `youtube:handle:@name`, `youtube:video:<id>`,
 * `twitch:channel:<login>`, `twitch:video:<id>`, `kick:channel:<slug>`, `tiktok:handle:@name`. Lower-cased where the
 * site ignores case (handles, logins), kept where it does not (YouTube ids).
 *
 * The hosts are the sites we parse, a closed set; a link anywhere else gives no ref. Pure.
 */

const YT_HOSTS = new Set(["youtube.com", "m.youtube.com", "music.youtube.com", "youtu.be"]);

/** The refs a URL names: a channel, a video, or nothing we recognise. */
export function refsFromUrl(raw: string): string[] {
  let u: URL;
  try {
    u = new URL(raw.trim());
  } catch {
    return [];
  }
  const host = u.hostname.toLowerCase().replace(/^www\./, "");
  const parts = u.pathname.split("/").filter(Boolean);
  const [a, b] = parts;
  if (YT_HOSTS.has(host)) {
    if (host === "youtu.be") return a ? [`youtube:video:${a}`] : [];
    const v = u.searchParams.get("v");
    if (a === "watch" && v) return [`youtube:video:${v}`];
    if ((a === "shorts" || a === "live" || a === "embed") && b) return [`youtube:video:${b}`];
    if (a === "channel" && b?.startsWith("UC")) return [`youtube:channel:${b}`];
    if (a?.startsWith("@")) return [`youtube:handle:${a.toLowerCase()}`];
    return [];
  }
  if (host === "twitch.tv" || host === "m.twitch.tv") {
    if (a === "videos" && b) return [`twitch:video:${b}`];
    // a site page ("directory", "search") becomes a ref no channel has: it never matches, so it needs no list
    if (a) return [`twitch:channel:${a.toLowerCase()}`, ...(b === "video" && parts[2] ? [`twitch:video:${parts[2]}`] : [])];
    return [];
  }
  if (host === "kick.com") return a ? [`kick:channel:${a.toLowerCase()}`] : [];
  if (host === "tiktok.com") return a?.startsWith("@") ? [`tiktok:handle:${a.toLowerCase()}`] : [];
  return [];
}

/** Every ref named by a link in free text (a campaign brief), deduplicated. */
export function refsFromText(text: string): string[] {
  const urls = text.match(/https?:\/\/[^\s"'<>)\]]+/g) ?? [];
  return [...new Set(urls.flatMap((u) => refsFromUrl(u.replace(/[.,;:!?]+$/, ""))))];
}

/** What ingest stored about the source that names its channel and video (sourceMeta). */
export interface SourceIds {
  url: string | null;
  extractor: string | null;
  videoId: string | null;
  channelUrl: string | null;
  channelId: string | null;
  uploaderId: string | null;
}

/** yt-dlp extractor keys → site, for the sites refs cover. */
function siteOf(extractor: string | null): "youtube" | "twitch" | "kick" | "tiktok" | null {
  const e = (extractor ?? "").toLowerCase();
  if (e.startsWith("youtube")) return "youtube";
  if (e.startsWith("twitch")) return "twitch";
  if (e.startsWith("kick")) return "kick";
  if (e.startsWith("tiktok")) return "tiktok";
  return null;
}

/** The source's refs: its video first, then its channel (id before handle). */
export function refsFromSource(s: SourceIds): { video: string | null; channels: string[] } {
  const site = siteOf(s.extractor);
  const video = site === "youtube" || site === "twitch" ? (s.videoId ? `${site}:video:${s.videoId}` : null) : null;
  const channels = new Set<string>();
  if (site === "youtube" && s.channelId?.startsWith("UC")) channels.add(`youtube:channel:${s.channelId}`);
  for (const r of [...(s.channelUrl ? refsFromUrl(s.channelUrl) : []), ...(s.url ? refsFromUrl(s.url) : [])]) if (!r.includes(":video:")) channels.add(r);
  if (s.uploaderId) {
    const id = s.uploaderId.toLowerCase();
    if (site === "youtube" && id.startsWith("@")) channels.add(`youtube:handle:${id}`);
    if (site === "twitch" || site === "kick") channels.add(`${site}:channel:${id}`);
    if (site === "tiktok") channels.add(`tiktok:handle:${id.startsWith("@") ? id : `@${id}`}`);
  }
  return { video, channels: [...channels] };
}
