/**
 * Pool of yt-dlp egress candidates (a home Pi, a cheap VPS, a paid residential proxy, or this
 * server's own IP).
 *
 * Two independent knobs — they are never multiplied into one score:
 *
 *   - **priority** (the operator, HAProxy `backup` / Envoy priority levels): which candidate to
 *     prefer. Higher is tried first. It never changes at runtime. A more reliable expensive proxy
 *     cannot overtake a cheaper one that is still healthy.
 *   - **reliability** (runtime, Polly circuit breaker): consecutive proxy faults open the circuit
 *     so that candidate is skipped while it cools, then the operator ranking applies again among
 *     whoever is closed. Implemented with [cockatiel](https://github.com/connor4312/cockatiel)
 *     (`ConsecutiveBreaker` + `bulkhead`), not a custom cooldown.
 *
 * yt-dlp itself takes one `--proxy` and will not rotate ([yt-dlp#10718](https://github.com/yt-dlp/yt-dlp/issues/10718)).
 * Dedicated "proxy pool" packages tend to rank by success rate, which would burn the paid proxy
 * whenever the Pi blips — the opposite of the COGS goal.
 *
 * Spec (`YTDLP_PROXY`, one URL or a comma- / newline-separated pool):
 *   `[id=]<url-or-direct>[;priority=N][;concurrency=N]`
 * A bare URL is still one candidate (priority 100). `direct` = no `--proxy` (this server's IP).
 * `socks5h` resolves DNS on the proxy, which is what you want when the exit is a home IP.
 * `{session}` in a URL is replaced with a fresh id on every download (and every retry): one
 * yt-dlp process stays pinned to that exit IP; the next process gets a different one. That is
 * how a residential gateway (DataImpulse `sessid.{session}`) should be used — not a dashboard-wide
 * sticky login, which makes every ingest share one IP until YouTube flags it.
 * URLs never appear in logs; only `id`. A failed attempt logs yt-dlp's reason with the login scrubbed (`failureReason`).
 */
import { randomBytes } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import {
  BrokenCircuitError,
  CircuitState,
  ConsecutiveBreaker,
  ExponentialBackoff,
  bulkhead,
  circuitBreaker,
  handleWhen,
  isBrokenCircuitError,
  isBulkheadRejectedError,
  isTaskCancelledError,
  type BulkheadPolicy,
  type CircuitBreakerPolicy,
} from "cockatiel";
import type { Logger } from "./log.js";
import { openProxyBridge } from "./proxy-bridge.js";
import { count, gauge, histogram } from "./metrics.js";
import { classifyYtdlpError, fatalYtdlpLine } from "./ytdlp-errors.js";
import { scrubOutboundText } from "./report/redact.js";

export { classifyYtdlpError, type YtdlpErrorKind } from "./ytdlp-errors.js";

const SCHEMES = new Set(["http:", "https:", "socks4:", "socks4a:", "socks5:", "socks5h:"]);
const NEVER_ABORT = new AbortController().signal;
const ATTR = /;(priority|concurrency)=(-?\d+)\s*$/i;
const NAMED_DIRECT = /^(?:([\w.-]+)=)?direct$/i;
const NAMED_URL = /^([\w.-]+)=(https?|socks5h?|socks4a?):\/\//i;

export const PROXY_FAULTS_BEFORE_OPEN = 2;
export const PROXY_COOLDOWN_CAP_MS = 15 * 60 * 1000;
export const PROXY_RESULT_WINDOW = 20;
/** Replaced in a proxy URL on every download so a residential gateway can pin that process to one IP. */
export const PROXY_SESSION_TOKEN = "{session}";

export interface ProxyCandidate {
  id: string;
  /** null = direct (no --proxy) */
  url: string | null;
  /** operator preference; higher is tried first among currently-healthy candidates */
  priority: number;
  /** max in-flight downloads through this candidate; 0 = unlimited */
  concurrency: number;
}

export type ProxyCircuit = "closed" | "open" | "halfOpen" | "isolated";

