/**
 * YouTube Shorts through the YouTube Data API v3 (docs/SOCIAL.md#youtube). Google OAuth 2.0 with PKCE and offline
 * access; the upload is the resumable protocol (a session URI, then 8 MiB chunks, each acknowledged with 308 and the
 * bytes the server holds). A vertical video of three minutes or less is a Short; there is no separate Shorts API.
 *
 * Idempotency: the session URI is saved before the first byte. A retry asks the session what it has (`bytes *`):
 * 308 resumes from there, 200/201 means the video already exists (its id comes back), so a crash after the last chunk
 * never uploads a second copy. A session that is gone after the last chunk was sent is uncertain, never re-uploaded.
 */
import { z } from "zod";
import { classify, cpString, cpTrue, errorText, expectJson, expectOk, expiresAt, ProviderError, request } from "./http.js";
import type { ProviderEnv, PublishInput, SocialProvider, TokenSet } from "./types.js";

const AUTH_URL = "https://accounts.google.com/o/oauth2/v2/auth";
const TOKEN_URL = "https://oauth2.googleapis.com/token";
const REVOKE_URL = "https://oauth2.googleapis.com/revoke";
const API = "https://www.googleapis.com/youtube/v3";
const UPLOAD_URL = "https://www.googleapis.com/upload/youtube/v3/videos?uploadType=resumable&part=snippet,status";
/** a multiple of 256 KiB, as the resumable protocol requires of every chunk but the last */
const YOUTUBE_CHUNK = 8 * 1024 * 1024;
const SCOPES = ["https://www.googleapis.com/auth/youtube.upload", "https://www.googleapis.com/auth/youtube.readonly"] as const;

const tokenSchema = z.looseObject({
  access_token: z.string(),
  expires_in: z.number().optional(),
  refresh_token: z.string().optional(),
  scope: z.string().optional(),
});
const channelsSchema = z.looseObject({
  items: z.array(z.looseObject({ id: z.string(), snippet: z.looseObject({ title: z.string(), customUrl: z.string().optional() }) })).optional(),
});
const videoSchema = z.looseObject({
  id: z.string(),
  status: z.looseObject({ uploadStatus: z.string().optional(), rejectionReason: z.string().optional(), failureReason: z.string().optional() }).optional(),
});

/** Google's reasons, from `error.errors[].reason` or `error.details[].reason` */
function reasons(body: string): string[] {
  try {
    const j = z
      .looseObject({
        error: z.looseObject({
          errors: z.array(z.looseObject({ reason: z.string().optional() })).optional(),
          status: z.string().optional(),
        }),
      })
      .safeParse(JSON.parse(body));
    if (!j.success) return [];
    return [...(j.data.error.errors ?? []).map((e) => e.reason ?? ""), j.data.error.status ?? ""].filter(Boolean);
  } catch {
    return [];
  }
}

/** YouTube's own codes: quota and upload limits are 403s, a channel-less account is a 401 youtubeSignupRequired. */
function youtubeError(env: Pick<ProviderEnv, "now">, what: string) {
  return (res: Response, body: string): ProviderError => {
    const r = reasons(body);
    if (r.some((x) => ["quotaExceeded", "rateLimitExceeded", "userRateLimitExceeded", "uploadLimitExceeded"].includes(x)))
      // the daily quota resets at midnight Pacific; an hour's wait keeps checking without hammering it
      return new ProviderError("rate_limited", `${what}: YouTube's limit was reached (${r.join(", ")}). Reelsaw tries again later.`, 3600);
    if (r.includes("youtubeSignupRequired"))
      return new ProviderError("auth", `${what}: this Google account has no YouTube channel yet. Create one, then reconnect.`);
    if (res.status === 400 && /invalid_grant/.test(body))
      return new ProviderError("auth", `${what}: Google no longer accepts this connection (${errorText(body)}).`);
    return classify(res, body, what, env.now());
  };
}

const tokens = (now: Date, t: z.infer<typeof tokenSchema>, refreshToken: string | null): TokenSet => ({
  accessToken: t.access_token,
  refreshToken: t.refresh_token ?? refreshToken,
  expiresAt: expiresAt(now, t.expires_in),
  scopes: t.scope ? t.scope.split(" ") : null,
});

