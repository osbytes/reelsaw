/**
 * The HTTP side every provider shares: one request helper with a timeout, responses parsed with zod (never cast), and
 * failures sorted into what the publish job does next (ProviderError.kind).
 */
import { truncate } from "@reelsaw/shared";
import type { z } from "zod";
import type { ProviderEnv } from "./types.js";

/**
 * What a failure means for the post:
 * - auth: the platform refused the account's tokens; the account must be reconnected (no retry)
 * - rate_limited: a limit was hit; try again after `retryAfterSec` (does not use up an attempt)
 * - transient: the network or the platform failed; retry with backoff
 * - rejected: the platform refused this post (too long, wrong format, policy); retrying will not help
 * - uncertain: the platform may already have the post; never posted again on Reelsaw's own
 */
type ProviderErrorKind = "auth" | "rate_limited" | "transient" | "rejected" | "uncertain";

export class ProviderError extends Error {
  constructor(
    readonly kind: ProviderErrorKind,
    message: string,
    readonly retryAfterSec: number | null = null,
    options?: ErrorOptions,
  ) {
    super(message, options);
    this.name = "ProviderError";
  }
}

const DEFAULT_TIMEOUT_MS = 60_000;

interface RequestInit2 {
  method?: string;
  headers?: Record<string, string>;
  /** sent as application/json */
  json?: unknown;
  /** sent as application/x-www-form-urlencoded */
  form?: Record<string, string>;
  body?: Uint8Array | string;
  /** sent as multipart/form-data (fetch writes the boundary) */
  formData?: FormData;
  timeoutMs?: number;
  signal?: AbortSignal;
}

/** One request. A network failure or timeout is a transient ProviderError; any HTTP status comes back as the Response. */
export async function request(env: Pick<ProviderEnv, "fetch">, url: string, init: RequestInit2, what: string): Promise<Response> {
  const headers: Record<string, string> = { ...init.headers };
  let body: RequestInit["body"] | undefined;
  if (init.json !== undefined) {
    headers["content-type"] = "application/json";
    body = JSON.stringify(init.json);
  } else if (init.form) {
    headers["content-type"] = "application/x-www-form-urlencoded";
    body = new URLSearchParams(init.form).toString();
  } else if (init.formData) body = init.formData;
  else if (init.body !== undefined) body = typeof init.body === "string" ? init.body : Buffer.from(init.body);
  const timeout = AbortSignal.timeout(init.timeoutMs ?? DEFAULT_TIMEOUT_MS);
  try {
    return await env.fetch(url, {
      method: init.method ?? (body === undefined ? "GET" : "POST"),
      headers,
      ...(body !== undefined ? { body } : {}),
      redirect: "manual",
      signal: init.signal ? AbortSignal.any([init.signal, timeout]) : timeout,
    });
  } catch (err) {
    if (init.signal?.aborted) throw err;
    const name = err instanceof Error ? err.name : "";
    const why = name === "TimeoutError" || name === "AbortError" ? "timed out" : `could not connect (${err instanceof Error ? err.message : String(err)})`;
    throw new ProviderError("transient", `${what}: ${why}`, null, { cause: err });
  }
}

/** Seconds to wait from Retry-After (seconds or a date) or X's x-rate-limit-reset (epoch seconds); null when neither says. */
export function retryAfterOf(res: Pick<Response, "headers">, now: Date): number | null {
  const ra = res.headers.get("retry-after");
  if (ra) {
    const n = Number(ra);
    if (Number.isFinite(n)) return Math.max(1, Math.ceil(n));
    const at = Date.parse(ra);
    if (Number.isFinite(at)) return Math.max(1, Math.ceil((at - now.getTime()) / 1000));
  }
  const reset = Number(res.headers.get("x-rate-limit-reset"));
  if (Number.isFinite(reset) && reset > 0) return Math.max(1, Math.ceil(reset - now.getTime() / 1000));
  return null;
}

/** The platform's own sentence from an error body (`error_description`, `error.message`, `message`, `detail`), bounded. */
export function errorText(body: string): string {
  try {
    const j: unknown = JSON.parse(body);
    const pick = (o: unknown, k: string): unknown => (o && typeof o === "object" && k in o ? Object.entries(o).find(([key]) => key === k)?.[1] : undefined);
    const nested = pick(j, "error");
    for (const v of [
      pick(j, "error_description"),
      pick(nested, "message"),
      pick(j, "message"),
      pick(j, "detail"),
      pick(j, "title"),
      typeof nested === "string" ? nested : undefined,
    ])
      if (typeof v === "string" && v.trim()) return truncate(v, 300);
  } catch {
    // not JSON: the text itself, below
  }
  return truncate(body.replace(/\s+/g, " "), 300);
}

