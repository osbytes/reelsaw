/**
 * Structured logging (pino). JSON lines on stdout by default, which is what log shippers, Docker
 * and 12-factor expect; human-readable when stdout is a terminal or LOG_FORMAT=pretty.
 * When OpenTelemetry is on, the pino auto-instrumentation stamps trace_id/span_id on every line,
 * and each line that passes its level is also exported to the OTLP logs endpoint, after pino's
 * own redaction. Prompt and transcript fields are removed from the export; secret values are
 * scrubbed by the same pass issue reports use.
 *
 * Conventions (the rule lives in docs/PRINCIPLES.md, "Logging"):
 *  - one root logger built in the composition root and injected (svc.log, ctx.log); modules derive
 *    `log.child({ module: "render", projectId, clipId })` so every line carries its ids
 *  - message is a short constant phrase; variable data goes in the object (`log.info({ cuts }, "cutting")`)
 *  - errors go in `err` so pino serialises the stack: `log.error({ err }, "render failed")`
 *  - levels: fatal = cannot continue; error = a person must act; warn = degraded or recovered;
 *    info = one countable line per milestone; debug = decisions and inputs; trace = per-item loops
 *  - an `error` or `fatal` line with an `err` is also an error report: when Sentry is on (telemetry.ts sets the
 *    sink), it goes there with the line's ids as tags. So a retry that will be tried again is `warn`, not `error`.
 *
 * Levels are a spec, `info,render=debug,http=warn`: a global level plus per-module overrides (the
 * `module` binding). The spec can be changed while running (`reelsaw log-level`), see LogControl.
 */
import { pino, type DestinationStream, type Logger, type LoggerOptions } from "pino";
import os from "node:os";
import { forwardPinoLine } from "./otel-log.js";
import { logFileFor, pruneOldLogs } from "./log-read.js";

export type { Logger };

export const LOG_LEVELS = ["trace", "debug", "info", "warn", "error", "fatal", "silent"] as const;
export type LogLevel = (typeof LOG_LEVELS)[number];

export interface LogConfig {
  /** `info`, or `info,render=debug,http=warn` (global level plus per-module overrides) */
  LOG_LEVEL?: string;
  LOG_FORMAT?: "json" | "pretty" | "auto";
  /** also write JSON lines here, rotated daily (7 kept), so logs survive container re-creation */
  LOG_FILE?: string | undefined;
  /** the process's worker id (config WORKER_ID); names its file under LOG_FILE, default `hostname:pid` */
  WORKER_ID?: string | undefined;
}

export interface LogLevels {
  global: LogLevel;
  modules: Record<string, LogLevel>;
}

/** An error line handed to error reporting: the error, the line's constant message and its id fields. */
export interface ErrorReport {
  err: unknown;
  message: string;
  level: "error" | "fatal";
  tags: Record<string, string>;
}
export type ErrorSink = (report: ErrorReport) => void;

let errorSink: ErrorSink | null = null;
/** Where `error` and `fatal` lines with an `err` also go (telemetry.ts, when SENTRY_DSN is set); null for nowhere. */
export function setErrorSink(sink: ErrorSink | null): void {
  errorSink = sink;
}

/**
 * The fields of a line (its own and its logger's bindings) that may become error-report tags: ids, names and
 * counts. Anything else on the line (an address, a subject, a reason sentence) stays in the log.
 */
const REPORT_TAG_KEYS = [
  "module",
  "requestId",
  "userId",
  "projectId",
  "clipId",
  "jobId",
  "queue",
  "stage",
  "step",
  "attempt",
  "tool",
  "route",
  "method",
  "procedure",
  "type",
  "code",
  "where",
  "driver",
  "status",
  "requeues",
  "uploadId",
  "subscriptionId",
  "priceId",
] as const;

