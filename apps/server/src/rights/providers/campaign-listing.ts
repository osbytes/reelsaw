/**
 * A paid clipping campaign for this video or channel, from the campaign index the daily refresh keeps
 * (rights/campaigns/). Someone is paying people to clip this creator: an invitation, with the campaign's conditions
 * (where to post, the rate). A lookup in our own tables, so it is cheap and needs no cache of its own.
 */
import { formatList, formatMoney } from "@reelsaw/shared";
import type { RightsSignal } from "@reelsaw/shared";
import type { CampaignMatch, RightsProvider } from "../signals.js";

/** The campaign's conditions in one line: where clips go and what they earn. Pure. */
function campaignConditions(c: Pick<CampaignMatch, "platforms" | "payouts">): string | undefined {
  const rates = c.payouts.filter((p) => p.centsPer1kViews !== null);
  const parts = [
    ...(c.platforms.length ? [`post on ${formatList(c.platforms)}`] : []),
    ...rates.map((p) => `${formatMoney(p.centsPer1kViews ?? 0, p.currency)} per 1,000 views on ${p.platform}`),
  ];
  return parts.length ? `${parts.join("; ")} (campaign terms)` : undefined;
}

/** The signal one campaign gives. Pure. */
export function campaignSignal(c: CampaignMatch): Omit<RightsSignal, "provider"> {
  const by = c.organization ? ` by ${c.organization}` : "";
  const what = c.matched === "video" ? "this video" : "this channel";
  const conditions = campaignConditions(c);
  return {
    stance: "allows",
    strength: "listing",
    summary: `A paid clipping campaign${by} on ${c.siteLabel} names ${what}: "${c.title}"`,
    url: c.url,
    campaign: { siteLabel: c.siteLabel, title: c.title, organization: c.organization, platforms: c.platforms, payouts: c.payouts },
    ...(conditions ? { conditions } : {}),
  };
}

export const campaignListing: RightsProvider = {
  id: "campaign-listing",
  applies: (f) => !!f.videoRef || f.channelRefs.length > 0,
  collect: async (f, deps) => {
    const refs = [...(f.videoRef ? [f.videoRef] : []), ...f.channelRefs];
    const found = await deps.campaignsFor(refs);
    return found.map(campaignSignal);
  },
};
