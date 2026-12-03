/**
 * X (Twitter) through the X API v2 (docs/SOCIAL.md#x). OAuth 2.0 authorization code with PKCE, as a confidential
 * client (Basic auth on the token endpoint); refresh tokens rotate on every use. The video goes through the v2 chunked
 * media upload (initialize, append, finalize, then status until processed), then one POST /2/tweets carries it.
 *
 * X's API is paid per use or by tier; the account's limits come back as 429 with x-rate-limit-reset, which the job
 * waits out. Idempotency: the media id is saved before the first segment; creating the post is `createOnce`.
 */
import { z } from "zod";
import { classify, cpNumber, cpString, cpTrue, createOnce, expectJson, expiresAt, ProviderError, request } from "./http.js";
import type { ProviderEnv, PublishInput, SocialProvider, TokenSet } from "./types.js";

const AUTH_URL = "https://x.com/i/oauth2/authorize";
const API = "https://api.x.com/2";
const SCOPES = ["tweet.read", "tweet.write", "users.read", "media.write", "offline.access"] as const;
/** bytes per APPEND segment */
const SEGMENT = 4 * 1024 * 1024;

const tokenSchema = z.looseObject({
  access_token: z.string(),
  refresh_token: z.string().optional(),
  expires_in: z.number().optional(),
  scope: z.string().optional(),
});
const processingSchema = z
  .looseObject({
    state: z.string(),
    check_after_secs: z.number().optional(),
    error: z.looseObject({ message: z.string().optional(), name: z.string().optional() }).optional(),
  })
  .optional();
const mediaSchema = z.looseObject({ data: z.looseObject({ id: z.string(), processing_info: processingSchema }) });

const basic = (env: ProviderEnv) =>
  `Basic ${Buffer.from(`${encodeURIComponent(env.config.X_CLIENT_ID ?? "")}:${encodeURIComponent(env.config.X_CLIENT_SECRET ?? "")}`).toString("base64")}`;

function xError(env: Pick<ProviderEnv, "now">, what: string) {
  return (res: Response, body: string): ProviderError | null => {
    if (res.status === 400 && /invalid_grant|invalid_request.*refresh/i.test(body))
      return new ProviderError("auth", `${what}: X no longer accepts this connection.`);
    if (res.status === 403 && /client-not-enrolled|not permitted|CreditsDepleted|credits/i.test(body))
      return new ProviderError("rejected", `${what}: the X app's plan does not allow this (${classify(res, body, what, env.now()).message}).`);
    return null;
  };
}

async function token(env: ProviderEnv, form: Record<string, string>, what: string, previousRefresh: string | null): Promise<TokenSet> {
  const res = await request(
    env,
    `${API}/oauth2/token`,
    { headers: { authorization: basic(env) }, form: { ...form, client_id: env.config.X_CLIENT_ID ?? "" } },
    what,
  );
  const t = await expectJson(env, res, tokenSchema, what, xError(env, what));
  return {
    accessToken: t.access_token,
    refreshToken: t.refresh_token ?? previousRefresh,
    expiresAt: expiresAt(env.now(), t.expires_in),
    scopes: t.scope?.split(" ") ?? null,
  };
}

const bearer = (input: PublishInput) => ({ authorization: `Bearer ${input.accessToken}` });

async function append(input: PublishInput, mediaId: string, from: number) {
  const { env, video, signal } = input;
  const segments = Math.ceil(video.size / SEGMENT);
  for (let i = from; i < segments; i++) {
    const form = new FormData();
    form.set("segment_index", String(i));
    form.set(
      "media",
      new Blob([new Uint8Array(await video.read(i * SEGMENT, Math.min((i + 1) * SEGMENT, video.size)))], { type: video.contentType }),
      "clip.mp4",
    );
    const res = await request(env, `${API}/media/upload/${mediaId}/append`, { headers: bearer(input), formData: form, timeoutMs: 300_000, signal }, "X upload");
    if (!res.ok) throw xError(env, "X upload")(res, await res.text()) ?? classify(res, "", "X upload", env.now());
    await res.body?.cancel();
    input.checkpoint = { ...input.checkpoint, nextSegment: i + 1 };
    await input.save(input.checkpoint);
  }
}