/** Pure: the report for a logged line, or null when the line is not one (no `err`). */
export function errorReportOf(bindings: Record<string, unknown>, args: readonly unknown[], level: number): ErrorReport | null {
  const [first, second] = args;
  const fields: Record<string, unknown> =
    first instanceof Error ? { err: first } : first && typeof first === "object" ? (first as Record<string, unknown>) : {};
  if (fields["err"] === undefined || fields["err"] === null) return null;
  const message = typeof second === "string" ? second : typeof first === "string" ? first : "";
  const tags: Record<string, string> = {};
  for (const k of REPORT_TAG_KEYS) {
    const v = fields[k] ?? bindings[k];
    if (typeof v === "string" || typeof v === "number" || typeof v === "boolean") tags[k] = String(v).slice(0, 200);
  }
  if (message) tags["log"] = message.slice(0, 200);
  return { err: fields["err"], message, level: level >= 60 ? "fatal" : "error", tags };
}

const isLevel = (s: string): s is LogLevel => (LOG_LEVELS as readonly string[]).includes(s);

/** Parse `info,render=debug,http=warn`. Throws with the offending token on a bad level. */
export function parseLogLevels(spec: string | undefined, fallback: LogLevel = "info"): LogLevels {
  const out: LogLevels = { global: fallback, modules: {} };
  for (const raw of (spec ?? "").split(",")) {
    const tok = raw.trim().toLowerCase();
    if (!tok) continue;
    const eq = tok.indexOf("=");
    if (eq < 0) {
      if (!isLevel(tok)) throw new Error(`unknown log level "${tok}" (use ${LOG_LEVELS.join(", ")})`);
      out.global = tok;
      continue;
    }
    const mod = tok.slice(0, eq).trim();
    const lvl = tok.slice(eq + 1).trim();
    if (!mod || !/^[a-z0-9._-]+$/.test(mod)) throw new Error(`bad module name "${mod}" in log level "${tok}"`);
    if (!isLevel(lvl)) throw new Error(`unknown log level "${lvl}" for module ${mod} (use ${LOG_LEVELS.join(", ")})`);
    out.modules[mod] = lvl;
  }
  return out;
}

export function formatLogLevels(l: LogLevels): string {
  return [l.global, ...Object.entries(l.modules).map(([m, v]) => `${m}=${v}`)].join(",");
}

/** Runtime handle on a logger tree: read and change the level spec without a restart. */
export interface LogControl {
  /** the spec from the environment (LOG_LEVEL) */
  readonly base: LogLevels;
  /** what is in force now (base, or a temporary override) */
  effective(): LogLevels;
  /** apply a spec to the root and every live child logger; `null` restores the environment's */
  apply(levels: LogLevels | null): void;
  /** every `module` name a logger was created with so far */
  modules(): string[];
}

const controls = new WeakMap<object, LogControl>();
/** The LogControl of a logger created by createLogger (also of its children). */
export function logControl(log: Logger): LogControl | undefined {
  for (let o: object | null = log; o; o = Object.getPrototypeOf(o) as object | null) {
    const c = controls.get(o);
    if (c) return c;
  }
  return undefined;
}