const escapeAngles = (s: string) => s.replace(/[<>]/g, "");

async function uploadChunks(input: PublishInput, sessionUri: string, from: number): Promise<z.infer<typeof videoSchema> | "gone"> {
  const { env, video, accessToken, signal } = input;
  let offset = from;
  for (;;) {
    const end = Math.min(offset + YOUTUBE_CHUNK, video.size);
    const last = end === video.size;
    // the last chunk creates the video: after this a lost session means "maybe uploaded", never "upload again"
    if (last && !cpTrue(input.checkpoint, "finalSent")) {
      input.checkpoint = { sessionUri, finalSent: true };
      await input.save(input.checkpoint);
    }
    const res = await request(
      env,
      sessionUri,
      {
        method: "PUT",
        headers: { authorization: `Bearer ${accessToken}`, "content-type": video.contentType, "content-range": `bytes ${offset}-${end - 1}/${video.size}` },
        body: await video.read(offset, end),
        timeoutMs: 300_000,
        signal,
      },
      "YouTube upload",
    );
    if (res.status === 200 || res.status === 201) return expectJson(env, res, videoSchema, "YouTube upload");
    if (res.status === 308) {
      await res.body?.cancel();
      offset = rangeEnd(res.headers.get("range"));
      continue;
    }
    if (res.status === 404 || res.status === 410) {
      await res.body?.cancel();
      return "gone";
    }
    const body = await res.text();
    throw youtubeError(env, "YouTube upload")(res, body);
  }
}

/** `Range: bytes=0-1048575` → 1048576, the next byte to send; no header = nothing stored yet. */
export function rangeEnd(range: string | null): number {
  const m = /bytes=\d+-(\d+)/.exec(range ?? "");
  return m ? Number(m[1]) + 1 : 0;
}

/** What the session holds: the finished video, the next byte to send, or gone (expired, or never created). */
async function sessionStatus(input: PublishInput, sessionUri: string): Promise<z.infer<typeof videoSchema> | number | "gone"> {
  const res = await request(
    input.env,
    sessionUri,
    {
      method: "PUT",
      headers: { authorization: `Bearer ${input.accessToken}`, "content-range": `bytes */${input.video.size}` },
      body: "",
      signal: input.signal,
    },
    "YouTube upload status",
  );
  if (res.status === 200 || res.status === 201) return expectJson(input.env, res, videoSchema, "YouTube upload status");
  if (res.status === 308) {
    await res.body?.cancel();
    return rangeEnd(res.headers.get("range"));
  }
  if (res.status === 404 || res.status === 410) {
    await res.body?.cancel();
    return "gone";
  }
  throw youtubeError(input.env, "YouTube upload status")(res, await res.text());
}

function finished(v: z.infer<typeof videoSchema>) {
  const s = v.status?.uploadStatus;
  if (s === "rejected" || s === "failed")
    throw new ProviderError("rejected", `YouTube refused the video (${v.status?.rejectionReason ?? v.status?.failureReason ?? s}).`);
  return { status: "published" as const, postId: v.id, url: `https://www.youtube.com/shorts/${v.id}` };
}

