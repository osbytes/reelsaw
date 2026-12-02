/**
 * Content Rewards (contentrewards.com), a clipping and UGC campaign marketplace run by Content Rewards Inc. (payouts
 * through Whop).
 *
 * - Listings: `/sitemap.xml` lists every public campaign as `/c/campaigns/<uuid>` with a `lastmod`. Its robots.txt
 *   allows `/c/` and disallows `/api/`, which we never call.
 * - A campaign page is a Next.js page whose React Server Components payload (`self.__next_f.push([1, "…"])` chunks)
 *   carries the page's dehydrated TanStack Query cache; the `["campaigns", "detail", <id>]` entry is the campaign:
 *   name, status, organization, description (the brief: where the source links are, "Content to clip: twitch.tv/…"),
 *   and `configuration.payoutModel`. The brief's references and rules need a login and are not read.
 *
 * This reads a site's internals, not an API, so a layout change makes `read` return null and the refresh says so
 * (a warn with the count), rather than storing a wrong campaign.
 */
import { XMLParser } from "fast-xml-parser";
import { z } from "zod";
import { linksIn } from "../refs.js";
import type { CampaignRecord, CampaignSite } from "./site.js";

const ORIGIN = "https://contentrewards.com";

/** a sitemap's `<urlset><url><loc/><lastmod/></url>…</urlset>`; tag values stay strings, one `<url>` is still a list */
const xmlParser = new XMLParser({ parseTagValue: false, isArray: (name) => name === "url" });
const sitemapSchema = z.object({
  urlset: z.object({
    url: z.array(z.object({ loc: z.string(), lastmod: z.string().optional() }).catch({ loc: "" })).default([]),
  }),
});

/** Every `/c/campaigns/<uuid>` in the sitemap, with its lastmod. Pure. */
export function parseSitemap(xml: string): { externalId: string; url: string; modifiedAt: Date | null }[] {
  const doc = sitemapSchema.safeParse(xmlParser.parse(xml));
  if (!doc.success) return [];
  const out = [];
  for (const { loc, lastmod } of doc.data.urlset.url) {
    const id = /^https:\/\/contentrewards\.com\/c\/campaigns\/([0-9a-f-]{36})\/?$/i.exec(loc.trim())?.[1];
    if (!id) continue;
    const at = lastmod ? new Date(lastmod.trim()) : null;
    out.push({ externalId: id.toLowerCase(), url: loc.trim(), modifiedAt: at && !Number.isNaN(at.getTime()) ? at : null });
  }
  return out;
}

const detailSchema = z.object({
  id: z.string(),
  name: z.string(),
  status: z.string(),
  description: z.string().nullish(),
  organization: z.object({ name: z.string().nullish() }).nullish(),
  configuration: z
    .object({
      payoutModel: z.array(z.object({ platform: z.string(), rate: z.number().nullish() })).nullish(),
    })
    .nullish(),
});

/** The RSC payload a Next.js page streams in `self.__next_f.push([1, "…"])` script chunks, joined. Pure. */
function rscPayload(html: string): string {
  let out = "";
  for (const m of html.matchAll(/self\.__next_f\.push\(\[1,("(?:[^"\\]|\\.)*")\]\)/g)) {
    const lit = m[1];
    if (!lit) continue;
    try {
      out += z.string().parse(JSON.parse(lit));
    } catch {
      // a chunk that is not a plain JSON string literal holds no query data we read; skip it
    }
  }
  return out;
}

/** The JSON object that starts at `from` (string-aware brace matching), or null. Pure. */
function objectAt(text: string, from: number): unknown {
  let depth = 0;
  let inString = false;
  for (let i = from; i < text.length; i++) {
    const c = text[i];
    if (inString) {
      if (c === "\\") i++;
      else if (c === '"') inString = false;
    } else if (c === '"') inString = true;
    else if (c === "{") depth++;
    else if (c === "}" && --depth === 0) {
      try {
        return JSON.parse(text.slice(from, i + 1));
      } catch {
        return null;
      }
    }
  }
  return null;
}

/** RSC escapes a string that starts with "$" as "$$" (a lone "$" starts a reference). Pure. */
const rscText = (s: string) => (s.startsWith("$$") ? s.slice(1) : s);

const queryEntrySchema = z.object({ queryKey: z.array(z.unknown()), state: z.object({ data: z.unknown() }) });

/** The campaign a Content Rewards campaign page shows, or null when the page holds none we can read. Pure. */
export function parseCampaignPage(html: string, externalId: string): CampaignRecord | null {
  const rsc = rscPayload(html);
  for (let i = rsc.indexOf('{"dehydratedAt":'); i >= 0; i = rsc.indexOf('{"dehydratedAt":', i + 1)) {
    const entry = queryEntrySchema.safeParse(objectAt(rsc, i));
    if (!entry.success) continue;
    const [kind, view, id] = entry.data.queryKey;
    if (kind !== "campaigns" || view !== "detail" || id !== externalId) continue;
    const d = detailSchema.safeParse(entry.data.state.data);
    if (!d.success) return null;
    const payouts = (d.data.configuration?.payoutModel ?? []).map((p) => ({ platform: p.platform, centsPer1kViews: p.rate ?? null, currency: "USD" }));
    return {
      title: rscText(d.data.name),
      organization: d.data.organization?.name ? rscText(d.data.organization.name) : null,
      status: d.data.status,
      platforms: [...new Set(payouts.map((p) => p.platform))],
      payouts,
      links: linksIn(rscText(d.data.description ?? "")),
    };
  }
  return null;
}

export const contentRewards: CampaignSite = {
  id: "content-rewards",
  label: "Content Rewards",
  list: async (fetchText, signal) => parseSitemap(await fetchText(`${ORIGIN}/sitemap.xml`, signal)),
  read: async (listing, fetchText, signal) => parseCampaignPage(await fetchText(listing.url, signal), listing.externalId),
};
