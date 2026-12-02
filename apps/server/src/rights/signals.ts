/**
 * Clip rights: what the source's creator or platform says about clipping their video, collected on a best-effort basis
 * from independent sources ("providers") and stored on the project as `sourceMeta.rights`.
 *
 * It informs, it never decides: nothing here blocks a project, and `unstated` (no source said anything) is not
 * "allowed". Each provider is one small object (providers/); the runner gives each its own deadline and records a
 * provider that failed or timed out as such, so one bad source never loses the others. Design and the providers still
 * to come: docs/specs/clip-rights.md.
 */
import { RIGHTS_STRENGTHS, type RightsReport, type RightsSignal } from "@reelsaw/shared";
import { z } from "zod";
import type { LanguageModel } from "ai";
import type { Logger } from "../log.js";
import { refsFromInfo, type InfoIds } from "./refs.js";

/** Bump when a provider's meaning changes: a stored report of another version is collected again. */
export const RIGHTS_VERSION = 2;

/** What the providers read: the facts ingest stored about the source (sourceMeta) plus its URL. */
export interface SourceFacts extends InfoIds {
  title: string | null;
  uploader: string | null;
  /** yt-dlp's `license`: "Creative Commons Attribution license (reuse allowed)", or null when the site has none */
  license: string | null;
  description: string | null;
  /** refs (refs.ts): this video, and its channel (strongest spelling first) */
  videoRef: string | null;
  channelRefs: string[];
}

const metaSchema = z.looseObject({
  webpage_url: z.string().optional().catch(undefined),
  extractor: z.string().optional().catch(undefined),
  videoId: z.string().optional().catch(undefined),
  title: z.string().optional().catch(undefined),
  uploader: z.string().optional().catch(undefined),
  channel_url: z.string().optional().catch(undefined),
  channel_id: z.string().optional().catch(undefined),
  uploader_id: z.string().optional().catch(undefined),
  license: z.string().optional().catch(undefined),
  description: z.string().optional().catch(undefined),
});

/** The facts out of a project's stored sourceMeta; anything missing or of the wrong type is null. */
export function sourceFacts(meta: unknown, sourceUrl: string | null): SourceFacts {
  const m = metaSchema.safeParse(meta ?? {});
  const d = m.success ? m.data : {};
  const ids: InfoIds = {
    url: d.webpage_url ?? sourceUrl,
    extractor: d.extractor ?? null,
    videoId: d.videoId ?? null,
    channelUrl: d.channel_url ?? null,
    channelId: d.channel_id ?? null,
    uploaderId: d.uploader_id ?? null,
  };
  const refs = refsFromInfo(ids);
  return {
    ...ids,
    title: d.title ?? null,
    uploader: d.uploader ?? null,
    license: d.license ?? null,
    description: d.description ?? null,
    videoRef: refs.video,
    channelRefs: refs.channels,
  };
}

/** A campaign from the index (campaigns/) that names this video or channel. */
export interface CampaignMatch {
  site: string;
  siteLabel: string;
  url: string;
  title: string;
  organization: string | null;
  platforms: string[];
  payouts: { platform: string; centsPer1kViews: number | null; currency: string }[];
  /** which of the source's refs it named: the video itself, or its channel */
  matched: "video" | "channel";
}

/** A creator-level provider's stored answer (creator_rights). */
export interface CreatorEntry {
  signals: unknown[];
  checkedAt: Date;
  expiresAt: Date;
}

/** Where creator-level answers are kept between projects; a fake in tests, creator_rights in the app. */
export interface CreatorCache {
  get: (ref: string, provider: string) => Promise<CreatorEntry | null>;
  put: (ref: string, provider: string, entry: CreatorEntry) => Promise<void>;
}

/** What a provider may use. Kept small so a provider is testable with plain fakes. */
export interface ProviderDeps {
  languageModel: () => Promise<LanguageModel>;
  log: Logger;
  /** active campaigns in the index that name any of these refs */
  campaignsFor: (refs: string[]) => Promise<CampaignMatch[]>;
  /** a channel page's own text (its About description), or null when the site gives none */
  channelText: (channelUrl: string, signal: AbortSignal) => Promise<string | null>;
  creatorCache: CreatorCache;
}

/**
 * One source of signals. To add one: a file in providers/ exporting this, and a line in `RIGHTS_PROVIDERS`. `collect`
 * honours `signal` (the runner's deadline), returns what it found (none is a fine answer) and throws when it could not
 * look: the runner records that as `failed` and goes on.
 */
export interface RightsProvider {
  id: string;
  /**
   * Set for a provider whose answer is about the channel, not the video (its About page): the runner keeps the answer
   * in creator_rights under the channel's first ref for `ttlMs` and reuses it for every project from that channel.
   */
  creator?: { ttlMs: number };
  /** it calls the language model: its deadline is the model's (`modelTimeoutMs`), which covers loading a self-hosted one */
  usesModel?: boolean;
  /** cheap, no I/O: whether this provider has anything to read for this source */
  applies: (facts: SourceFacts) => boolean;
  collect: (facts: SourceFacts, deps: ProviderDeps, signal: AbortSignal) => Promise<Omit<RightsSignal, "provider">[]>;
}

/**
 * The one verdict from all signals. Disagreement is `mixed`, never resolved by strength: a CC licence beside "no
 * reuploads" in the description is a question for the person, not for us. Pure.
 */
export function summarize(signals: readonly Pick<RightsSignal, "stance">[]): RightsReport["verdict"] {
  const allows = signals.some((s) => s.stance === "allows");
  const forbids = signals.some((s) => s.stance === "forbids");
  if (allows && forbids) return "mixed";
  if (forbids) return "forbids";
  if (allows) return "allows";
  return "unstated";
}

/** Strongest first, then the provider's order. Pure. */
export function rankSignals<S extends Pick<RightsSignal, "strength">>(signals: readonly S[]): S[] {
  return [...signals].sort((a, b) => RIGHTS_STRENGTHS.indexOf(a.strength) - RIGHTS_STRENGTHS.indexOf(b.strength));
}
