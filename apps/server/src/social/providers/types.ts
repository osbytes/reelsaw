/**
 * The interface every social platform implements (docs/SOCIAL.md). Services (accounts.ts, publish.ts) depend on this,
 * never on a platform's API: a provider turns OAuth codes into accounts, refreshes and revokes tokens, and publishes a
 * video, reporting its progress as a checkpoint so a retry resumes instead of posting twice.
 */
import type { SocialPlatform, SocialPrivacy } from "@reelsaw/shared";
import type { Config } from "../../config.js";

export type Fetch = typeof fetch;

/** What a provider may read from the environment: its own developer app, and nothing it could log. */
export type ProviderConfig = Pick<
  Config,
  | "YOUTUBE_CLIENT_ID"
  | "YOUTUBE_CLIENT_SECRET"
  | "TIKTOK_CLIENT_KEY"
  | "TIKTOK_CLIENT_SECRET"
  | "INSTAGRAM_APP_ID"
  | "INSTAGRAM_APP_SECRET"
  | "FACEBOOK_APP_ID"
  | "FACEBOOK_APP_SECRET"
  | "X_CLIENT_ID"
  | "X_CLIENT_SECRET"
  | "LINKEDIN_CLIENT_ID"
  | "LINKEDIN_CLIENT_SECRET"
  | "THREADS_APP_ID"
  | "THREADS_APP_SECRET"
>;

export interface ProviderEnv {
  config: ProviderConfig;
  fetch: Fetch;
  /** <SOCIAL_REDIRECT_BASE_URL or APP_URL>/api/social/callback/<platform> */
  redirectUri: string;
  now: () => Date;
}

export interface TokenSet {
  accessToken: string;
  /** null: the platform gives none (or keeps the one it gave before: `refresh` returns the old one then) */
  refreshToken: string | null;
  expiresAt: Date | null;
  /** the scopes granted, when the platform says */
  scopes: string[] | null;
}

/** An account the person allowed access to. Facebook returns one per Page they picked. */
export interface ConnectedIdentity {
  externalId: string;
  name: string;
  handle: string | null;
  meta: Record<string, string>;
  tokens: TokenSet;
}

/** A stored account as a provider sees it. */
export interface AccountRef {
  externalId: string;
  handle: string | null;
  meta: Record<string, string>;
}

/** The rendered clip: its size, a byte range of it, and (for platforms that fetch by URL) a link to it. */
export interface VideoSource {
  size: number;
  durationSec: number;
  contentType: "video/mp4";
  /** bytes [start, end) */
  read(start: number, end: number): Promise<Uint8Array>;
  /** a share link anyone can fetch for a day (Threads only takes a URL) */
  publicUrl(): Promise<string>;
}

/** The words of the post after defaults, already shaped to the platform's limits (social/text.ts). */
export interface PostText {
  title: string;
  text: string;
}

export type Checkpoint = Record<string, unknown>;

export interface PublishInput {
  env: ProviderEnv;
  accessToken: string;
  account: AccountRef;
  video: VideoSource;
  text: PostText;
  privacy: SocialPrivacy;
  /** what a previous attempt got to; null on the first */
  checkpoint: Checkpoint | null;
  /** record progress before the next step; throws when the post was cancelled or retried meanwhile (the attempt stops) */
  save(checkpoint: Checkpoint): Promise<void>;
  signal: AbortSignal;
}

export type PublishOutcome =
  | { status: "published"; postId: string; url: string | null }
  /** the platform took the video and is still processing it: look again after `retryInSec`, from `checkpoint` */
  | { status: "processing"; retryInSec: number; checkpoint: Checkpoint };

export interface SocialProvider {
  platform: SocialPlatform;
  /** the developer app this needs is set */
  configured(config: ProviderConfig): boolean;
  /** what Reelsaw asks for, in the platform's words */
  scopes: readonly string[];
  /** the authorize request carries a PKCE challenge (S256) */
  pkce: boolean;
  authorizeUrl(env: ProviderEnv, p: { state: string; codeChallenge: string | null }): string;
  /** the code from the callback → the account(s) and their tokens */
  connect(env: ProviderEnv, p: { code: string; codeVerifier: string | null }): Promise<ConnectedIdentity[]>;
  /** fresh tokens before the access token expires; absent where tokens do not expire or cannot be refreshed */
  refresh?(env: ProviderEnv, t: { accessToken: string; refreshToken: string | null }): Promise<TokenSet>;
  /** refresh this long before the token expires (minutes for hourly tokens, days for 60-day ones refreshed with themselves) */
  refreshWindowSec: number;
  /** tell the platform to forget the grant (best effort, on disconnect) */
  revoke?(env: ProviderEnv, t: { accessToken: string; refreshToken: string | null }): Promise<void>;
  /** posts per account per 24 h the platform allows through its API; null = it says so itself (429, quota errors) */
  dailyPostLimit: number | null;
  publish(input: PublishInput): Promise<PublishOutcome>;
  /**
   * The checkpoint reached a step after which the platform may hold the post (the last chunk sent, the publish call
   * begun): starting over from here could post it twice, so a retry or a newer render asks about it instead. Before
   * that step nothing is public, and a fresh upload is safe.
   */
  mayHavePosted(checkpoint: Checkpoint): boolean;
}