export const youtube: SocialProvider = {
  platform: "youtube",
  configured: (c) => !!c.YOUTUBE_CLIENT_ID && !!c.YOUTUBE_CLIENT_SECRET,
  scopes: SCOPES,
  pkce: true,
  refreshWindowSec: 300,
  // the last chunk creates the video
  mayHavePosted: (c) => cpTrue(c, "finalSent"),
  // no published per-day count: the project's API quota decides (quotaExceeded is handled as a rate limit)
  dailyPostLimit: null,
  authorizeUrl(env, { state, codeChallenge }) {
    const q = new URLSearchParams({
      client_id: env.config.YOUTUBE_CLIENT_ID ?? "",
      redirect_uri: env.redirectUri,
      response_type: "code",
      scope: SCOPES.join(" "),
      access_type: "offline",
      // a refresh token is only issued on consent; asking again makes reconnecting hand out a fresh one
      prompt: "consent",
      include_granted_scopes: "true",
      state,
      ...(codeChallenge ? { code_challenge: codeChallenge, code_challenge_method: "S256" } : {}),
    });
    return `${AUTH_URL}?${q}`;
  },
  async connect(env, { code, codeVerifier }) {
    const res = await request(
      env,
      TOKEN_URL,
      {
        form: {
          code,
          client_id: env.config.YOUTUBE_CLIENT_ID ?? "",
          client_secret: env.config.YOUTUBE_CLIENT_SECRET ?? "",
          redirect_uri: env.redirectUri,
          grant_type: "authorization_code",
          ...(codeVerifier ? { code_verifier: codeVerifier } : {}),
        },
      },
      "Google sign-in",
    );
    const t = tokens(env.now(), await expectJson(env, res, tokenSchema, "Google sign-in", youtubeError(env, "Google sign-in")), null);
    const ch = await expectJson(
      env,
      await request(env, `${API}/channels?part=snippet&mine=true`, { headers: { authorization: `Bearer ${t.accessToken}` } }, "YouTube channel"),
      channelsSchema,
      "YouTube channel",
      youtubeError(env, "YouTube channel"),
    );
    const c = ch.items?.[0];
    if (!c) throw new ProviderError("rejected", "This Google account has no YouTube channel yet. Create one on YouTube, then connect again.");
    return [{ externalId: c.id, name: c.snippet.title, handle: c.snippet.customUrl ?? null, meta: {}, tokens: t }];
  },
  async refresh(env, { refreshToken }) {
    if (!refreshToken) throw new ProviderError("auth", "Google gave no refresh token; reconnect the account.");
    const res = await request(
      env,
      TOKEN_URL,
      {
        form: {
          client_id: env.config.YOUTUBE_CLIENT_ID ?? "",
          client_secret: env.config.YOUTUBE_CLIENT_SECRET ?? "",
          refresh_token: refreshToken,
          grant_type: "refresh_token",
        },
      },
      "Google token refresh",
    );
    return tokens(env.now(), await expectJson(env, res, tokenSchema, "Google token refresh", youtubeError(env, "Google token refresh")), refreshToken);
  },
  async revoke(env, { accessToken, refreshToken }) {
    const res = await request(env, REVOKE_URL, { form: { token: refreshToken ?? accessToken } }, "Google revoke");
    await expectOk(env, res, "Google revoke");
  },
  async publish(input) {
    const { env, video, text, privacy, signal } = input;
    let sessionUri = cpString(input.checkpoint, "sessionUri");
    let from = 0;
    if (sessionUri) {
      const s = await sessionStatus(input, sessionUri);
      if (typeof s === "object") return finished(s);
      if (s === "gone") {
        if (cpTrue(input.checkpoint, "finalSent"))
          throw new ProviderError("uncertain", "YouTube's upload session ended after the whole video was sent; check the channel before posting again.");
        sessionUri = undefined;
      } else from = s;
    }
    if (!sessionUri) {
      const res = await request(
        env,
        UPLOAD_URL,
        {
          headers: { authorization: `Bearer ${input.accessToken}`, "x-upload-content-length": String(video.size), "x-upload-content-type": video.contentType },
          json: {
            snippet: { title: escapeAngles(text.title), description: escapeAngles(text.text), categoryId: "22" },
            status: { privacyStatus: privacy, selfDeclaredMadeForKids: false },
          },
          signal,
        },
        "YouTube upload start",
      );
      if (!res.ok) throw youtubeError(env, "YouTube upload start")(res, await res.text());
      await res.body?.cancel();
      const location = res.headers.get("location");
      if (!location) throw new ProviderError("transient", "YouTube upload start: no upload session in the answer");
      sessionUri = location;
      input.checkpoint = { sessionUri };
      await input.save(input.checkpoint);
    }
    const v = await uploadChunks(input, sessionUri, from);
    if (v === "gone")
      throw cpTrue(input.checkpoint, "finalSent")
        ? new ProviderError("uncertain", "YouTube's upload session ended after the whole video was sent; check the channel before posting again.")
        : new ProviderError("transient", "YouTube's upload session expired; a new one is started on the next attempt.");
    return finished(v);
  },
};
