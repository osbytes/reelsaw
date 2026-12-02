/**
 * A marketplace that lists paid clipping campaigns. To add one: a file beside content-rewards.ts exporting this, and a
 * line in `CAMPAIGN_SITES` (index.ts). The daily refresh (refresh.ts) does the rest: it asks for the listings, reads
 * the ones that changed, stores each with the channels and videos it names, and ends the ones that vanished.
 */

export interface CampaignListing {
  /** the site's own id for the campaign */
  externalId: string;
  url: string;
  /** when the site says the listing last changed; null = unknown, read every time */
  modifiedAt: Date | null;
}

export interface CampaignRecord {
  title: string;
  organization: string | null;
  /** the site's status word; only "active" counts as an invitation */
  status: string;
  platforms: string[];
  payouts: { platform: string; centsPer1kViews: number | null; currency: string }[];
  /** the links in the brief: the refresh turns them into the channels and videos the campaign names (rights/refs.ts) */
  links: string[];
}

/** Fetch a page as text; injected so tests and the refresh share one polite fetch. */
export type FetchText = (url: string, signal: AbortSignal) => Promise<string>;

export interface CampaignSite {
  /** stored as rights_campaigns.site and the prefix of its ids */
  id: string;
  /** a person reads it: "Content Rewards" */
  label: string;
  /** every campaign the site lists publicly now */
  list: (fetchText: FetchText, signal: AbortSignal) => Promise<CampaignListing[]>;
  /** one campaign's page, or null when it holds no campaign we can read (removed, private, a layout we do not know) */
  read: (listing: CampaignListing, fetchText: FetchText, signal: AbortSignal) => Promise<CampaignRecord | null>;
}
