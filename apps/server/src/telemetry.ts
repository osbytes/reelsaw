/**
 * Error reporting (Sentry) and product analytics (PostHog), both optional and off unless their keys are set:
 * nothing is initialised, nothing is sent, no code path changes. When OpenTelemetry is aimed at Sentry and
 * metrics are on, this also sends Sentry Application Metrics (Sentry has no OTLP metrics ingest): runtime
 * gauges, and everything metrics.ts records.
 * Errors reach Sentry through the logger: every `error` or `fatal` line with an `err` is reported, tagged with
 * the line's ids (log.ts, setErrorSink), so "a person must act" is one decision, made where the line is logged.
 * Product events are explicit `capture` calls where the facts are known: committed project events (uow.ts),
 * sign-ups and approvals (auth.ts, accounts.ts), requests, refusals, downloads and MCP calls (http.ts, mcp.ts),
 * billing transitions (ee/billing) and abuse flags (abuse.ts). The browser gets the public keys from
 * `system.status` and its own init (apps/web/src/lib/telemetry.ts).
 *
 * With SENTRY_PROFILE_SESSION_SAMPLE_RATE, a sampled process also sends continuous CPU profiles (@sentry/profiling-node,
 * `manual` lifecycle: the profiler runs from boot to shutdown). Not the `trace` lifecycle: that starts a profile with a
 * Sentry span, and Sentry's tracer is off here (OpenTelemetry owns spans), so it would never record.
 *
 * Identity: the user id is the distinct id, with role and plan as person properties; no email or name goes to
 * either service. Prompts, transcripts and media never leave through here; event properties are ids, counts and names.
 */
import { createRequire } from "node:module";
import * as Sentry from "@sentry/node";
import { PostHog } from "posthog-node";
import type { Config } from "./config.js";
import { setErrorSink, type Logger } from "./log.js";
import { readGauges, setMetricSink, type MetricSink } from "./metrics.js";
import { otel } from "./otel.js";
import { POSTHOG_PROXY_PATH, posthogHosts } from "./posthog-proxy.js";

/**
 * What the Sentry SDK may collect on its own. Its defaults (SDK 11) take the client's address, every request header,
 * cookies, bodies and query strings; addresses stay in the local log only (docs/CONFIG.md, "Telemetry"), and a
 * request's headers and body carry sessions, keys and user content.
 */
export const SENTRY_DATA_COLLECTION = {
  userInfo: false,
  cookies: false,
  httpHeaders: false,
  httpBodies: [],
  urlQueryParams: false,
  genAI: { inputs: false, outputs: false },
} satisfies NonNullable<Parameters<typeof Sentry.init>[0]>["dataCollection"];

/** The last line before an event leaves: whatever an integration still attached about the person or the request. */
export function scrubSentryEvent<E extends Sentry.ErrorEvent>(event: E): E {
  if (event.user) {
    const { ip_address: _ip, email: _email, username: _name, geo: _geo, ...rest } = event.user;
    event.user = rest;
  }
  if (event.request) {
    const { headers: _h, cookies: _c, data: _d, query_string: _q, env: _e, ...rest } = event.request;
    event.request = rest;
  }
  return event;
}

export interface TelemetryPublic {
  /** replaysOnErrorSampleRate: share of browser errors that keep a masked replay of the moments before them (0 = none) */
  sentry: { dsn: string; environment: string; release: string; replaysOnErrorSampleRate: number } | null;
  /** host: where posthog-js sends (POSTHOG_PROXY_PATH on this origin with POSTHOG_PROXY); uiHost: the PostHog app, for its toolbar */
  posthog: { key: string; host: string; uiHost: string } | null;
}

/** How often a monitored loop checks in: a crontab (UTC) or every N minutes. */
export type CheckInSchedule = { type: "crontab"; value: string; maxRuntimeMin?: number } | { type: "interval"; minutes: number };

