/**
 * TikTok through the Content Posting API, Direct Post (docs/SOCIAL.md#tiktok). Login Kit OAuth v2; each post asks
 * creator_info first (the privacy levels the creator may use, and whether they may post now), then inits a FILE_UPLOAD
 * publish and PUTs the chunks to the upload URL TikTok returns, then polls the publish status.
 *
 * Until the app passes TikTok's audit, every post is private (SELF_ONLY) and only to private accounts; the error says so.
 *
 * Idempotency: the publish id and upload URL are saved before the first chunk, and `finalSent` before the last one.
 * An upload TikTok never received in full cannot publish, so a retry whose upload URL expired before the last chunk
 * starts a new publish. Once the last chunk may have gone out, a retry asks the saved publish id's status first, sends
 * the last chunk again only while TikTok has not finished, and stops as uncertain if TikTok refuses it then: the
 * earlier send may have completed the upload, and a new publish would post twice.
 */
import { z } from "zod";
import { classify, cpNumber, cpString, cpTrue, expectJson, expiresAt, ProviderError, request } from "./http.js";
import type { ProviderEnv, PublishInput, SocialProvider, TokenSet } from "./types.js";
import type { SocialPrivacy } from "@reelsaw/shared";

const AUTH_URL = "https://www.tiktok.com/v2/auth/authorize/";
const API = "https://open.tiktokapis.com/v2";
const SCOPES = ["user.info.basic", "user.info.profile", "video.publish"] as const;
const MB = 1024 * 1024;
/** one PUT up to this size; above it, 10 MB chunks with the remainder in the last (TikTok: 5-64 MB, the last up to 128 MB) */
const SINGLE_MAX = 64 * MB;
const CHUNK = 10 * MB;

const PRIVACY: Record<SocialPrivacy, string> = { public: "PUBLIC_TO_EVERYONE", unlisted: "MUTUAL_FOLLOW_FRIENDS", private: "SELF_ONLY" };

const errorSchema = z.looseObject({ code: z.string(), message: z.string().optional() });
const envelope = <S extends z.ZodType>(data: S) => z.looseObject({ data: data.optional(), error: errorSchema.optional() });
const tokenSchema = z.looseObject({
  access_token: z.string().optional(),
  expires_in: z.number().optional(),
  refresh_token: z.string().optional(),
  open_id: z.string().optional(),
  scope: z.string().optional(),
  error: z.string().optional(),
  error_description: z.string().optional(),
});

/** Chunking TikTok accepts: [chunk size, chunk count]; the last chunk carries the remainder. */
export function tiktokChunks(size: number): { chunkSize: number; count: number } {
  if (size <= SINGLE_MAX) return { chunkSize: size, count: 1 };
  return { chunkSize: CHUNK, count: Math.floor(size / CHUNK) };
}

/** TikTok's error codes, which say more than the HTTP status. */
function tiktokError(env: Pick<ProviderEnv, "now">, what: string, code: string, message: string | undefined, res?: Response, body = ""): ProviderError {
  const text = `${what}: ${message || code}`;
  if (["access_token_invalid", "scope_not_authorized", "scope_permission_missed", "invalid_grant"].includes(code)) return new ProviderError("auth", text);
  if (code === "rate_limit_exceeded") return new ProviderError("rate_limited", text, 600);
  if (code === "spam_risk_too_many_posts" || code === "spam_risk_too_many_pending_share")
    return new ProviderError("rate_limited", `${what}: TikTok allows no more posts from this account for now.`, 6 * 3600);
  if (code === "unaudited_client_can_only_post_to_private_accounts")
    return new ProviderError(
      "rejected",
      `${what}: this TikTok app has not passed TikTok's audit, so it can only post privately to private accounts. Make the account private, or have the app audited (docs/SOCIAL.md).`,
    );
  if (code === "internal_error") return new ProviderError("transient", text);
  return res ? classify(res, body, what, env.now()) : new ProviderError("rejected", text);
}

async function call<S extends z.ZodType>(env: ProviderEnv, path: string, token: string, json: unknown, data: S, what: string, signal?: AbortSignal) {
  const res = await request(env, `${API}${path}`, { headers: { authorization: `Bearer ${token}` }, json, ...(signal ? { signal } : {}) }, what);
  const body = await res.text();
  let parsed: z.infer<ReturnType<typeof envelope<S>>> | null = null;
  try {
    const p = envelope(data).safeParse(JSON.parse(body));
    if (p.success) parsed = p.data;
  } catch {
    // not JSON: the status decides, below
  }
  if (parsed?.error && parsed.error.code !== "ok") throw tiktokError(env, what, parsed.error.code, parsed.error.message, res, body);
  if (!res.ok) throw classify(res, body, what, env.now());
  if (!parsed?.data) throw new ProviderError("transient", `${what}: unexpected answer`);
  return parsed.data;
}

