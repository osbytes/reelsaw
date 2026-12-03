/**
 * Instagram Reels through the Instagram API with Instagram Login (docs/SOCIAL.md#instagram): a professional account
 * (Business or Creator) signs in with Instagram itself, scopes instagram_business_basic and
 * instagram_business_content_publish. The short-lived token is exchanged for a 60-day one, which is refreshed before it
 * runs out (it must be at least a day old). A Reel is a container (media_type REELS, upload_type resumable), the file
 * POSTed to rupload.facebook.com, then media_publish once the container is FINISHED.
 *
 * Idempotency: the container id is saved first; a container publishes at most once and its status_code says whether it
 * did, so a retry checks it before publishing.
 */
import { z } from "zod";
import { cpString, cpTrue, expectJson, expiresAt, ProviderError, request } from "./http.js";
import { containerState, GRAPH_VERSION, metaError, ruploadAll } from "./meta.js";
import type { ProviderEnv, PublishInput, SocialProvider, TokenSet } from "./types.js";

const AUTH_URL = "https://www.instagram.com/oauth/authorize";
const GRAPH = `https://graph.instagram.com/${GRAPH_VERSION}`;
const SCOPES = ["instagram_business_basic", "instagram_business_content_publish"] as const;

/** the token flat, or (as the current docs show it) inside `data` */
const shortTokenSchema = z.looseObject({
  access_token: z.string().optional(),
  data: z.array(z.looseObject({ access_token: z.string() })).optional(),
});
const longTokenSchema = z.looseObject({ access_token: z.string(), expires_in: z.number().optional() });

const longLived = (env: ProviderEnv, t: z.infer<typeof longTokenSchema>): TokenSet => ({
  accessToken: t.access_token,
  refreshToken: null,
  expiresAt: expiresAt(env.now(), t.expires_in),
  scopes: null,
});

async function permalink(input: PublishInput, mediaId: string): Promise<string | null> {
  const res = await request(input.env, `${GRAPH}/${mediaId}?fields=permalink`, { headers: { authorization: `Bearer ${input.accessToken}` } }, "Instagram link");
  if (!res.ok) {
    await res.body?.cancel();
    return null;
  }
  const p = z.looseObject({ permalink: z.string().optional() }).safeParse(await res.json());
  return p.success ? (p.data.permalink ?? null) : null;
}