export const x: SocialProvider = {
  platform: "x",
  configured: (c) => !!c.X_CLIENT_ID && !!c.X_CLIENT_SECRET,
  scopes: SCOPES,
  pkce: true,
  refreshWindowSec: 300,
  // depends on the app's tier; 429 with x-rate-limit-reset says when
  dailyPostLimit: null,
  // the post is createOnce'd
  mayHavePosted: (c) => cpTrue(c, "creating") || cpString(c, "postId") !== undefined,
  authorizeUrl(env, { state, codeChallenge }) {
    const q = new URLSearchParams({
      response_type: "code",
      client_id: env.config.X_CLIENT_ID ?? "",
      redirect_uri: env.redirectUri,
      scope: SCOPES.join(" "),
      state,
      ...(codeChallenge ? { code_challenge: codeChallenge, code_challenge_method: "S256" } : {}),
    });
    return `${AUTH_URL}?${q}`;
  },
  async connect(env, { code, codeVerifier }) {
    const t = await token(
      env,
      { code, grant_type: "authorization_code", redirect_uri: env.redirectUri, ...(codeVerifier ? { code_verifier: codeVerifier } : {}) },
      "X sign-in",
      null,
    );
    const me = await expectJson(
      env,
      await request(env, `${API}/users/me`, { headers: { authorization: `Bearer ${t.accessToken}` } }, "X profile"),
      z.looseObject({ data: z.looseObject({ id: z.string(), name: z.string(), username: z.string() }) }),
      "X profile",
    );
    return [{ externalId: me.data.id, name: me.data.name, handle: me.data.username, meta: {}, tokens: t }];
  },
  async refresh(env, { refreshToken }) {
    if (!refreshToken) throw new ProviderError("auth", "X gave no refresh token; reconnect the account.");
    return token(env, { grant_type: "refresh_token", refresh_token: refreshToken }, "X token refresh", refreshToken);
  },
  async revoke(env, { accessToken }) {
    await request(
      env,
      `${API}/oauth2/revoke`,
      { headers: { authorization: basic(env) }, form: { token: accessToken, token_type_hint: "access_token", client_id: env.config.X_CLIENT_ID ?? "" } },
      "X revoke",
    ).then((r) => r.body?.cancel());
  },
  async publish(input) {
    const { env, video, signal } = input;
    const postId = cpString(input.checkpoint, "postId");
    if (postId) return { status: "published", postId, url: input.account.handle ? `https://x.com/${input.account.handle}/status/${postId}` : null };
    let mediaId = cpString(input.checkpoint, "mediaId");
    if (!mediaId) {
      const init = await expectJson(
        env,
        await request(
          env,
          `${API}/media/upload/initialize`,
          { headers: bearer(input), json: { media_type: video.contentType, total_bytes: video.size, media_category: "tweet_video" }, signal },
          "X upload start",
        ),
        mediaSchema,
        "X upload start",
        xError(env, "X upload start"),
      );
      mediaId = init.data.id;
      input.checkpoint = { mediaId, nextSegment: 0 };
      await input.save(input.checkpoint);
    }
    if (!cpTrue(input.checkpoint, "finalized")) {
      await append(input, mediaId, cpNumber(input.checkpoint, "nextSegment") ?? 0);
      const fin = await expectJson(
        env,
        await request(env, `${API}/media/upload/${mediaId}/finalize`, { method: "POST", headers: bearer(input), signal }, "X upload finish"),
        mediaSchema,
        "X upload finish",
        xError(env, "X upload finish"),
      );
      input.checkpoint = { ...input.checkpoint, finalized: true };
      await input.save(input.checkpoint);
      const p = fin.data.processing_info;
      if (p && p.state !== "succeeded") return { status: "processing", retryInSec: Math.max(5, p.check_after_secs ?? 10), checkpoint: input.checkpoint ?? {} };
    } else if (!cpTrue(input.checkpoint, "processed")) {
      const st = await expectJson(
        env,
        await request(env, `${API}/media/upload?media_id=${encodeURIComponent(mediaId)}&command=STATUS`, { headers: bearer(input), signal }, "X upload status"),
        mediaSchema,
        "X upload status",
      );
      const p = st.data.processing_info;
      if (p?.state === "failed")
        throw new ProviderError("rejected", `X could not process the video (${p.error?.message ?? p.error?.name ?? "no reason given"}).`);
      if (p && p.state !== "succeeded") return { status: "processing", retryInSec: Math.max(5, p.check_after_secs ?? 10), checkpoint: input.checkpoint ?? {} };
    }
    input.checkpoint = { ...input.checkpoint, processed: true };
    const created = await createOnce(input, "The post to X", async () =>
      expectJson(
        env,
        await request(env, `${API}/tweets`, { headers: bearer(input), json: { text: input.text.text, media: { media_ids: [mediaId] } }, signal }, "X post"),
        z.looseObject({ data: z.looseObject({ id: z.string() }) }),
        "X post",
        xError(env, "X post"),
      ),
    );
    await input.save({ ...input.checkpoint, postId: created.data.id });
    return {
      status: "published",
      postId: created.data.id,
      url: input.account.handle ? `https://x.com/${input.account.handle}/status/${created.data.id}` : null,
    };
  },
};