async function token(env: ProviderEnv, form: Record<string, string>, what: string, previousRefresh: string | null): Promise<TokenSet & { openId?: string }> {
  const res = await request(
    env,
    `${API}/oauth/token/`,
    { form: { client_key: env.config.TIKTOK_CLIENT_KEY ?? "", client_secret: env.config.TIKTOK_CLIENT_SECRET ?? "", ...form } },
    what,
  );
  const t = await expectJson(env, res, tokenSchema, what);
  if (t.error || !t.access_token) throw tiktokError(env, what, t.error ?? "invalid_grant", t.error_description);
  return {
    accessToken: t.access_token,
    refreshToken: t.refresh_token ?? previousRefresh,
    expiresAt: expiresAt(env.now(), t.expires_in),
    scopes: t.scope ? t.scope.split(",") : null,
    ...(t.open_id ? { openId: t.open_id } : {}),
  };
}

const creatorSchema = z.looseObject({
  creator_username: z.string().optional(),
  privacy_level_options: z.array(z.string()),
  max_video_post_duration_sec: z.number().optional(),
});
const initSchema = z.looseObject({ publish_id: z.string(), upload_url: z.string() });
const statusSchema = z.looseObject({
  status: z.string(),
  fail_reason: z.string().optional(),
  publicaly_available_post_id: z.array(z.union([z.number(), z.string()])).optional(),
});

/**
 * PUT the chunks from `next`; false when the upload URL no longer takes them before the last chunk was ever sent
 * (expired: a new publish is safe). A refusal of a last chunk an earlier attempt already sent is uncertain.
 */
async function putChunks(input: PublishInput, uploadUrl: string, chunkSize: number, count: number, next: number): Promise<boolean> {
  const { env, video, signal } = input;
  for (let i = next; i < count; i++) {
    const start = i * chunkSize;
    const last = i === count - 1;
    const end = last ? video.size : start + chunkSize;
    // the last chunk completes the upload, and TikTok then publishes on its own: from here a lost answer means "maybe posted"
    const resent = last && cpTrue(input.checkpoint, "finalSent");
    if (last && !resent) {
      input.checkpoint = { ...input.checkpoint, finalSent: true };
      await input.save(input.checkpoint);
    }
    const res = await request(
      env,
      uploadUrl,
      {
        method: "PUT",
        headers: { "content-type": video.contentType, "content-range": `bytes ${start}-${end - 1}/${video.size}` },
        body: await video.read(start, end),
        timeoutMs: 300_000,
        signal,
      },
      "TikTok upload",
    );
    const body = await res.text();
    if (res.status === 403 || res.status === 404 || res.status === 410) {
      if (resent)
        throw new ProviderError(
          "uncertain",
          "TikTok refused the last part of the upload, which an earlier attempt had already sent; check the account before posting again.",
        );
      if (last) {
        // refused on its first send: TikTok never had the whole video
        input.checkpoint = { ...input.checkpoint, finalSent: false };
        await input.save(input.checkpoint);
      }
      return false;
    }
    if (!res.ok) throw classify(res, body, "TikTok upload", env.now());
    await input.save({ ...input.checkpoint, nextChunk: i + 1 });
    input.checkpoint = { ...input.checkpoint, nextChunk: i + 1 };
  }
  input.checkpoint = { ...input.checkpoint, uploaded: true };
  await input.save(input.checkpoint);
  return true;
}

async function status(input: PublishInput, publishId: string) {
  const s = await call(input.env, "/post/publish/status/fetch/", input.accessToken, { publish_id: publishId }, statusSchema, "TikTok status", input.signal);
  switch (s.status) {
    case "PUBLISH_COMPLETE": {
      const id = s.publicaly_available_post_id?.[0];
      const handle = input.account.handle;
      // a private post has no public id: the publish id is the record, and there is no link to share
      return {
        status: "published" as const,
        postId: id !== undefined ? String(id) : publishId,
        url: id !== undefined && handle ? `https://www.tiktok.com/@${handle}/video/${id}` : null,
      };
    }
    case "FAILED":
      throw new ProviderError("rejected", `TikTok did not publish the video (${s.fail_reason ?? "no reason given"}).`);
    default:
      // PROCESSING_UPLOAD, PROCESSING_DOWNLOAD: TikTok is still working on it
      return { status: "processing" as const, retryInSec: 20, checkpoint: input.checkpoint ?? {} };
  }
}