/**
 * The default reading of a failed response: 401 auth, 429 rate limited, 408 / 5xx transient, other 4xx rejected.
 * Providers look at their own error codes first (YouTube's quotaExceeded is a 403) and fall back to this.
 */
export function classify(res: Pick<Response, "status" | "headers">, body: string, what: string, now: Date): ProviderError {
  const text = `${what}: ${res.status} ${errorText(body)}`.trim();
  if (res.status === 401) return new ProviderError("auth", text);
  if (res.status === 429) return new ProviderError("rate_limited", text, retryAfterOf(res, now) ?? 900);
  if (res.status === 408 || res.status >= 500) return new ProviderError("transient", text);
  return new ProviderError("rejected", text);
}

/** A response that must be 2xx, parsed with `schema`; anything else throws the classified error (or `onError`'s). */
export async function expectJson<S extends z.ZodType>(
  env: Pick<ProviderEnv, "now">,
  res: Response,
  schema: S,
  what: string,
  onError?: (res: Response, body: string) => ProviderError | null,
): Promise<z.infer<S>> {
  const body = await res.text();
  if (!res.ok) throw onError?.(res, body) ?? classify(res, body, what, env.now());
  let data: unknown;
  try {
    data = JSON.parse(body);
  } catch (err) {
    throw new ProviderError("transient", `${what}: the answer was not JSON`, null, { cause: err });
  }
  const parsed = schema.safeParse(data);
  if (!parsed.success) throw new ProviderError("rejected", `${what}: unexpected answer (${truncate(parsed.error.message, 200)})`);
  return parsed.data;
}

/** A response that must be 2xx; its body is dropped. */
export async function expectOk(env: Pick<ProviderEnv, "now">, res: Response, what: string, onError?: (res: Response, body: string) => ProviderError | null) {
  if (res.ok) {
    await res.body?.cancel();
    return;
  }
  const body = await res.text();
  throw onError?.(res, body) ?? classify(res, body, what, env.now());
}

/** OAuth's `expires_in` (seconds) as a time, a minute early so a token is refreshed before it stops working. */
export const expiresAt = (now: Date, expiresIn: number | null | undefined): Date | null =>
  typeof expiresIn === "number" && expiresIn > 0 ? new Date(now.getTime() + (expiresIn - 60) * 1000) : null;

/**
 * The one step that makes the post public and cannot be asked twice safely (create the tweet, publish the container).
 * The checkpoint records that it began before the request goes out; an attempt that finds it begun without an answer
 * cannot know whether the platform took it, so it stops as uncertain rather than posting a second copy.
 */
export async function createOnce<T>(
  input: { checkpoint: Record<string, unknown> | null; save(c: Record<string, unknown>): Promise<void> },
  what: string,
  create: () => Promise<T>,
): Promise<T> {
  if (cpTrue(input.checkpoint, "creating"))
    throw new ProviderError("uncertain", `${what} was sent, but no answer was recorded; check the account before posting again.`);
  input.checkpoint = { ...input.checkpoint, creating: true };
  await input.save(input.checkpoint);
  try {
    return await create();
  } catch (err) {
    // a refusal (4xx with a reason) or a failure before the request went out means nothing was posted: try again later
    if (err instanceof ProviderError && err.kind !== "transient") {
      input.checkpoint = { ...input.checkpoint, creating: false };
      await input.save(input.checkpoint);
    }
    throw err;
  }
}

/** A checkpoint as stored (JSON an attempt wrote); null when it is not an object. */
export function parseCheckpoint(s: string): Record<string, unknown> | null {
  try {
    const v: unknown = JSON.parse(s);
    return v && typeof v === "object" && !Array.isArray(v) ? Object.fromEntries(Object.entries(v)) : null;
  } catch {
    return null;
  }
}

/** Checkpoint fields of a type, or undefined (checkpoints are JSON a previous attempt wrote). */
type Cp = Record<string, unknown> | null;
export const cpString = (c: Cp, key: string): string | undefined => {
  const v = c?.[key];
  return typeof v === "string" ? v : undefined;
};
export const cpNumber = (c: Cp, key: string): number | undefined => {
  const v = c?.[key];
  return typeof v === "number" ? v : undefined;
};
export const cpTrue = (c: Cp, key: string): boolean => c?.[key] === true;
export const cpStrings = (c: Cp, key: string): string[] | undefined => {
  const v = c?.[key];
  return Array.isArray(v) && v.every((x) => typeof x === "string") ? v : undefined;
};
