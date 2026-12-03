/**
 * LinkedIn member posts through the versioned REST API (docs/SOCIAL.md#linkedin): "Share on LinkedIn" and "Sign In
 * with LinkedIn using OpenID Connect" products, scopes openid profile w_member_social. The video goes through the
 * Videos API (initializeUpload, a PUT per part returning an ETag, finalizeUpload), then the Posts API creates the post
 * once the video is AVAILABLE.
 *
 * Member tokens last 60 days; refresh tokens are issued only to apps LinkedIn approved for them, so an account without
 * one needs reconnecting when its token runs out (the account says so). Idempotency: the video URN and the parts sent
 * are saved as they go; creating the post is `createOnce`.
 */
import { z } from "zod";
import { classify, cpString, cpStrings, cpTrue, createOnce, expectJson, expectOk, expiresAt, ProviderError, request } from "./http.js";
import type { ProviderEnv, PublishInput, SocialProvider, TokenSet } from "./types.js";

const AUTH_URL = "https://www.linkedin.com/oauth/v2/authorization";
const OAUTH = "https://www.linkedin.com/oauth/v2";
const API = "https://api.linkedin.com";
/** the Marketing API version (YYYYMM) the calls are written against; LinkedIn supports each for at least a year */
const LINKEDIN_VERSION = "202609";
const SCOPES = ["openid", "profile", "w_member_social"] as const;

const tokenSchema = z.looseObject({
  access_token: z.string(),
  expires_in: z.number().optional(),
  refresh_token: z.string().optional(),
  scope: z.string().optional(),
});
const initSchema = z.looseObject({
  value: z.looseObject({
    video: z.string(),
    uploadToken: z.string().optional(),
    uploadInstructions: z.array(z.looseObject({ uploadUrl: z.string(), firstByte: z.number(), lastByte: z.number() })),
  }),
});

const rest = (input: Pick<PublishInput, "accessToken">) => ({
  authorization: `Bearer ${input.accessToken}`,
  "linkedin-version": LINKEDIN_VERSION,
  "x-restli-protocol-version": "2.0.0",
});

function linkedinError(what: string) {
  return (res: Response, body: string): ProviderError | null =>
    res.status === 400 && /invalid_grant|expired|revoked/i.test(body)
      ? new ProviderError("auth", `${what}: LinkedIn no longer accepts this connection.`)
      : null;
}

async function token(env: ProviderEnv, form: Record<string, string>, what: string, previousRefresh: string | null): Promise<TokenSet> {
  const res = await request(
    env,
    `${OAUTH}/accessToken`,
    { form: { ...form, client_id: env.config.LINKEDIN_CLIENT_ID ?? "", client_secret: env.config.LINKEDIN_CLIENT_SECRET ?? "" } },
    what,
  );
  const t = await expectJson(env, res, tokenSchema, what, linkedinError(what));
  return {
    accessToken: t.access_token,
    refreshToken: t.refresh_token ?? previousRefresh,
    expiresAt: expiresAt(env.now(), t.expires_in),
    scopes: t.scope?.split(/[ ,]/) ?? null,
  };
}

/** PUT each part in order, collecting the ETags finalizeUpload needs; resumes after the parts already sent. */
async function uploadParts(input: PublishInput, parts: Array<{ uploadUrl: string; firstByte: number; lastByte: number }>) {
  const etags = [...(cpStrings(input.checkpoint, "etags") ?? [])];
  for (let i = etags.length; i < parts.length; i++) {
    const p = parts[i];
    if (!p) break;
    const res = await request(
      input.env,
      p.uploadUrl,
      {
        method: "PUT",
        headers: { authorization: `Bearer ${input.accessToken}`, "content-type": "application/octet-stream" },
        body: await input.video.read(p.firstByte, p.lastByte + 1),
        timeoutMs: 300_000,
        signal: input.signal,
      },
      "LinkedIn upload",
    );
    if (!res.ok) throw classify(res, await res.text(), "LinkedIn upload", input.env.now());
    await res.body?.cancel();
    const etag = res.headers.get("etag");
    if (!etag) throw new ProviderError("transient", "LinkedIn upload: no ETag for a part");
    etags.push(etag);
    input.checkpoint = { ...input.checkpoint, etags };
    await input.save(input.checkpoint);
  }
  return etags;
}