export const tiktok: SocialProvider = {
  platform: "tiktok",
  configured: (c) => !!c.TIKTOK_CLIENT_KEY && !!c.TIKTOK_CLIENT_SECRET,
  scopes: SCOPES,
  pkce: false,
  refreshWindowSec: 300,
  // TikTok caps Direct Post per creator per day (about 15); creator_info and spam_risk_too_many_posts say when
  dailyPostLimit: 15,
  mayHavePosted: (c) => cpTrue(c, "finalSent") || cpTrue(c, "uploaded"),
  authorizeUrl(env, { state }) {
    const q = new URLSearchParams({
      client_key: env.config.TIKTOK_CLIENT_KEY ?? "",
      scope: SCOPES.join(","),
      response_type: "code",
      redirect_uri: env.redirectUri,
      state,
    });
    return `${AUTH_URL}?${q}`;
  },
  async connect(env, { code }) {
    const t = await token(env, { code, grant_type: "authorization_code", redirect_uri: env.redirectUri }, "TikTok sign-in", null);
    const info = await call(
      env,
      "/user/info/?fields=open_id,display_name,username",
      t.accessToken,
      undefined,
      z.looseObject({ user: z.looseObject({ open_id: z.string(), display_name: z.string().optional(), username: z.string().optional() }) }),
      "TikTok profile",
    );
    const u = info.user;
    return [
      {
        externalId: u.open_id,
        name: u.display_name || u.username || "TikTok",
        handle: u.username ?? null,
        meta: {},
        tokens: { accessToken: t.accessToken, refreshToken: t.refreshToken, expiresAt: t.expiresAt, scopes: t.scopes },
      },
    ];
  },
  async refresh(env, { refreshToken }) {
    if (!refreshToken) throw new ProviderError("auth", "TikTok gave no refresh token; reconnect the account.");
    const { openId: _o, ...t } = await token(env, { grant_type: "refresh_token", refresh_token: refreshToken }, "TikTok token refresh", refreshToken);
    return t;
  },
  async revoke(env, { accessToken }) {
    await request(
      env,
      `${API}/oauth/revoke/`,
      { form: { client_key: env.config.TIKTOK_CLIENT_KEY ?? "", client_secret: env.config.TIKTOK_CLIENT_SECRET ?? "", token: accessToken } },
      "TikTok revoke",
    ).then((r) => r.body?.cancel());
  },
  async publish(input) {
    const { env, video, accessToken, signal } = input;
    const publishId = cpString(input.checkpoint, "publishId");
    if (publishId && cpTrue(input.checkpoint, "uploaded")) return status(input, publishId);
    if (publishId && cpTrue(input.checkpoint, "finalSent")) {
      // an earlier attempt sent the last chunk and lost the answer: TikTok may have the whole video, so ask it first
      const s = await status(input, publishId);
      if (s.status === "published") return s;
    }
    const uploadUrl = cpString(input.checkpoint, "uploadUrl");
    const chunkSize = cpNumber(input.checkpoint, "chunkSize");
    const count = cpNumber(input.checkpoint, "count");
    if (publishId && uploadUrl && chunkSize && count && (await putChunks(input, uploadUrl, chunkSize, count, cpNumber(input.checkpoint, "nextChunk") ?? 0)))
      return status(input, publishId);

    const creator = await call(env, "/post/publish/creator_info/query/", accessToken, {}, creatorSchema, "TikTok creator info", signal);
    const level = PRIVACY[input.privacy];
    if (!creator.privacy_level_options.includes(level))
      throw new ProviderError(
        "rejected",
        `TikTok does not let this account post as ${input.privacy} (it allows ${creator.privacy_level_options.join(", ") || "nothing"}). An app that has not passed TikTok's audit can only post privately.`,
      );
    if (creator.max_video_post_duration_sec && video.durationSec > creator.max_video_post_duration_sec)
      throw new ProviderError("rejected", `TikTok lets this account post videos up to ${creator.max_video_post_duration_sec} s; this clip is longer.`);
    const c = tiktokChunks(video.size);
    const init = await call(
      env,
      "/post/publish/video/init/",
      accessToken,
      {
        post_info: {
          title: input.text.text,
          privacy_level: level,
          disable_duet: false,
          disable_comment: false,
          disable_stitch: false,
          video_cover_timestamp_ms: 1000,
        },
        source_info: { source: "FILE_UPLOAD", video_size: video.size, chunk_size: c.chunkSize, total_chunk_count: c.count },
      },
      initSchema,
      "TikTok upload start",
      signal,
    );
    input.checkpoint = { publishId: init.publish_id, uploadUrl: init.upload_url, chunkSize: c.chunkSize, count: c.count, nextChunk: 0 };
    await input.save(input.checkpoint);
    if (!(await putChunks(input, init.upload_url, c.chunkSize, c.count, 0)))
      throw new ProviderError("transient", "TikTok refused the upload URL it had just given; a new upload starts on the next attempt.");
    return status(input, init.publish_id);
  },
};