export interface ProxySnapshot {
  id: string;
  /** hostname only, never userinfo */
  host: string;
  priority: number;
  concurrency: number;
  /** a new exit on every download (`{session}` in the URL), so a block on one says little about the next */
  rotates: boolean;
  inFlight: number;
  /** false while the circuit is open (cooling after consecutive faults) */
  healthy: boolean;
  circuit: ProxyCircuit;
  successes: number;
  faults: number;
  /** last-N successes / (successes+faults); display only, not used to rank */
  successRate: number | null;
}

/** One attempt's candidate: `url` has `{session}` filled (null = direct), `args` is `--proxy <url>` or nothing. */
interface ProxyChoice {
  id: string;
  url: string | null;
  args: string[];
}

export interface YtdlpProxyPool {
  readonly size: number;
  snapshot(): { next: string | null; candidates: ProxySnapshot[] };
  /**
   * Run `fn` through the highest-priority healthy candidate, then the next, and so on.
   * Proxy faults cool that candidate and continue; content errors and abort stop the walk.
   */
  run<T>(
    fn: (choice: ProxyChoice, signal: AbortSignal) => Promise<T>,
    signal?: AbortSignal,
    opts?: { accept?: (c: ProxyCandidate) => boolean },
  ): Promise<{ value: T; id: string }>;
}

/**
 * Whether a `--download-sections` download can go through this candidate. yt-dlp hands sections to ffmpeg, which
 * honours only `http://` proxies: with any other scheme it connects straight to the media host from this server's
 * IP, while the media URL yt-dlp resolved is signed for the proxy's exit, so the site refuses it. `https://` works
 * through a localhost bridge (`withFfmpegProxy`); SOCKS cannot.
 */
export const ffmpegCanUse = (c: Pick<ProxyCandidate, "url">) => c.url === null || /^https?:/i.test(c.url);

/**
 * Run `fn` with the `--proxy` value ffmpeg will really use for `url` (a candidate URL, `{session}` already filled):
 * direct and an `http://` proxy without credentials as they are; `https://`, and `http://` with credentials, through a
 * localhost bridge that is closed afterwards (ffmpeg can't speak TLS to a proxy, and only sends credentials after a
 * `407` challenge, which some proxies never give: proxy-bridge.ts). The one place a section download picks its
 * proxy, so ffmpeg and yt-dlp always leave through the same exit.
 */
export async function withFfmpegProxy<T>(url: string | null, fn: (proxy: string | null) => Promise<T>): Promise<T> {
  if (!ffmpegCanUse({ url })) throw new NoEligibleProxyError(NO_SECTION_PROXY);
  if (url === null || (/^http:/i.test(url) && !hasCredentials(url))) return fn(url);
  const bridge = await openProxyBridge(url);
  try {
    return await fn(bridge.url);
  } finally {
    await bridge.close();
  }
}

function hasCredentials(url: string): boolean {
  try {
    const u = new URL(url);
    return u.username !== "" || u.password !== "";
  } catch {
    return false;
  }
}

const NO_SECTION_PROXY = "YTDLP_PROXY: no candidate can serve this download (section downloads need an HTTP(S) proxy or direct)";

/** No candidate in the pool may serve this download (`accept` refused them all): a configuration answer, not a fault. */
export class NoEligibleProxyError extends Error {}

/** Hostname for logs and the CLI; never the URL (it may carry a password). */
export function proxyHost(url: string | null): string {
  if (!url) return "direct";
  try {
    return new URL(url).host || "proxy";
  } catch {
    return "proxy";
  }
}

export function parseYtdlpProxies(spec: string): ProxyCandidate[] {
  const out: ProxyCandidate[] = [];
  const seenId = new Set<string>();
  const seenUrl = new Set<string>();
  for (const raw of spec.split(/[,\n]/)) {
    const part = raw.trim();
    if (!part) continue;
    const c = parseEntry(part);
    if (seenId.has(c.id)) throw new Error(`YTDLP_PROXY: duplicate id "${c.id}"`);
    const urlKey = c.url ?? "direct";
    if (seenUrl.has(urlKey)) throw new Error(`YTDLP_PROXY: duplicate URL for "${c.id}"`);
    seenId.add(c.id);
    seenUrl.add(urlKey);
    out.push(c);
  }
  return out;
}

