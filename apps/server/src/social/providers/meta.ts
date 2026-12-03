/**
 * What Instagram, Facebook and Threads share (docs/SOCIAL.md): Meta's Graph-style errors, its resumable upload host
 * (rupload.facebook.com), and the container status that makes publishing idempotent: a container is published at
 * most once, and its status says whether it already was.
 */
import { z } from "zod";
import { classify, ProviderError, request } from "./http.js";
import type { ProviderEnv, PublishInput } from "./types.js";

/** The Graph API version Instagram and Facebook calls are written against; Meta keeps each for about two years. */
export const GRAPH_VERSION = "v23.0";

const metaErrorSchema = z.looseObject({
  error: z.looseObject({ message: z.string().optional(), code: z.number().optional(), error_subcode: z.number().optional(), type: z.string().optional() }),
});

/** Meta's error codes: 190 is a dead token, 4 / 17 / 32 / 613 / 80001-80014 are rate limits, 1 / 2 are its own hiccups. */
export function metaError(env: Pick<ProviderEnv, "now">, what: string) {
  return (res: Response, body: string): ProviderError => {
    let e: z.infer<typeof metaErrorSchema>["error"] | null = null;
    try {
      const p = metaErrorSchema.safeParse(JSON.parse(body));
      if (p.success) e = p.data.error;
    } catch {
      // not JSON: the HTTP status decides
    }
    if (!e) return classify(res, body, what, env.now());
    const text = `${what}: ${e.message ?? `error ${e.code}`}`;
    const code = e.code ?? 0;
    // 190 / 102: the token is dead; 10 / 200: a permission the person did not grant (reconnecting asks again)
    if (code === 190 || code === 102 || (e.type === "OAuthException" && (code === 10 || code === 200))) return new ProviderError("auth", text);
    if ([4, 17, 32, 613].includes(code) || (code >= 80001 && code <= 80014)) return new ProviderError("rate_limited", text, 3600);
    if (code === 1 || code === 2) return new ProviderError("transient", text);
    return res.status >= 500 ? new ProviderError("transient", text) : new ProviderError("rejected", text);
  };
}

/** One POST of the whole file to a rupload URL (Instagram containers, Facebook Reels): offset 0, the size, the bytes. */
export async function ruploadAll(input: PublishInput, url: string, what: string): Promise<void> {
  const res = await request(
    input.env,
    url,
    {
      method: "POST",
      headers: { authorization: `OAuth ${input.accessToken}`, offset: "0", file_size: String(input.video.size), "content-type": "application/octet-stream" },
      body: await input.video.read(0, input.video.size),
      timeoutMs: 600_000,
      signal: input.signal,
    },
    what,
  );
  if (!res.ok) throw metaError(input.env, what)(res, await res.text());
  await res.body?.cancel();
}

/**
 * A container's status (Instagram `status_code`, Threads `status`): FINISHED is ready to publish, PUBLISHED was
 * published, IN_PROGRESS still processing, ERROR / EXPIRED will never publish.
 */
export function containerState(status: string | undefined): "ready" | "published" | "processing" | "failed" {
  switch (status) {
    case "FINISHED":
      return "ready";
    case "PUBLISHED":
      return "published";
    case "ERROR":
    case "EXPIRED":
      return "failed";
    default:
      return "processing";
  }
}
