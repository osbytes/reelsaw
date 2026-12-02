/**
 * Runs the rights providers side by side, each with its own deadline, and folds what they found into one report.
 * Best effort by construction: a provider that throws or runs out of time becomes a `failed` outcome beside the others'
 * signals. Only the caller's own signal (the job being stopped) aborts the whole collection.
 */
import { z } from "zod";
import { callSignal } from "../pipeline/steps.js";
import { rightsSignalSchema, type ProviderOutcome, type RightsReport, type RightsSignal } from "@reelsaw/shared";
import { RIGHTS_VERSION, rankSignals, summarize, type ProviderDeps, type RightsProvider, type SourceFacts } from "./signals.js";

interface CollectOptions {
  now: Date;
  /** each provider's own deadline */
  timeoutMs: number;
  /** the deadline of a provider that calls the language model (modelCallTimeoutMs); default `timeoutMs` */
  modelTimeoutMs?: number;
  signal?: AbortSignal | undefined;
}

export async function collectRights(providers: readonly RightsProvider[], facts: SourceFacts, deps: ProviderDeps, opts: CollectOptions): Promise<RightsReport> {
  const results = await Promise.all(providers.map((p) => runOne(p, facts, deps, opts)));
  opts.signal?.throwIfAborted();
  const signals = rankSignals(results.flatMap((r) => r.signals));
  return {
    version: RIGHTS_VERSION,
    checkedAt: opts.now.toISOString(),
    videoId: facts.videoId,
    verdict: summarize(signals),
    signals,
    sources: results.map((r) => r.outcome),
    channelRef: facts.channelRefs[0] ?? null,
  };
}

const storedSignalsSchema = z.array(rightsSignalSchema.omit({ provider: true }));

async function runOne(
  p: RightsProvider,
  facts: SourceFacts,
  deps: ProviderDeps,
  opts: CollectOptions,
): Promise<{ outcome: ProviderOutcome; signals: RightsSignal[] }> {
  if (!p.applies(facts)) return { outcome: { provider: p.id, status: "skipped" }, signals: [] };
  const own = (found: Omit<RightsSignal, "provider">[]) => found.map((s) => ({ ...s, provider: p.id }));
  // a creator-level answer is kept per channel: reuse it while it is fresh
  const creatorRef = p.creator ? facts.channelRefs[0] : undefined;
  // an answer kept under another RIGHTS_VERSION means something else: it is a miss
  const cacheKey = `${p.id}@${RIGHTS_VERSION}`;
  if (creatorRef) {
    const hit = await deps.creatorCache.get(creatorRef, cacheKey).catch((err: unknown) => {
      // a cache we cannot read is a miss: the provider looks again
      deps.log.warn({ err, provider: p.id, ref: creatorRef }, "creator rights cache read failed");
      return null;
    });
    const stored = hit && hit.expiresAt > opts.now ? storedSignalsSchema.safeParse(hit.signals) : null;
    if (hit && stored?.success) {
      deps.log.debug({ provider: p.id, ref: creatorRef, checkedAt: hit.checkedAt }, "creator rights from cache");
      return {
        outcome: { provider: p.id, status: "ok", found: stored.data.length, cached: true, checkedAt: hit.checkedAt.toISOString() },
        signals: own(stored.data),
      };
    }
  }
  const deadlineMs = p.usesModel ? (opts.modelTimeoutMs ?? opts.timeoutMs) : opts.timeoutMs;
  const signal = callSignal(opts.signal, deadlineMs) ?? AbortSignal.timeout(deadlineMs);
  try {
    // a provider that ignores its signal still cannot hold the report past its deadline
    const found = await Promise.race([p.collect(facts, deps, signal), aborted(signal)]);
    if (creatorRef && p.creator) {
      // nothing found is an answer too; a failed look (below) is not kept
      const entry = { signals: found, checkedAt: opts.now, expiresAt: new Date(opts.now.getTime() + p.creator.ttlMs) };
      await deps.creatorCache
        .put(creatorRef, cacheKey, entry)
        .catch((err: unknown) => deps.log.warn({ err, provider: p.id, ref: creatorRef }, "creator rights cache write failed"));
    }
    return { outcome: { provider: p.id, status: "ok", found: found.length }, signals: own(found) };
  } catch (err) {
    // best effort: a source that could not be read is reported as failed, and the others still count
    const reason = signal.aborted && !opts.signal?.aborted ? "timed out" : err instanceof Error ? err.message : String(err);
    deps.log.warn({ err, provider: p.id }, "rights provider failed");
    return { outcome: { provider: p.id, status: "failed", reason }, signals: [] };
  }
}

function aborted(signal: AbortSignal): Promise<never> {
  return new Promise((_, reject) => {
    if (signal.aborted) reject(signal.reason);
    else signal.addEventListener("abort", () => reject(signal.reason), { once: true });
  });
}