export interface Telemetry {
  enabled: { sentry: boolean; posthog: boolean };
  /** what the browser needs: public values only */
  public: TelemetryPublic;
  /** a product event for one account */
  capture(event: string, distinctId: string, properties?: Record<string, unknown>): void;
  identify(distinctId: string, properties: Record<string, unknown>): void;
  /**
   * A Sentry cron check-in for something that must keep happening (worker heartbeat, reconciler tick, daily billing
   * reconcile). The monitor is created on the first check-in from `schedule`; Sentry alerts when one is missed.
   */
  checkIn(monitor: string, status: "ok" | "error", schedule: CheckInSchedule): void;
  /** flush what is queued (shutdown) */
  shutdown(): Promise<void>;
}

/** Sentry's own collector interval, unless OTEL_METRIC_EXPORT_INTERVAL is a sane number. Below 1s the SDK clamps and warns. */
function metricIntervalMs(): number {
  const n = Number(process.env["OTEL_METRIC_EXPORT_INTERVAL"] ?? 30_000);
  return Number.isFinite(n) && n >= 1000 ? n : 30_000;
}

/** OTel UCUM units as Sentry names them; anything else (`{token}`, `USD`) passes through. */
export function sentryUnit(unit: string): string {
  return (
    ({ s: "second", ms: "millisecond", By: "byte", "By/s": "byte/second", "1": "ratio" } as Record<string, string>)[unit] ?? unit.replace(/^\{(.+)\}$/, "$1")
  );
}

/**
 * The profiler integration, loaded only when profiling is on: it is a native module, so a process that does not profile
 * never loads it, and a platform without a prebuilt binary logs a warning and runs without profiles instead of failing boot.
 */
function loadProfiling(log: Logger): typeof import("@sentry/profiling-node").nodeProfilingIntegration | null {
  try {
    const { nodeProfilingIntegration } = createRequire(import.meta.url)("@sentry/profiling-node") as typeof import("@sentry/profiling-node");
    return nodeProfilingIntegration;
  } catch (err) {
    log.warn({ err }, "the Sentry profiler could not load on this platform; running without profiles");
    return null;
  }
}

const sentryMetricSink: MetricSink = {
  count: (name, value, unit, attributes) => Sentry.metrics.count(name, value, { unit: sentryUnit(unit), attributes }),
  distribution: (name, value, unit, attributes) => Sentry.metrics.distribution(name, value, { unit: sentryUnit(unit), attributes }),
  gauge: (name, value, unit, attributes) => Sentry.metrics.gauge(name, value, { unit: sentryUnit(unit), attributes }),
};