function parseEntry(part: string): ProxyCandidate {
  let rest = part;
  let priority = 100;
  let concurrency = 0;
  for (;;) {
    const m = ATTR.exec(rest);
    if (!m) break;
    const key = m[1]!.toLowerCase();
    const n = Number(m[2]);
    if (!Number.isInteger(n) || (key === "concurrency" && n < 0)) {
      throw new Error(`YTDLP_PROXY: "${mask(part)}" has a bad ${key} (integer${key === "concurrency" ? " ≥ 0" : ""})`);
    }
    if (key === "priority") priority = n;
    else concurrency = n;
    rest = rest.slice(0, m.index).trim();
  }
  const direct = NAMED_DIRECT.exec(rest);
  if (direct) return { id: direct[1] ?? "direct", url: null, priority, concurrency };
  let id: string;
  let url: string;
  const named = NAMED_URL.exec(rest);
  if (named) {
    id = named[1]!;
    url = rest.slice(named[1]!.length + 1);
  } else {
    url = rest;
    id = idFromUrl(url);
  }
  return { id, url: parseProxyUrl(url, part), priority, concurrency };
}

function parseProxyUrl(url: string, part: string): string {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new Error(`YTDLP_PROXY: "${mask(part)}" is not a proxy URL (http, https, socks4, socks4a, socks5, socks5h) or "direct"`);
  }
  if (!SCHEMES.has(parsed.protocol) || !parsed.hostname) {
    throw new Error(`YTDLP_PROXY: "${mask(part)}" is not a proxy URL (http, https, socks4, socks4a, socks5, socks5h) or "direct"`);
  }
  return url;
}

function idFromUrl(url: string): string {
  const host = proxyHost(url);
  const id = host.replace(/[^\w.-]+/g, "-").replace(/^-+|-+$/g, "");
  if (!id) throw new Error(`YTDLP_PROXY: could not derive an id from "${mask(url)}"; write id=url`);
  return id;
}

