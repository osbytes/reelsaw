/**
 * A campaign brief's links → the channels and videos they name, through yt-dlp: it knows ~1,800 sites and asks each
 * for its canonical ids, so `youtube.com/@name`, `/c/Name` and `/channel/UC…` all reach the channel's `UC…` id, the
 * spelling ingest stores for a project's source (refs.ts). The URL-shape refs are always kept beside it, and are all
 * there is when yt-dlp cannot answer. yt-dlp's generic extractor is off: a link to an arbitrary page is not fetched.
 *
 * Each link's answer is kept a month in rights_url_refs (a site yt-dlp does not support too), so a campaign whose page
 * changes daily costs no new lookups.
 */
import { and, eq, gt } from "drizzle-orm";
import { z } from "zod";
import { schema, type Db } from "../../db/index.js";
import type { Logger } from "../../log.js";
import type { Services } from "../../services.js";
import { refsFromInfo, refsFromUrl } from "../refs.js";

/** links looked up per campaign: a brief names its creator in the first few; the rest are rules and examples */
const MAX_LINKS = 10;
const KEEP_MS = 30 * 86_400_000;
const LOOKUP_TIMEOUT_MS = 30_000;

const infoSchema = z.looseObject({
  _type: z.string().nullish(),
  id: z.string().nullish(),
  extractor_key: z.string().nullish(),
  webpage_url: z.string().nullish(),
  channel_url: z.string().nullish(),
  channel_id: z.string().nullish(),
  uploader_id: z.string().nullish(),
});

/** The refs in yt-dlp's `--dump-single-json` output for `link`, or null when it holds none. Pure. */
export function refsFromLookup(stdout: string, link: string): string[] | null {
  const line = stdout
    .split("\n")
    .reverse()
    .find((l) => l.trim().startsWith("{"));
  if (!line) return null;
  let json: unknown;
  try {
    json = JSON.parse(line);
  } catch {
    return null;
  }
  const info = infoSchema.safeParse(json);
  if (!info.success) return null;
  const d = info.data;
  const refs = refsFromInfo({
    url: d.webpage_url ?? link,
    extractor: d.extractor_key ?? null,
    type: d._type ?? null,
    videoId: d.id ?? null,
    channelUrl: d.channel_url ?? null,
    channelId: d.channel_id ?? null,
    uploaderId: d.uploader_id ?? null,
  });
  return [...(refs.video ? [refs.video] : []), ...refs.channels];
}

export type ResolveLinks = (links: readonly string[], signal: AbortSignal) => Promise<string[]>;

export function linkResolver(svc: Pick<Services, "media">, db: Db, log: Logger, now: () => Date = () => new Date()): ResolveLinks {
  const lookup = async (link: string, signal: AbortSignal): Promise<string[] | null> => {
    const [hit] = await db
      .select({ refs: schema.rightsUrlRefs.refs })
      .from(schema.rightsUrlRefs)
      .where(and(eq(schema.rightsUrlRefs.url, link), gt(schema.rightsUrlRefs.expiresAt, now())));
    if (hit) return hit.refs;
    let refs: string[];
    try {
      const { stdout } = await svc.media.ytdlp(
        ["--no-warnings", "--ies", "default,-generic", "--flat-playlist", "--playlist-items", "0", "--dump-single-json", "--no-download", "--", link],
        { signal: AbortSignal.any([signal, AbortSignal.timeout(LOOKUP_TIMEOUT_MS)]), download: "none" },
      );
      refs = refsFromLookup(stdout, link) ?? [];
    } catch (err) {
      signal.throwIfAborted();
      // a site yt-dlp has no extractor for is an answer worth keeping; anything else may pass, so ask again next time
      if (!/unsupported url/i.test(String(err))) {
        log.debug({ err, link }, "campaign link lookup failed");
        return null;
      }
      refs = [];
    }
    const at = now();
    const row = { refs, resolvedAt: at, expiresAt: new Date(at.getTime() + KEEP_MS) };
    await db
      .insert(schema.rightsUrlRefs)
      .values({ url: link, ...row })
      .onConflictDoUpdate({ target: schema.rightsUrlRefs.url, set: row });
    return refs;
  };
  return async (links, signal) => {
    const out = new Set<string>();
    for (const link of links.slice(0, MAX_LINKS)) {
      for (const r of refsFromUrl(link)) out.add(r);
      for (const r of (await lookup(link, signal)) ?? []) out.add(r);
    }
    return [...out];
  };
}
