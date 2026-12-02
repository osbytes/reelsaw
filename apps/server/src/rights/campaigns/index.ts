/** Every campaign marketplace the daily refresh reads. Adding one is a file in this folder and a line here. */
import { contentRewards } from "./content-rewards.js";
import type { CampaignSite } from "./site.js";

export const CAMPAIGN_SITES: readonly CampaignSite[] = [contentRewards];