/** Drop userinfo so a parse error cannot echo a password. */
function mask(s: string): string {
  return s.replace(/\/\/([^/?#]*@)/g, "//");
}

/**
 * 10 hex chars, no punctuation: safe inside a proxy username or password, and within every
 * gateway's id limit (DataImpulse `sessid.{session}`; Evomi `session-{session}` takes 6–10).
 */
export function newProxySession(): string {
  return randomBytes(5).toString("hex");
}

/** Fill `{session}` in a stored URL. Unchanged when the token is absent (a Pi, a static login). */
export function applyProxySession(url: string, session = newProxySession()): string {
  return url.includes(PROXY_SESSION_TOKEN) ? url.replaceAll(PROXY_SESSION_TOKEN, session) : url;
}

function choiceOf(c: ProxyCandidate): ProxyChoice {
  const url = c.url === null ? null : applyProxySession(c.url);
  return { id: c.id, url, args: url === null ? [] : ["--proxy", url] };
}

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

const REASON_MAX = 500;

/**
 * Why an attempt through a candidate failed, fit for a log line: yt-dlp's fatal `ERROR:` line (or the tail of the
 * error when there is none, as when ffmpeg refused a section), with the candidate's login and any signed-URL query
 * scrubbed. Without it an operator sees only "proxy failed" and cannot tell a bot check from a 403 on the media URL.
 */
export function failureReason(text: string, candidateUrl: string | null): string {
  const fatal = fatalYtdlpLine(text);
  const ffmpeg = fatal && FFMPEG_EXIT.test(fatal) ? ffmpegReason(text) : undefined;
  const reason = ffmpeg ? `${fatal} (${ffmpeg})` : (fatal ?? text.trim().slice(-REASON_MAX));
  return scrubOutboundText(reason, proxyLogin(candidateUrl)).slice(0, REASON_MAX);
}

/** yt-dlp's fatal line when ffmpeg, which fetches `--download-sections` itself, failed: it names no reason of its own */
const FFMPEG_EXIT = /^ERROR: ffmpeg exited with code/i;
/** yt-dlp's own lines (`[download] Got error …`, `WARNING:`, `ERROR:`); ffmpeg's are `[https @ 0x…] …` or bare */
const YTDLP_LINE = /^(?:\[[\w:]+\] |(?:ERROR|WARNING):)/i;
const FFMPEG_ERROR_WORDS = /error|fail|refused|denied|forbidden|invalid|unable|timed out|returned \d{3}|not found/i;

/** A URL up to its host, and the rest of it (a trailing `:` or `.` is the sentence's, not the URL's). */
const URL_REST = /(https?:\/\/[^\s/?#]+)[/?#]\S*?(?=[:.]?(?:\s|$))/gi;
/** The end of a signed URL whose start was cut off (CommandError keeps the tail of stderr): no word is this long. */
const URL_TAIL = /\S{100,}?(?=[:.]?(?:\s|$))/g;

/**
 * The last line ffmpeg printed about why it stopped (a 407 from the proxy, a 403 on the media URL, a TLS failure).
 * Media URLs keep only their host: ffmpeg 5 prints "<url>: Server returned 403 …", and a signed URL is longer than
 * REASON_MAX, so the reason after it would be cut off.
 */
function ffmpegReason(text: string): string | undefined {
  return text
    .split(/\r?\n|\r/)
    .map((l) => l.trim())
    .filter((l) => l && !YTDLP_LINE.test(l))
    .map((l) => l.replace(URL_REST, "$1").replace(URL_TAIL, "…"))
    .filter((l) => FFMPEG_ERROR_WORDS.test(l))
    .at(-1);
}

/** The username and password inside a candidate URL (the `{session}` token left in place), for scrubbing. */
function proxyLogin(url: string | null): string[] {
  if (!url) return [];
  try {
    const u = new URL(url);
    // a username with `{session}` is filled per attempt: what is around the token is the login
    return [u.username, u.password].flatMap((v) => decodeURIComponent(v).split(PROXY_SESSION_TOKEN)).filter(Boolean);
  } catch {
    return [];
  }
}

function circuitOf(state: CircuitState): ProxyCircuit {
  switch (state) {
    case CircuitState.Closed:
      return "closed";
    case CircuitState.Open:
      return "open";
    case CircuitState.HalfOpen:
      return "halfOpen";
    default:
      return "isolated";
  }
}

interface Slot {
  candidate: ProxyCandidate;
  breaker: CircuitBreakerPolicy;
  bulkhead: BulkheadPolicy | null;
  results: boolean[];
}

const proxyFaults = handleWhen((err) => classifyYtdlpError(err.message) === "proxy");

export function createYtdlpProxyPool(
  candidates: ProxyCandidate[],
  opts: { halfOpenAfter?: number; faultsBeforeOpen?: number; slotWaitMs?: number; log?: Logger } = {},
): YtdlpProxyPool {
  const halfOpenAfter = opts.halfOpenAfter ?? new ExponentialBackoff({ initialDelay: 30_000, maxDelay: PROXY_COOLDOWN_CAP_MS });
  const faultsBeforeOpen = opts.faultsBeforeOpen ?? PROXY_FAULTS_BEFORE_OPEN;
  const slotWaitMs = opts.slotWaitMs ?? 50;
  const log = opts.log;

  const slots: Slot[] = candidates.map((candidate) => {
    const breaker = circuitBreaker(proxyFaults, {
      halfOpenAfter,
      breaker: new ConsecutiveBreaker(faultsBeforeOpen),
    });
    const bulkheadPolicy = candidate.concurrency > 0 ? bulkhead(candidate.concurrency, 0) : null;
    const slot: Slot = { candidate, breaker, bulkhead: bulkheadPolicy, results: [] };
    breaker.onSuccess(() => remember(slot, true));
    breaker.onFailure((ev) => {
      if (ev.handled) remember(slot, false);
    });
    breaker.onStateChange((state) =>
      count(
        "reelsaw.ytdlp.proxy.circuit.changes",
        1,
        "{change}",
        { proxy: candidate.id, state: circuitOf(state) },
        "yt-dlp proxy circuit transitions (open = cooling after consecutive faults)",
      ),
    );
    return slot;
  });

  const healthy = (s: Slot) => s.breaker.state === CircuitState.Closed || s.breaker.state === CircuitState.HalfOpen;
  const hasSlot = (s: Slot) => !s.bulkhead || s.bulkhead.executionSlots > 0;
  const rank = (a: Slot, b: Slot) => b.candidate.priority - a.candidate.priority || a.candidate.id.localeCompare(b.candidate.id);
  /** attempts in progress per candidate, for the in-flight gauge (a bulkhead only counts capped candidates) */
  const running = new Map<string, number>();
  if (slots.length) registerProxyGauges(slots);

  /** One yt-dlp process through one candidate: its wall time and how it ended, by proxy. */
  async function attempt<T>(id: string, panic: boolean, work: () => Promise<T>): Promise<T> {
    const t0 = performance.now();
    let outcome: string = "ok";
    running.set(id, (running.get(id) ?? 0) + 1);
    try {
      return await work();
    } catch (err) {
      outcome = isBulkheadRejectedError(err)
        ? "busy"
        : isBrokenCircuitError(err)
          ? "circuit_open"
          : isTaskCancelledError(err)
            ? "abort"
            : classifyYtdlpError(errorText(err));
      throw err;
    } finally {
      running.set(id, (running.get(id) ?? 1) - 1);
      const attrs = { proxy: id, outcome, panic };
      count("reelsaw.ytdlp.attempts", 1, "{attempt}", attrs, "yt-dlp attempts per proxy candidate, by outcome (busy and circuit_open never started a process)");
      if (outcome !== "busy" && outcome !== "circuit_open")
        histogram("reelsaw.ytdlp.attempt.duration", (performance.now() - t0) / 1000, "s", attrs, "Wall time of one yt-dlp process through one proxy candidate");
    }
  }

  /** Operator ranking only. An open circuit is a fail-fast skip inside `execute`, not a re-rank. */
  function ordered(exclude: ReadonlySet<string>): Slot[] {
    return slots.filter((s) => !exclude.has(s.candidate.id) && hasSlot(s)).sort(rank);
  }

  function snapOf(s: Slot): ProxySnapshot {
    const faults = s.results.filter((ok) => !ok).length;
    const successes = s.results.filter((ok) => ok).length;
    return {
      id: s.candidate.id,
      host: proxyHost(s.candidate.url),
      priority: s.candidate.priority,
      concurrency: s.candidate.concurrency,
      rotates: s.candidate.url?.includes(PROXY_SESSION_TOKEN) ?? false,
      inFlight: s.bulkhead ? s.candidate.concurrency - s.bulkhead.executionSlots : 0,
      healthy: healthy(s),
      circuit: circuitOf(s.breaker.state),
      successes,
      faults,
      successRate: s.results.length ? successes / s.results.length : null,
    };
  }

  return {
    size: slots.length,
    snapshot() {
      const walk = ordered(new Set());
      const next = walk.find(healthy) ?? walk[0];
      return { next: next?.candidate.id ?? null, candidates: slots.map(snapOf) };
    },
    async run(fn, signal, opts) {
      const t0 = performance.now();
      const state = { fallback: false };
      let proxy = "none";
      let outcome = "ok";
      try {
        const skip = opts?.accept ? slots.filter((s) => !opts.accept!(s.candidate)).map((s) => s.candidate.id) : [];
        if (skip.length === slots.length) throw new NoEligibleProxyError(NO_SECTION_PROXY);
        const out = await walk(fn, signal, state, skip);
        proxy = out.id;
        return out;
      } catch (err) {
        outcome = signal?.aborted ? "abort" : classifyYtdlpError(errorText(err));
        throw err;
      } finally {
        histogram(
          "reelsaw.ytdlp.download.duration",
          (performance.now() - t0) / 1000,
          "s",
          { proxy, outcome, fallback: state.fallback },
          "One yt-dlp download through the proxy pool, waits and fallbacks included; proxy is the candidate that served it",
        );
      }
    },
  };

  async function walk<T>(
    fn: (choice: ProxyChoice, signal: AbortSignal) => Promise<T>,
    signal: AbortSignal | undefined,
    state: { fallback: boolean },
    skip: string[] = [],
  ): Promise<{ value: T; id: string }> {
    const exclude = new Set<string>(skip);
    let lastErr: unknown;
    let usedFallback = false;
    for (;;) {
      signal?.throwIfAborted();
      const walk = ordered(exclude);
      if (!walk.length) {
        const busy = slots.some((s) => !exclude.has(s.candidate.id) && !hasSlot(s));
        if (busy) {
          // an abort ends the wait early; the loop then throws the signal's own reason (throwIfAborted)
          await sleep(slotWaitMs, undefined, { signal }).catch(() => undefined);
          continue;
        }
        if (lastErr !== undefined) throw lastErr;
        throw new Error("YTDLP_PROXY: no candidate available");
      }
      let skippedBusy = false;
      for (const slot of walk) {
        signal?.throwIfAborted();
        const id = slot.candidate.id;
        try {
          const value = await attempt(id, false, () =>
            slot.breaker.execute(async (ctx) => {
              if (slot.bulkhead) return slot.bulkhead.execute(() => fn(choiceOf(slot.candidate), ctx.signal), ctx.signal);
              return fn(choiceOf(slot.candidate), ctx.signal);
            }, signal),
          );
          if (usedFallback) log?.warn({ proxyId: id, skipped: [...exclude] }, "yt-dlp proxy fallback");
          else log?.debug({ proxyId: id }, "yt-dlp proxy ok");
          return { value, id };
        } catch (err) {
          if (isTaskCancelledError(err) || signal?.aborted) throw err;
          if (isBulkheadRejectedError(err)) {
            skippedBusy = true;
            continue;
          }
          if (isBrokenCircuitError(err)) {
            // still cooling: try the next-priority candidate rather than wait
            continue;
          }
          lastErr = err;
          const kind = classifyYtdlpError(errorText(err));
          if (kind === "content" || kind === "abort") throw err;
          exclude.add(id);
          usedFallback = state.fallback = true;
          const hasNext = slots.some((s) => !exclude.has(s.candidate.id));
          log?.warn(
            { proxyId: id, kind, reason: failureReason(errorText(err), slot.candidate.url) },
            hasNext ? "yt-dlp proxy failed, trying next" : "yt-dlp proxy failed",
          );
        }
      }
      if (skippedBusy) {
        // an abort ends the wait early; the loop then throws the signal's own reason (throwIfAborted)
        await sleep(slotWaitMs, undefined, { signal }).catch(() => undefined);
        continue;
      }
      // every remaining circuit is open and halfOpenAfter has not elapsed: last resort, bypass
      // the breaker on the highest-priority candidate so a download is not stuck until cooldown
      const panic = [...slots].filter((s) => !exclude.has(s.candidate.id)).sort(rank)[0];
      if (panic && lastErr === undefined) {
        const id = panic.candidate.id;
        log?.warn({ proxyId: id }, "yt-dlp proxy all cooling, trying anyway");
        try {
          const value = await attempt(id, true, () => fn(choiceOf(panic.candidate), signal ?? NEVER_ABORT));
          return { value, id };
        } catch (err) {
          lastErr = err;
          const kind = classifyYtdlpError(errorText(err));
          if (kind === "content" || kind === "abort") throw err;
          exclude.add(id);
          state.fallback = true;
          continue;
        }
      }
      if (lastErr !== undefined) throw lastErr;
      throw new BrokenCircuitError();
    }
  }

  function registerProxyGauges(all: Slot[]) {
    gauge(
      "reelsaw.ytdlp.proxy.healthy",
      "1",
      () => all.map((s) => [healthy(s) ? 1 : 0, { proxy: s.candidate.id }]),
      "1 while the candidate's circuit is closed or half-open, 0 while it cools",
    );
    gauge(
      "reelsaw.ytdlp.proxy.in_flight",
      "{download}",
      () => all.map((s) => [running.get(s.candidate.id) ?? 0, { proxy: s.candidate.id }]),
      "yt-dlp processes running through the candidate in this process",
    );
    gauge(
      "reelsaw.ytdlp.proxy.success_rate",
      "1",
      () => all.filter((s) => s.results.length).map((s) => [s.results.filter(Boolean).length / s.results.length, { proxy: s.candidate.id }]),
      `Successes over the candidate's last ${PROXY_RESULT_WINDOW} proxy results`,
    );
  }
}

function remember(slot: Slot, ok: boolean) {
  slot.results.push(ok);
  if (slot.results.length > PROXY_RESULT_WINDOW) slot.results.shift();
}