export const instagram: SocialProvider = {
  platform: "instagram",
  configured: (c) => !!c.INSTAGRAM_APP_ID && !!c.INSTAGRAM_APP_SECRET,
  scopes: SCOPES,
  pkce: false,
  refreshWindowSec: 10 * 86_400,
  // Meta's content publishing limit per account per 24 h (content_publishing_limit); kept under it
  dailyPostLimit: 50,
  authorizeUrl(env, { state }) {
    const q = new URLSearchParams({
      client_id: env.config.INSTAGRAM_APP_ID ?? "",
      redirect_uri: env.redirectUri,
      response_type: "code",
      scope: SCOPES.join(","),
      state,
    });
    return `${AUTH_URL}?${q}`;
  },
  async connect(env, { code }) {
    const short = await expectJson(
      env,
      await request(
        env,
        "https://api.instagram.com/oauth/access_token",
        {
          form: {
            client_id: env.config.INSTAGRAM_APP_ID ?? "",
            client_secret: env.config.INSTAGRAM_APP_SECRET ?? "",
            grant_type: "authorization_code",
            redirect_uri: env.redirectUri,
            code,
          },
        },
        "Instagram sign-in",
      ),
      shortTokenSchema,
      "Instagram sign-in",
      metaError(env, "Instagram sign-in"),
    );
    const shortToken = short.data?.[0]?.access_token ?? short.access_token;
    if (!shortToken) throw new ProviderError("rejected", "Instagram sign-in: no token in the answer");
    const q = new URLSearchParams({ grant_type: "ig_exchange_token", client_secret: env.config.INSTAGRAM_APP_SECRET ?? "", access_token: shortToken });
    const long = longLived(
      env,
      await expectJson(
        env,
        await request(env, `https://graph.instagram.com/access_token?${q}`, {}, "Instagram long-lived token"),
        longTokenSchema,
        "Instagram long-lived token",
        metaError(env, "Instagram long-lived token"),
      ),
    );
    const me = await expectJson(
      env,
      await request(
        env,
        `${GRAPH}/me?fields=user_id,username,name,account_type`,
        { headers: { authorization: `Bearer ${long.accessToken}` } },
        "Instagram profile",
      ),
      z.looseObject({ id: z.string(), user_id: z.union([z.string(), z.number()]).optional(), username: z.string().optional(), name: z.string().optional() }),
      "Instagram profile",
      metaError(env, "Instagram profile"),
    );
    const id = String(me.user_id ?? me.id);
    return [{ externalId: id, name: me.name || me.username || "Instagram", handle: me.username ?? null, meta: {}, tokens: long }];
  },
  // a 60-day token is refreshed with itself (no refresh token), at least a day after it was issued
  async refresh(env, { accessToken }) {
    const q = new URLSearchParams({ grant_type: "ig_refresh_token", access_token: accessToken });
    return longLived(
      env,
      await expectJson(
        env,
        await request(env, `https://graph.instagram.com/refresh_access_token?${q}`, {}, "Instagram token refresh"),
        longTokenSchema,
        "Instagram token refresh",
        metaError(env, "Instagram token refresh"),
      ),
    );
  },
  async publish(input) {
    const { env, signal } = input;
    const auth = { authorization: `Bearer ${input.accessToken}` };
    const igId = input.account.externalId;
    let container = cpString(input.checkpoint, "container");
    if (!container) {
      const c = await expectJson(
        env,
        await request(
          env,
          `${GRAPH}/${igId}/media`,
          { headers: auth, form: { media_type: "REELS", upload_type: "resumable", caption: input.text.text, share_to_feed: "true" }, signal },
          "Instagram upload start",
        ),
        z.looseObject({ id: z.string(), uri: z.string().optional() }),
        "Instagram upload start",
        metaError(env, "Instagram upload start"),
      );
      container = c.id;
      input.checkpoint = { container, uri: c.uri ?? `https://rupload.facebook.com/ig-api-upload/${GRAPH_VERSION}/${c.id}` };
      await input.save(input.checkpoint);
    }
    if (!cpTrue(input.checkpoint, "uploaded")) {
      await ruploadAll(
        input,
        cpString(input.checkpoint, "uri") ?? `https://rupload.facebook.com/ig-api-upload/${GRAPH_VERSION}/${container}`,
        "Instagram upload",
      );
      input.checkpoint = { ...input.checkpoint, uploaded: true };
      await input.save(input.checkpoint);
    }
    const media = cpString(input.checkpoint, "media");
    if (media) return { status: "published", postId: media, url: await permalink(input, media) };
    const st = await expectJson(
      env,
      await request(env, `${GRAPH}/${container}?fields=status_code,status`, { headers: auth, signal }, "Instagram status"),
      z.looseObject({ status_code: z.string().optional(), status: z.string().optional() }),
      "Instagram status",
      metaError(env, "Instagram status"),
    );
    switch (containerState(st.status_code)) {
      case "processing":
        return { status: "processing", retryInSec: 20, checkpoint: input.checkpoint ?? {} };
      case "failed":
        throw new ProviderError("rejected", `Instagram could not process the Reel (${st.status ?? st.status_code ?? "no reason given"}).`);
      case "published":
        // published by an attempt whose answer was lost: the container is the record (no media id to link)
        return { status: "published", postId: container, url: null };
      case "ready":
        break;
    }
    const pub = await expectJson(
      env,
      await request(env, `${GRAPH}/${igId}/media_publish`, { headers: auth, form: { creation_id: container }, signal }, "Instagram publish"),
      z.looseObject({ id: z.string() }),
      "Instagram publish",
      metaError(env, "Instagram publish"),
    );
    await input.save({ ...input.checkpoint, media: pub.id });
    return { status: "published", postId: pub.id, url: await permalink(input, pub.id) };
  },
};
