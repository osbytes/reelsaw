/** Every social provider, by platform (docs/SOCIAL.md). An instance offers the ones whose developer app is configured. */
import type { SocialPlatform } from "@reelsaw/shared";
import { facebook } from "./facebook.js";
import { instagram } from "./instagram.js";
import { linkedin } from "./linkedin.js";
import { threads } from "./threads.js";
import { tiktok } from "./tiktok.js";
import type { ProviderConfig, SocialProvider } from "./types.js";
import { x } from "./x.js";
import { youtube } from "./youtube.js";

const PROVIDERS: Record<SocialPlatform, SocialProvider> = { youtube, tiktok, instagram, facebook, x, linkedin, threads };

export const providerFor = (platform: SocialPlatform): SocialProvider => PROVIDERS[platform];

export const configuredPlatforms = (config: ProviderConfig): SocialPlatform[] =>
  Object.values(PROVIDERS)
    .filter((p) => p.configured(config))
    .map((p) => p.platform);
