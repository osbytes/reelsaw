/**
 * The providers' dependencies in the app: the campaign index and the creator cache in Postgres, channel pages
 * through yt-dlp (with the download proxies, when set). Tests pass fakes of the same `ProviderDeps`.
 */
import { and, eq, inArray, isNull, sql } from "drizzle-orm";
import { z } from "zod";
import { schema } from "../db/index.js";
import type { Logger } from "../log.js";
import type { Services } from "../services.js";
import { CAMPAIGN_SITES } from "./campaigns/index.js";
import type { CampaignMatch, ProviderDeps } from "./signals.js";

/** refs looked up at once; a source has a video and a few channel spellings */
const MAX_REFS = 20;

const channelInfoSchema = z.looseObject({ description: z.string().nullish() });

export function providerDeps(svc: Pick<Services, "ai" | "database" | "media">, log: Logger): ProviderDeps {
  const db = svc.database.db;
  const labels = new Map(CAMPAIGN_SITES.map((s) => [s.id, s.label]));
  return {
    languageModel: () => svc.ai.languageModel(),
    log,
    campaignsFor: async (refs) => {
      const wanted = refs.slice(0, MAX_REFS);
      if (!wanted.length) return [];
      const rows = await db
        .select({
          id: schema.rightsCampaigns.id,
          site: schema.rightsCampaigns.site,
          url: schema.rightsCampaigns.url,
          title: schema.rightsCampaigns.title,
          organization: schema.rightsCampaigns.organization,
          platforms: schema.rightsCampaigns.platforms,
          payouts: schema.rightsCampaigns.payouts,
          ref: schema.rightsCampaignRefs.ref,
        })
        .from(schema.rightsCampaignRefs)
        .innerJoin(schema.rightsCampaigns, eq(schema.rightsCampaigns.id, schema.rightsCampaignRefs.campaignId))
        .where(and(inArray(schema.rightsCampaignRefs.ref, wanted), eq(schema.rightsCampaigns.status, "active"), isNull(schema.rightsCampaigns.endedAt)))
        .orderBy(schema.rightsCampaigns.id)
        .limit(50);
      // one campaign naming the video and the channel is one match, as the video
      const byId = new Map<string, CampaignMatch>();
      for (const r of rows) {
        const matched = r.ref.includes(":video:") ? "video" : "channel";
        const had = byId.get(r.id);
        if (had && (had.matched === "video" || matched === "channel")) continue;
        byId.set(r.id, {
          site: r.site,
          siteLabel: labels.get(r.site) ?? r.site,
          url: r.url,
          title: r.title,
          organization: r.organization,
          platforms: r.platforms,
          payouts: r.payouts,
          matched,
        });
      }
      return [...byId.values()];
    },
    channelText: async (channelUrl, signal) => {
      // the channel's own metadata only: `--playlist-items 0` lists no videos
      const { stdout } = await svc.media.ytdlp(
        ["--no-warnings", "--flat-playlist", "--playlist-items", "0", "--dump-single-json", "--no-download", "--", channelUrl],
        { signal, download: "none" },
      );
      const line = stdout
        .split("\n")
        .reverse()
        .find((l) => l.trim().startsWith("{"));
      if (!line) return null;
      const info = channelInfoSchema.safeParse(JSON.parse(line));
      return info.success ? (info.data.description ?? null) : null;
    },
    creatorCache: {
      get: async (ref, provider) => {
        const [row] = await db
          .select({ signals: schema.creatorRights.signals, checkedAt: schema.creatorRights.checkedAt, expiresAt: schema.creatorRights.expiresAt })
          .from(schema.creatorRights)
          .where(and(eq(schema.creatorRights.ref, ref), eq(schema.creatorRights.provider, provider)));
        return row ?? null;
      },
      put: async (ref, provider, entry) => {
        await db
          .insert(schema.creatorRights)
          .values({ ref, provider, signals: entry.signals, checkedAt: entry.checkedAt, expiresAt: entry.expiresAt })
          .onConflictDoUpdate({
            target: [schema.creatorRights.ref, schema.creatorRights.provider],
            set: { signals: entry.signals, checkedAt: entry.checkedAt, expiresAt: entry.expiresAt },
            // two projects from one channel at once: the newer look wins, an older one never overwrites it
            setWhere: sql`${schema.creatorRights.checkedAt} <= excluded.checked_at`,
          });
      },
    },
  };
}
