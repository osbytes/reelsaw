/**
 * The daily refresh of the campaign index: for each site in `CAMPAIGN_SITES`, list its public campaigns, read the
 * ones that are new or changed since the last run (newest first, a bounded number per run, one page a second), store
 * each with the channels and videos it names, and end the ones the site no longer lists. Then purge what is old:
 * campaigns ended long ago and creator-rights entries well past their expiry.
 *
 * Best effort: a page that fails or that we cannot parse is counted and skipped; the next run tries it again because
 * its stored modified time did not move. Behind CLIP_RIGHTS_CAMPAIGNS_ENABLED (off by default).
 */
import { setTimeout as sleep } from "node:timers/promises";
import { and, eq, inArray, isNull, lt, sql } from "drizzle-orm";
import { chunk } from "lodash-es";
import { schema, type Db } from "../../db/index.js";
import type { Logger } from "../../log.js";
import type { Services } from "../../services.js";
import { CAMPAIGN_SITES } from "./index.js";
import { linkResolver, type ResolveLinks } from "./resolve.js";
import type { CampaignListing, CampaignSite, FetchText } from "./site.js";

const RIGHTS_CAMPAIGNS_QUEUE = "rights.campaigns";
const CRON = "23 5 * * *";
/** pages read per site per run: a first run catches up over a few days instead of one long burst */
const MAX_READS = 400;
/** between page reads on one site */
const POLITE_DELAY_MS = 1000;
/** an ended campaign is kept this long, then purged */
const ENDED_KEEP_DAYS = 180;
/** a creator-rights entry this long past its expiry is purged (a fresh one replaces it on the next project anyway) */
const CREATOR_KEEP_DAYS = 30;
const PURGE_BATCH = 500;

/** The listings worth reading now: new, changed, or of unknown age; newest first, at most `max`. Pure. */
export function listingsToRead(listings: readonly CampaignListing[], known: ReadonlyMap<string, Date | null>, max: number): CampaignListing[] {
  return listings
    .filter((l) => {
      if (!known.has(l.externalId)) return true;
      const stored = known.get(l.externalId) ?? null;
      return !l.modifiedAt || !stored || l.modifiedAt.getTime() > stored.getTime();
    })
    .sort((a, b) => (b.modifiedAt?.getTime() ?? 0) - (a.modifiedAt?.getTime() ?? 0))
    .slice(0, max);
}

interface RefreshResult {
  listed: number;
  read: number;
  stored: number;
  unreadable: number;
  failed: number;
  ended: number;
}

export async function refreshSite(
  db: Db,
  site: CampaignSite,
  fetchText: FetchText,
  resolve: ResolveLinks,
  log: Logger,
  opts: { now: Date; signal: AbortSignal; maxReads?: number; delayMs?: number },
): Promise<RefreshResult> {
  const listings = [...new Map((await site.list(fetchText, opts.signal)).map((l) => [l.externalId, l])).values()];
  // one site's listing is the size of its public catalogue (hundreds to a few thousand), read whole once a day
  const knownRows = await db
    .select({ id: schema.rightsCampaigns.id, modifiedAt: schema.rightsCampaigns.sourceModifiedAt })
    .from(schema.rightsCampaigns)
    .where(eq(schema.rightsCampaigns.site, site.id));
  const prefix = `${site.id}:`;
  const known = new Map(knownRows.map((r) => [r.id.slice(prefix.length), r.modifiedAt]));
  const toRead = listingsToRead(listings, known, opts.maxReads ?? MAX_READS);
  const result: RefreshResult = { listed: listings.length, read: 0, stored: 0, unreadable: 0, failed: 0, ended: 0 };

  for (const listing of toRead) {
    if (result.read > 0) await sleep(opts.delayMs ?? POLITE_DELAY_MS, undefined, { signal: opts.signal });
    result.read++;
    const id = `${prefix}${listing.externalId}`;
    try {
      const rec = await site.read(listing, fetchText, opts.signal);
      if (!rec) {
        result.unreadable++;
        log.debug({ site: site.id, url: listing.url }, "campaign page not readable");
        continue;
      }
      const refs = await resolve(rec.links, opts.signal);
      await db.transaction(async (tx) => {
        const row = {
          site: site.id,
          url: listing.url,
          title: rec.title,
          organization: rec.organization,
          status: rec.status,
          platforms: rec.platforms,
          payouts: rec.payouts,
          sourceModifiedAt: listing.modifiedAt,
          lastSeenAt: opts.now,
          endedAt: null,
        };
        await tx
          .insert(schema.rightsCampaigns)
          .values({ id, ...row, firstSeenAt: opts.now })
          .onConflictDoUpdate({ target: schema.rightsCampaigns.id, set: row });
        await tx.delete(schema.rightsCampaignRefs).where(eq(schema.rightsCampaignRefs.campaignId, id));
        if (refs.length) await tx.insert(schema.rightsCampaignRefs).values(refs.map((ref) => ({ campaignId: id, ref })));
      });
      result.stored++;
    } catch (err) {
      opts.signal.throwIfAborted();
      // best effort: the stored modified time did not move, so the next run reads it again
      result.failed++;
      log.warn({ err, site: site.id, url: listing.url }, "campaign page failed");
    }
  }

  // still listed: seen now (and back, if it had ended); no longer listed: ended
  for (const ids of chunk(
    listings.map((l) => `${prefix}${l.externalId}`),
    1000,
  ))
    await db.update(schema.rightsCampaigns).set({ lastSeenAt: opts.now, endedAt: null }).where(inArray(schema.rightsCampaigns.id, ids));
  const ended = await db
    .update(schema.rightsCampaigns)
    .set({ endedAt: opts.now })
    .where(and(eq(schema.rightsCampaigns.site, site.id), isNull(schema.rightsCampaigns.endedAt), lt(schema.rightsCampaigns.lastSeenAt, opts.now)))
    .returning({ id: schema.rightsCampaigns.id });
  result.ended = ended.length;
  return result;
}