/** `dest` replaces stdout/LOG_FILE with a stream (tests capture lines this way). */
export function createLogger(env: LogConfig, base: Record<string, unknown> = {}, dest?: DestinationStream): Logger {
  const format = env.LOG_FORMAT ?? "auto";
  const pretty = format === "pretty" || (format === "auto" && process.stdout.isTTY);
  // a bad spec falls back to info here; config validation reports it with a proper message
  const envLevels = (() => {
    try {
      return parseLogLevels(env.LOG_LEVEL);
    } catch {
      return parseLogLevels(undefined);
    }
  })();
  // the root and the transports stay open at "trace"; each logger's own level does the filtering, so
  // a module can be raised above or lowered below the global level while running
  const opts: LoggerOptions = {
    level: "trace",
    base: { app: "reelsaw", ...base },
    timestamp: pino.stdTimeFunctions.isoTime,
    redact: {
      paths: [
        "*.password",
        "*.apiKey",
        "*.authorization",
        "*.cookie",
        "*.token",
        "*.secret",
        "password",
        "apiKey",
        "token",
        "secret",
        "headers.cookie",
        "headers.authorization",
        'headers["x-api-key"]',
        // webhooks (webhooks/deliver.ts)
        "*.signature",
        "signature",
        'headers["webhook-signature"]',
        // social accounts (social/accounts.ts): OAuth tokens and the PKCE verifier
        "*.accessToken",
        "*.refreshToken",
        "*.access_token",
        "*.refresh_token",
        "*.code_verifier",
        "*.client_secret",
        "accessToken",
        "refreshToken",
        "access_token",
        "refresh_token",
        "code_verifier",
        "client_secret",
      ],
      censor: "[redacted]",
    },
    serializers: { err: pino.stdSerializers.err },
    hooks: {
      // runs only for a level the logger lets through; the original error object goes to the sink, not its JSON
      logMethod(args, method, level) {
        if (level >= 50 && errorSink) {
          try {
            const report = errorReportOf(this.bindings(), args, level);
            if (report) errorSink(report);
          } catch {
            /* reporting an error must not stop the line */
          }
        }
        return method.apply(this, args);
      },
      // `s` is the line after redaction and err serialisation, and only if the level allowed it.
      // Return it unchanged so the local line still has prompts.
      streamWrite(s) {
        try {
          forwardPinoLine(s);
        } catch {
          /* exporting a log must not change the local line */
        }
        return s;
      },
    },
  };
  const console = pretty
    ? { target: "pino-pretty", options: { colorize: true, translateTime: "SYS:HH:MM:ss.l", ignore: "pid,hostname,app" } }
    : { target: "pino/file", options: { destination: 1 } };
  // same id ops/workers.ts registers under; each process writes its own files so rotation never prunes another's
  const logFile = env.LOG_FILE && !dest ? logFileFor(env.LOG_FILE, env.WORKER_ID?.trim() || `${os.hostname()}:${process.pid}`) : undefined;
  if (env.LOG_FILE && logFile) pruneOldLogs(env.LOG_FILE, 7);
  const root = dest
    ? pino(opts, dest)
    : logFile
      ? pino({
          ...opts,
          transport: {
            targets: [
              { ...console, level: "trace" },
              {
                target: "pino-roll",
                level: "trace",
                options: { file: logFile, frequency: "daily", limit: { count: 7 }, mkdir: true, dateFormat: "yyyy-MM-dd" },
              },
            ],
          },
        })
      : pretty
        ? pino({ ...opts, transport: console })
        : pino(opts);

  let current = envLevels;
  const levelFor = (module: string | undefined): LogLevel => (module && current.modules[module]) || current.global;
  const seen = new Set<string>();
  const moduleOf = new WeakMap<object, string | undefined>();
  let live: Array<WeakRef<Logger>> = [];

  const origChild = root.child as unknown as (this: Logger, bindings: Record<string, unknown>, options?: Record<string, unknown>) => Logger;
  // children of children reach this through the prototype chain (pino builds them with Object.create)
  (root as unknown as { child: unknown }).child = function (this: Logger, bindings: Record<string, unknown>, options?: Record<string, unknown>) {
    const module = typeof bindings?.["module"] === "string" ? bindings["module"] : moduleOf.get(this);
    const child = origChild.call(this, bindings, options);
    moduleOf.set(child, module);
    if (module) seen.add(module);
    live.push(new WeakRef(child));
    if (live.length > 4096) live = live.filter((r) => r.deref());
    child.level = levelFor(module);
    return child;
  };
  root.level = current.global;

  controls.set(root, {
    base: envLevels,
    effective: () => current,
    modules: () => [...seen],
    apply(levels) {
      current = levels ?? envLevels;
      root.level = current.global;
      live = live.filter((r) => {
        const l = r.deref();
        if (l) l.level = levelFor(moduleOf.get(l));
        return !!l;
      });
    },
  });
  return root;
}
