/**
 * Threads through the Threads API (docs/SOCIAL.md#threads): scopes threads_basic and threads_content_publish; the
 * short-lived token is exchanged for a 60-day one, refreshed with itself before it runs out. Threads has no upload:
 * it fetches the video from a public URL, so the post carries a one-day share link to the clip (Reelsaw must be
 * reachable from the internet at APP_URL). A post is a VIDEO container, then threads_publish once it is FINISHED.
 *
 * Idempotency: as Instagram, the container is saved first and its status says whether it was already published.
 */
import { z } from "zod";
import { cpString, expectJson, expiresAt, ProviderError, request } from "./http.js";
import { containerState, metaError } from "./meta.js";
import type { ProviderEnv, PublishInput, SocialProvider, TokenSet } from "./types.js";

const GRAPH = "https://graph.threads.net/v1.0";
const SCOPES = ["threads_basic", "threads_content_publish"] as const;

const longTokenSchema = z.looseObject({ access_token: z.string(), expires_in: z.number().optional() });
const longLived = (env: ProviderEnv, t: z.infer<typeof longTokenSchema>): TokenSet => ({
  accessToken: t.access_token,
  refreshToken: null,
  expiresAt: expiresAt(env.now(), t.expires_in),
  scopes: null,
});

async function permalink(input: PublishInput, id: string): Promise<string | null> {
  const res = await request(input.env, `${GRAPH}/${id}?fields=permalink`, { headers: { authorization: `Bearer ${input.accessToken}` } }, "Threads link");
  if (!res.ok) {
    await res.body?.cancel();
    return null;
  }
  const p = z.looseObject({ permalink: z.string().optional() }).safeParse(await res.json());
  return p.success ? (p.data.permalink ?? null) : null;
}

export const threads: SocialProvider = {
  platform: "threads",
  configured: (c) => !!c.THREADS_APP_ID && !!c.THREADS_APP_SECRET,
  scopes: SCOPES,
  pkce: false,
  refreshWindowSec: 10 * 86_400,
  // Threads allows 250 API posts per profile per 24 h
  dailyPostLimit: 250,
  authorizeUrl(env, { state }) {
    const q = new URLSearchParams({
      client_id: env.config.THREADS_APP_ID ?? "",
      redirect_uri: env.redirectUri,
      scope: SCOPES.join(","),
      response_type: "code",
      state,
    });
    return `https://threads.net/oauth/authorize?${q}`;
  },
  async connect(env, { code }) {
    const short = await expectJson(
      env,
      await request(
        env,
        "https://graph.threads.net/oauth/access_token",
        {
          form: {
            client_id: env.config.THREADS_APP_ID ?? "",
            client_secret: env.config.THREADS_APP_SECRET ?? "",
            grant_type: "authorization_code",
            redirect_uri: env.redirectUri,
            code,
          },
        },
        "Threads sign-in",
      ),
      z.looseObject({ access_token: z.string() }),
      "Threads sign-in",
      metaError(env, "Threads sign-in"),
    );
    const q = new URLSearchParams({ grant_type: "th_exchange_token", client_secret: env.config.THREADS_APP_SECRET ?? "", access_token: short.access_token });
    const long = longLived(
      env,
      await expectJson(
        env,
        await request(env, `https://graph.threads.net/access_token?${q}`, {}, "Threads long-lived token"),
        longTokenSchema,
        "Threads long-lived token",
        metaError(env, "Threads long-lived token"),
      ),
    );
    const me = await expectJson(
      env,
      await request(env, `${GRAPH}/me?fields=id,username,name`, { headers: { authorization: `Bearer ${long.accessToken}` } }, "Threads profile"),
      z.looseObject({ id: z.string(), username: z.string().optional(), name: z.string().optional() }),
      "Threads profile",
      metaError(env, "Threads profile"),
    );
    return [{ externalId: me.id, name: me.name || me.username || "Threads", handle: me.username ?? null, meta: {}, tokens: long }];
  },
  async refresh(env, { accessToken }) {
    const q = new URLSearchParams({ grant_type: "th_refresh_token", access_token: accessToken });
    return longLived(
      env,
      await expectJson(
        env,
        await request(env, `https://graph.threads.net/refresh_access_token?${q}`, {}, "Threads token refresh"),
        longTokenSchema,
        "Threads token refresh",
        metaError(env, "Threads token refresh"),
      ),
    );
  },
  async publish(input) {
    const { env, signal } = input;
    const auth = { authorization: `Bearer ${input.accessToken}` };
    const userId = input.account.externalId;
    const posted = cpString(input.checkpoint, "postId");
    if (posted) return { status: "published", postId: posted, url: await permalink(input, posted) };
    let container = cpString(input.checkpoint, "container");
    if (!container) {
      const c = await expectJson(
        env,
        await request(
          env,
          `${GRAPH}/${userId}/threads`,
          { headers: auth, form: { media_type: "VIDEO", video_url: await input.video.publicUrl(), text: input.text.text }, signal },
          "Threads upload start",
        ),
        z.looseObject({ id: z.string() }),
        "Threads upload start",
        metaError(env, "Threads upload start"),
      );
      container = c.id;
      input.checkpoint = { container };
      await input.save(input.checkpoint);
    }
    const st = await expectJson(
      env,
      await request(env, `${GRAPH}/${container}?fields=status,error_message`, { headers: auth, signal }, "Threads status"),
      z.looseObject({ status: z.string().optional(), error_message: z.string().optional() }),
      "Threads status",
      metaError(env, "Threads status"),
    );
    switch (containerState(st.status)) {
      case "processing":
        return { status: "processing", retryInSec: 20, checkpoint: input.checkpoint ?? {} };
      case "failed":
        throw new ProviderError(
          "rejected",
          `Threads could not use the video (${st.error_message ?? st.status ?? "no reason given"}). Threads fetches it from this server, so APP_URL must be reachable from the internet.`,
        );
      case "published":
        return { status: "published", postId: container, url: null };
      case "ready":
        break;
    }
    const pub = await expectJson(
      env,
      await request(env, `${GRAPH}/${userId}/threads_publish`, { headers: auth, form: { creation_id: container }, signal }, "Threads publish"),
      z.looseObject({ id: z.string() }),
      "Threads publish",
      metaError(env, "Threads publish"),
    );
    await input.save({ ...input.checkpoint, postId: pub.id });
    return { status: "published", postId: pub.id, url: await permalink(input, pub.id) };
  },
};