export function createTelemetry(
  config: Pick<
    Config,
    | "SENTRY_DSN"
    | "SENTRY_ENVIRONMENT"
    | "SENTRY_REPLAYS_ON_ERROR_SAMPLE_RATE"
    | "SENTRY_PROFILE_SESSION_SAMPLE_RATE"
    | "POSTHOG_KEY"
    | "POSTHOG_HOST"
    | "POSTHOG_PROXY"
    | "REELSAW_VERSION"
    | "NODE_ENV"
  >,
  log: Logger,
): Telemetry {
  const release = `reelsaw@${config.REELSAW_VERSION}`;
  const environment = config.SENTRY_ENVIRONMENT ?? (config.NODE_ENV === "production" ? "production" : "development");
  const sentry = !!config.SENTRY_DSN;
  // Sentry has no OTLP metrics endpoint. With the exporter pointed at Sentry and metrics left on,
  // runtime gauges and the application metrics go through the DSN. Tracing stays on the OTLP exporter.
  const sentryMetrics = sentry && otel.sentryMetrics;
  if (otel.sentryMetrics && !sentry) log.warn("Sentry OTLP does not accept metrics, and SENTRY_DSN is unset, so metrics are not exported");
  const profiling = sentry && config.SENTRY_PROFILE_SESSION_SAMPLE_RATE > 0 ? loadProfiling(log) : null;
  if (sentry) {
    Sentry.init({
      dsn: config.SENTRY_DSN,
      environment,
      release,
      // OpenTelemetry owns spans. Leave Sentry's tracer off so the same request is not sent twice.
      tracesSampleRate: 0,
      enableOpenTelemetrySetup: false,
      dataCollection: SENTRY_DATA_COLLECTION,
      beforeSend: scrubSentryEvent,
      ...(profiling ? { profileSessionSampleRate: config.SENTRY_PROFILE_SESSION_SAMPLE_RATE, profileLifecycle: "manual" as const } : {}),
      integrations: (defaults) => [
        ...defaults,
        ...(profiling ? [profiling()] : []),
        // Logs go out as OTLP (log.ts), not through pinoIntegration, so a line is not sent twice.
        ...(otel.enabled ? [Sentry.openTelemetryIntegration()] : []),
        ...(sentryMetrics ? [Sentry.nodeRuntimeMetricsIntegration({ collectionIntervalMs: metricIntervalMs() })] : []),
      ],
    });
    // a no-op in a process the session sample rate left out
    if (profiling) Sentry.profiler.startProfiler();
  }
  // metrics.ts records to the OTLP meter and, here, to Sentry; gauges are pushed on the collector's interval
  let gaugeTimer: NodeJS.Timeout | null = null;
  if (sentryMetrics) {
    setMetricSink(sentryMetricSink);
    gaugeTimer = setInterval(() => {
      for (const g of readGauges()) for (const [value, attributes] of g.readings) sentryMetricSink.gauge(g.name, value, g.unit, attributes);
    }, metricIntervalMs());
    gaugeTimer.unref();
  } else {
    setMetricSink(null);
  }
  // error and fatal lines with an `err` (log.ts) become Sentry events; the line's message and ids are the tags
  setErrorSink(
    sentry
      ? ({ err, level, tags }) => {
          Sentry.captureException(err, { level, tags });
        }
      : null,
  );
  const posthog = config.POSTHOG_KEY ? new PostHog(config.POSTHOG_KEY, { host: config.POSTHOG_HOST, flushAt: 20, flushInterval: 10_000 }) : null;
  if (posthog) posthog.on("error", (err: unknown) => log.warn({ err }, "posthog send failed"));
  if (sentry || posthog) log.info({ sentry, posthog: !!posthog, environment, release, sentryMetrics, profiling: !!profiling }, "telemetry on");
  return {
    enabled: { sentry, posthog: !!posthog },
    public: {
      sentry: sentry ? { dsn: config.SENTRY_DSN!, environment, release, replaysOnErrorSampleRate: config.SENTRY_REPLAYS_ON_ERROR_SAMPLE_RATE } : null,
      posthog: posthog
        ? { key: config.POSTHOG_KEY!, host: config.POSTHOG_PROXY ? POSTHOG_PROXY_PATH : config.POSTHOG_HOST, uiHost: posthogHosts(config.POSTHOG_HOST).ui }
        : null,
    },
    capture(event, distinctId, properties) {
      posthog?.capture({ distinctId, event, properties: { ...properties, $lib_custom: "reelsaw-server", release } });
    },
    identify(distinctId, properties) {
      posthog?.identify({ distinctId, properties });
    },
    checkIn(monitor, status, schedule) {
      if (!sentry) return;
      const slug = monitor
        .toLowerCase()
        .replace(/[^a-z0-9_-]+/g, "-")
        .slice(0, 50);
      Sentry.captureCheckIn(
        { monitorSlug: slug, status },
        schedule.type === "crontab"
          ? { schedule: { type: "crontab", value: schedule.value }, timezone: "UTC", checkinMargin: 10, maxRuntime: schedule.maxRuntimeMin ?? 60 }
          : { schedule: { type: "interval", value: schedule.minutes, unit: "minute" }, checkinMargin: Math.max(2, schedule.minutes) },
      );
    },
    async shutdown() {
      setMetricSink(null);
      setErrorSink(null);
      if (gaugeTimer) clearInterval(gaugeTimer);
      await posthog?.shutdown().catch(() => {});
      if (profiling) Sentry.profiler.stopProfiler();
      if (sentry) await Sentry.close(2000).catch(() => {});
    },
  };
}