/** Old rows out, a bounded batch per table per run. */
export async function purgeRights(db: Db, now: Date): Promise<{ campaigns: number; creators: number; links: number }> {
  const endedBefore = new Date(now.getTime() - ENDED_KEEP_DAYS * 86_400_000);
  const expiredBefore = new Date(now.getTime() - CREATOR_KEEP_DAYS * 86_400_000);
  const campaigns = await db
    .delete(schema.rightsCampaigns)
    .where(
      inArray(
        schema.rightsCampaigns.id,
        db
          .select({ id: schema.rightsCampaigns.id })
          .from(schema.rightsCampaigns)
          .where(lt(schema.rightsCampaigns.endedAt, endedBefore))
          .orderBy(schema.rightsCampaigns.endedAt)
          .limit(PURGE_BATCH),
      ),
    )
    .returning({ id: schema.rightsCampaigns.id });
  const creators = await db.execute<{ ref: string }>(
    sql`delete from creator_rights where (ref, provider) in (select ref, provider from creator_rights where expires_at < ${expiredBefore} order by expires_at limit ${PURGE_BATCH}) returning ref`,
  );
  const links = await db.execute<{ url: string }>(
    sql`delete from rights_url_refs where url in (select url from rights_url_refs where expires_at < ${now} order by expires_at limit ${PURGE_BATCH}) returning url`,
  );
  return { campaigns: campaigns.length, creators: creators.rows.length, links: links.rows.length };
}

/** One polite GET: our user agent, a deadline, and a failure for anything but 2xx. */
const fetchText: FetchText = async (url, signal) => {
  const res = await fetch(url, {
    headers: { "user-agent": "Reelsaw (+https://reelsaw.com; clip-rights campaign index)", accept: "text/html,application/xml" },
    signal: AbortSignal.any([signal, AbortSignal.timeout(20_000)]),
  });
  if (!res.ok) throw new Error(`${url}: HTTP ${res.status}`);
  return res.text();
};

/** The daily refresh: its queue, its worker and its schedule (worker processes only). */
export async function startRightsWorker(svc: Services): Promise<void> {
  const { boss } = svc.queue;
  const log = svc.log.child({ module: "rights" });
  await boss.createQueue(RIGHTS_CAMPAIGNS_QUEUE, {
    policy: "exclusive",
    retryLimit: 1,
    retryDelay: 1800,
    expireInSeconds: 3600,
    deleteAfterSeconds: 7 * 24 * 3600,
  });
  await boss.work(RIGHTS_CAMPAIGNS_QUEUE, { pollingIntervalSeconds: 60 }, async ([job]) => {
    if (!job) return;
    const now = new Date();
    const db = svc.database.db;
    if (svc.settings.get().CLIP_RIGHTS_CAMPAIGNS_ENABLED) {
      const resolve = linkResolver(svc, db, log);
      for (const site of CAMPAIGN_SITES) {
        try {
          const r = await refreshSite(db, site, fetchText, resolve, log, { now, signal: job.signal });
          // a site that changed its layout shows as many unreadable pages: worth a look, not a failed job
          log[r.unreadable > r.stored && r.read > 10 ? "warn" : "info"]({ site: site.id, ...r }, "campaign index refreshed");
        } catch (err) {
          job.signal.throwIfAborted();
          log.warn({ err, site: site.id }, "campaign index refresh failed");
        }
      }
    }
    const purged = await purgeRights(db, now);
    if (purged.campaigns || purged.creators || purged.links) log.info(purged, "old clip-rights rows purged");
  });
  await boss.schedule(RIGHTS_CAMPAIGNS_QUEUE, CRON, {}, { tz: "UTC" });
}
