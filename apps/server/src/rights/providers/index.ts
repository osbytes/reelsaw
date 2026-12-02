/**
 * Every rights provider, in report order. Adding a source is a file beside these and a line here; the runner, storage,
 * the verdict and every surface that shows the report need no change.
 */
import type { RightsProvider } from "../signals.js";
import { campaignListing } from "./campaign-listing.js";
import { channelAbout } from "./channel-about.js";
import { creatorStatement } from "./creator-statement.js";
import { platformLicense } from "./platform-license.js";

export const RIGHTS_PROVIDERS: readonly RightsProvider[] = [platformLicense, creatorStatement, channelAbout, campaignListing];