export const linkedin: SocialProvider = {
  platform: "linkedin",
  configured: (c) => !!c.LINKEDIN_CLIENT_ID && !!c.LINKEDIN_CLIENT_SECRET,
  scopes: SCOPES,
  pkce: false,
  refreshWindowSec: 7 * 86_400,
  // LinkedIn's member limit for posts through the API is 150 a day
  dailyPostLimit: 150,
  // the post is createOnce'd
  mayHavePosted: (c) => cpTrue(c, "creating") || cpString(c, "postUrn") !== undefined,
  authorizeUrl(env, { state }) {
    const q = new URLSearchParams({
      response_type: "code",
      client_id: env.config.LINKEDIN_CLIENT_ID ?? "",
      redirect_uri: env.redirectUri,
      state,
      scope: SCOPES.join(" "),
    });
    return `${AUTH_URL}?${q}`;
  },
  async connect(env, { code }) {
    const t = await token(env, { grant_type: "authorization_code", code, redirect_uri: env.redirectUri }, "LinkedIn sign-in", null);
    const me = await expectJson(
      env,
      await request(env, `${API}/v2/userinfo`, { headers: { authorization: `Bearer ${t.accessToken}` } }, "LinkedIn profile"),
      z.looseObject({ sub: z.string(), name: z.string().optional(), given_name: z.string().optional(), family_name: z.string().optional() }),
      "LinkedIn profile",
    );
    const name = me.name || [me.given_name, me.family_name].filter(Boolean).join(" ") || "LinkedIn";
    return [{ externalId: me.sub, name, handle: null, meta: { author: `urn:li:person:${me.sub}` }, tokens: t }];
  },
  async refresh(env, { refreshToken }) {
    if (!refreshToken) throw new ProviderError("auth", "LinkedIn's sign-in ran out (it lasts 60 days for apps without refresh tokens); reconnect the account.");
    return token(env, { grant_type: "refresh_token", refresh_token: refreshToken }, "LinkedIn token refresh", refreshToken);
  },
  async revoke(env, { accessToken }) {
    const res = await request(
      env,
      `${OAUTH}/revoke`,
      { form: { client_id: env.config.LINKEDIN_CLIENT_ID ?? "", client_secret: env.config.LINKEDIN_CLIENT_SECRET ?? "", token: accessToken } },
      "LinkedIn revoke",
    );
    await expectOk(env, res, "LinkedIn revoke");
  },
  async publish(input) {
    const { env, video, signal } = input;
    const author = input.account.meta["author"] ?? `urn:li:person:${input.account.externalId}`;
    const done = cpString(input.checkpoint, "postUrn");
    if (done) return { status: "published", postId: done, url: `https://www.linkedin.com/feed/update/${done}/` };
    let videoUrn = cpString(input.checkpoint, "video");
    if (!videoUrn) {
      const init = await expectJson(
        env,
        await request(
          env,
          `${API}/rest/videos?action=initializeUpload`,
          {
            headers: rest(input),
            json: { initializeUploadRequest: { owner: author, fileSizeBytes: video.size, uploadCaptions: false, uploadThumbnail: false } },
            signal,
          },
          "LinkedIn upload start",
        ),
        initSchema,
        "LinkedIn upload start",
        linkedinError("LinkedIn upload start"),
      );
      videoUrn = init.value.video;
      input.checkpoint = { video: videoUrn, uploadToken: init.value.uploadToken ?? "", parts: JSON.stringify(init.value.uploadInstructions), etags: [] };
      await input.save(input.checkpoint);
    }
    if (!cpTrue(input.checkpoint, "finalized")) {
      const parts = z
        .array(z.looseObject({ uploadUrl: z.string(), firstByte: z.number(), lastByte: z.number() }))
        .parse(JSON.parse(cpString(input.checkpoint, "parts") ?? "[]"));
      const etags = await uploadParts(input, parts);
      const res = await request(
        env,
        `${API}/rest/videos?action=finalizeUpload`,
        {
          headers: rest(input),
          json: { finalizeUploadRequest: { video: videoUrn, uploadToken: cpString(input.checkpoint, "uploadToken") ?? "", uploadedPartIds: etags } },
          signal,
        },
        "LinkedIn upload finish",
      );
      await expectOk(env, res, "LinkedIn upload finish", linkedinError("LinkedIn upload finish"));
      input.checkpoint = { ...input.checkpoint, finalized: true };
      await input.save(input.checkpoint);
    }
    if (!cpTrue(input.checkpoint, "available")) {
      const v = await expectJson(
        env,
        await request(env, `${API}/rest/videos/${encodeURIComponent(videoUrn)}`, { headers: rest(input), signal }, "LinkedIn video status"),
        z.looseObject({ status: z.string() }),
        "LinkedIn video status",
      );
      if (v.status === "PROCESSING_FAILED") throw new ProviderError("rejected", "LinkedIn could not process the video.");
      if (v.status !== "AVAILABLE") return { status: "processing", retryInSec: 15, checkpoint: input.checkpoint ?? {} };
      input.checkpoint = { ...input.checkpoint, available: true };
    }
    const postUrn = await createOnce(input, "The LinkedIn post", async () => {
      const res = await request(
        env,
        `${API}/rest/posts`,
        {
          headers: rest(input),
          json: {
            author,
            commentary: input.text.text,
            visibility: input.privacy === "public" ? "PUBLIC" : "CONNECTIONS",
            distribution: { feedDistribution: "MAIN_FEED", targetEntities: [], thirdPartyDistributionChannels: [] },
            content: { media: { title: input.text.title, id: videoUrn } },
            lifecycleState: "PUBLISHED",
            isReshareDisabledByAuthor: false,
          },
          signal,
        },
        "LinkedIn post",
      );
      await expectOk(env, res, "LinkedIn post", linkedinError("LinkedIn post"));
      const urn = res.headers.get("x-restli-id");
      if (!urn) throw new ProviderError("uncertain", "LinkedIn took the post but did not say its id; check the profile.");
      return urn;
    });
    await input.save({ ...input.checkpoint, postUrn });
    return { status: "published", postId: postUrn, url: `https://www.linkedin.com/feed/update/${postUrn}/` };
  },
};
