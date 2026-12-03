/**
 * Facebook Reels on a Page through the Graph API Reels Publishing API (docs/SOCIAL.md#facebook). Facebook Login with
 * pages_show_list, pages_read_engagement and pages_manage_posts; the user token is exchanged for a long-lived one,
 * whose Page tokens do not expire, so each Page the person picked becomes its own account. A Reel is
 * `video_reels` upload_phase start (a video id), the file POSTed to rupload.facebook.com, then upload_phase finish
 * with video_state PUBLISHED.
 *
 * Idempotency: the video id is saved first and one video is one Reel, so finishing it again cannot post a second.
 * A retry after finish asks the video's publishing status instead.
 */
import { z } from "zod";
import { cpString, cpTrue, expectJson, ProviderError, request } from "./http.js";
import { GRAPH_VERSION, metaError, ruploadAll } from "./meta.js";
import type { ProviderEnv, PublishInput, SocialProvider } from "./types.js";

const GRAPH = `https://graph.facebook.com/${GRAPH_VERSION}`;
const SCOPES = ["pages_show_list", "pages_read_engagement", "pages_manage_posts"] as const;

const tokenSchema = z.looseObject({ access_token: z.string(), expires_in: z.number().optional() });

async function graphGet<S extends z.ZodType>(env: ProviderEnv, path: string, params: Record<string, string>, schema: S, what: string) {
  return expectJson(env, await request(env, `${GRAPH}${path}?${new URLSearchParams(params)}`, {}, what), schema, what, metaError(env, what));
}

const statusSchema = z.looseObject({
  status: z
    .looseObject({
      video_status: z.string().optional(),
      publishing_phase: z
        .looseObject({ status: z.string().optional(), errors: z.array(z.looseObject({ message: z.string().optional() })).optional() })
        .optional(),
      processing_phase: z
        .looseObject({ status: z.string().optional(), errors: z.array(z.looseObject({ message: z.string().optional() })).optional() })
        .optional(),
    })
    .optional(),
});

async function reelStatus(input: PublishInput, videoId: string) {
  const s = await graphGet(input.env, `/${videoId}`, { fields: "status", access_token: input.accessToken }, statusSchema, "Facebook status");
  const st = s.status;
  const errors = [...(st?.processing_phase?.errors ?? []), ...(st?.publishing_phase?.errors ?? [])].map((e) => e.message).filter(Boolean);
  if (st?.video_status === "error" || st?.publishing_phase?.status === "error" || st?.processing_phase?.status === "error")
    throw new ProviderError("rejected", `Facebook could not publish the Reel (${errors.join("; ") || "no reason given"}).`);
  return st?.publishing_phase?.status ?? "not_started";
}

const done = (videoId: string) => ({ status: "published" as const, postId: videoId, url: `https://www.facebook.com/reel/${videoId}` });

export const facebook: SocialProvider = {
  platform: "facebook",
  configured: (c) => !!c.FACEBOOK_APP_ID && !!c.FACEBOOK_APP_SECRET,
  scopes: SCOPES,
  pkce: false,
  // Page tokens from a long-lived user token do not expire
  refreshWindowSec: 0,
  // Meta's own limits answer with rate-limit codes (4, 32, 613), handled as such
  dailyPostLimit: null,
  // finish with video_state PUBLISHED makes the Reel
  mayHavePosted: (c) => cpTrue(c, "finishSent"),
  authorizeUrl(env, { state }) {
    const q = new URLSearchParams({
      client_id: env.config.FACEBOOK_APP_ID ?? "",
      redirect_uri: env.redirectUri,
      state,
      response_type: "code",
      scope: SCOPES.join(","),
    });
    return `https://www.facebook.com/${GRAPH_VERSION}/dialog/oauth?${q}`;
  },
  async connect(env, { code }) {
    const app = { client_id: env.config.FACEBOOK_APP_ID ?? "", client_secret: env.config.FACEBOOK_APP_SECRET ?? "" };
    const short = await graphGet(env, "/oauth/access_token", { ...app, redirect_uri: env.redirectUri, code }, tokenSchema, "Facebook sign-in");
    const long = await graphGet(
      env,
      "/oauth/access_token",
      { ...app, grant_type: "fb_exchange_token", fb_exchange_token: short.access_token },
      tokenSchema,
      "Facebook long-lived token",
    );
    const pages = await graphGet(
      env,
      "/me/accounts",
      { fields: "id,name,access_token,tasks", limit: "100", access_token: long.access_token },
      z.looseObject({ data: z.array(z.looseObject({ id: z.string(), name: z.string(), access_token: z.string(), tasks: z.array(z.string()).optional() })) }),
      "Facebook Pages",
    );
    // a Page the person cannot create content on cannot post Reels
    const usable = pages.data.filter((p) => !p.tasks || p.tasks.includes("CREATE_CONTENT"));
    if (!usable.length) throw new ProviderError("rejected", "No Facebook Page you can post to was shared with Reelsaw. Connect again and pick a Page.");
    return usable.map((p) => ({
      externalId: p.id,
      name: p.name,
      handle: null,
      meta: {},
      tokens: { accessToken: p.access_token, refreshToken: null, expiresAt: null, scopes: [...SCOPES] },
    }));
  },
  async publish(input) {
    const { env, signal } = input;
    const pageId = input.account.externalId;
    let videoId = cpString(input.checkpoint, "videoId");
    if (videoId && cpTrue(input.checkpoint, "finishSent")) {
      const phase = await reelStatus(input, videoId);
      if (phase === "complete") return done(videoId);
      if (phase !== "not_started") return { status: "processing", retryInSec: 20, checkpoint: input.checkpoint ?? {} };
      // finish never took: send it again below (the same video id cannot become a second Reel)
    }
    if (!videoId) {
      const start = await expectJson(
        env,
        await request(
          env,
          `${GRAPH}/${pageId}/video_reels`,
          { form: { upload_phase: "start", access_token: input.accessToken }, signal },
          "Facebook upload start",
        ),
        z.looseObject({ video_id: z.string(), upload_url: z.string().optional() }),
        "Facebook upload start",
        metaError(env, "Facebook upload start"),
      );
      videoId = start.video_id;
      input.checkpoint = { videoId, uploadUrl: start.upload_url ?? `https://rupload.facebook.com/video-upload/${GRAPH_VERSION}/${videoId}` };
      await input.save(input.checkpoint);
    }
    if (!cpTrue(input.checkpoint, "uploaded")) {
      await ruploadAll(
        input,
        cpString(input.checkpoint, "uploadUrl") ?? `https://rupload.facebook.com/video-upload/${GRAPH_VERSION}/${videoId}`,
        "Facebook upload",
      );
      input.checkpoint = { ...input.checkpoint, uploaded: true };
      await input.save(input.checkpoint);
    }
    input.checkpoint = { ...input.checkpoint, finishSent: true };
    await input.save(input.checkpoint);
    await expectJson(
      env,
      await request(
        env,
        `${GRAPH}/${pageId}/video_reels`,
        {
          form: { upload_phase: "finish", video_id: videoId, video_state: "PUBLISHED", description: input.text.text, access_token: input.accessToken },
          signal,
        },
        "Facebook publish",
      ),
      z.looseObject({ success: z.boolean().optional() }),
      "Facebook publish",
      metaError(env, "Facebook publish"),
    );
    const phase = await reelStatus(input, videoId);
    return phase === "complete" ? done(videoId) : { status: "processing", retryInSec: 20, checkpoint: input.checkpoint ?? {} };
  },
};
