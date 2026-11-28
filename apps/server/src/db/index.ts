import { existsSync } from "node:fs";
import pg from "pg";
import { drizzle, type NodePgDatabase } from "drizzle-orm/node-postgres";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import path from "node:path";
import { fileURLToPath } from "node:url";
import * as schema from "./schema.js";
import type { Logger } from "../log.js";
import { gauge } from "../metrics.js";

export type Db = NodePgDatabase<typeof schema>;
export { schema };

/**
 * A timestamp column from a raw `db.execute` row, as ISO 8601. Drizzle's node-postgres driver hands timestamps back
 * as Postgres text there ("2026-11-19 20:03:47.03+00"), not as Date (only typed selects map them), so a raw row's
 * time is `RawTime` and goes through this, never `.toISOString()` on the value itself.
 */
export type RawTime = Date | string;
export function rawTimeIso(v: RawTime | null | undefined): string | null {
  return v === null || v === undefined ? null : new Date(v).toISOString();
}
export type { Project, Clip, Transcript } from "./schema.js";

export interface Database {
  pool: pg.Pool;
  db: Db;
  /** Round-trip query; throws with a readable message when the server is unreachable. */
  check(): Promise<void>;
  migrate(): Promise<void>;
  /** size of `pool` (DB_POOL_MAX, or what `growPool` raised it to) */
  readonly poolMax: number;
  /** Raise `pool`'s size to `max` when it is smaller (pg-pool reads its max on every checkout); never shrinks it. */
  growPool(max: number): void;
  /** A second pool on the same database for work that holds a connection for a long time (model-call slots), so it cannot starve `pool`. Closed with `close()`. */
  extraPool(max: number): pg.Pool;
  close(): Promise<void>;
}

/** pg_advisory_lock key for migrations (any constant no other lock uses). */
const MIGRATE_LOCK = 727_011;

/** Give up connecting after this long instead of queueing forever behind a saturated or unreachable server. */
const CONNECT_TIMEOUT_MS = 10_000;
/**
 * A session left inside a transaction this long is ended by Postgres (its locks and snapshot are freed).
 * Set per connection, like the statement timeout (DB_STATEMENT_TIMEOUT_SECONDS), never in the server's own config.
 */
const IDLE_IN_TRANSACTION_MS = 5 * 60_000;
/** The statement timeout when none is given (DB_STATEMENT_TIMEOUT_SECONDS' default): a runaway query gives its connection back. */
export const DEFAULT_STATEMENT_TIMEOUT_MS = 5 * 60_000;
/**
 * How long a migration may wait for a table lock. A DDL statement queued behind a long transaction holds every later
 * query on that table behind it, so on a live database it gives up instead, and the boot fails with the reason (the
 * next start tries again). Its own work (an index build) is not bounded.
 */
const MIGRATE_LOCK_TIMEOUT = "10s";

/**
 * A pool's connections when something went wrong: "timeout exceeded when trying to connect" with every connection
 * checked out and callers waiting is a full pool; with free room it is the database or the network.
 */
export function poolCounts(pool: pg.Pool): { poolTotal: number; poolIdle: number; poolWaiting: number; poolMax: number } {
  return { poolTotal: pool.totalCount, poolIdle: pool.idleCount, poolWaiting: pool.waitingCount, poolMax: pool.options.max };
}

/** The per-connection settings every pooled connection starts with (and a migration's connection goes back to). */
const sessionSql = (statementTimeoutMs: number) =>
  `set idle_in_transaction_session_timeout = ${IDLE_IN_TRANSACTION_MS}; set statement_timeout = ${statementTimeoutMs}`;

function makePool(connectionString: string, max: number, log: Logger, statementTimeoutMs: number): pg.Pool {
  const pool = new pg.Pool({ connectionString, max, connectionTimeoutMillis: CONNECT_TIMEOUT_MS });
  // an idle client's connection dropped; the pool discards it and opens another, so this recovers by itself
  pool.on("error", (err) => log.warn({ err, ...poolCounts(pool) }, "pg pool error"));
  // queued ahead of the first query the pool hands out on this connection
  pool.on("connect", (client) => {
    client.query(sessionSql(statementTimeoutMs)).catch((err) => log.warn({ err }, "could not set the connection's timeouts"));
  });
  return pool;
}

export function createDatabase(
  connectionString: string,
  log: Logger,
  opts: { poolMax?: number | undefined; statementTimeoutMs?: number | undefined } = {},
): Database {
  const poolMax = opts.poolMax ?? 10;
  const statementTimeoutMs = Math.max(0, Math.round(opts.statementTimeoutMs ?? DEFAULT_STATEMENT_TIMEOUT_MS));
  const pool = makePool(connectionString, poolMax, log, statementTimeoutMs);
  gauge(
    "reelsaw.db.pool.connections",
    "{connection}",
    () => {
      const c = poolCounts(pool);
      return [
        [c.poolTotal - c.poolIdle, { state: "used" }],
        [c.poolIdle, { state: "idle" }],
        [c.poolWaiting, { state: "waiting" }],
        [c.poolMax, { state: "max" }],
      ];
    },
    "Connections of this process's main Postgres pool, and callers waiting for one",
  );
  const extraPools = new Set<pg.Pool>();
  const db = drizzle(pool, { schema });
  return {
    pool,
    db,
    async check() {
      try {
        await pool.query("select 1");
      } catch (err) {
        const e = err as NodeJS.ErrnoException & { errors?: Error[] };
        const detail = e.errors?.map((x) => x.message).join("; ") || e.message;
        // a database volume keeps the password it was created with: a fresh .env over an old volume
        const hint = /password authentication failed/i.test(detail)
          ? " (the database volume was created with another password; re-run the installer, or see Troubleshooting in deploy/README.md)"
          : "";
        throw new Error(`cannot connect to Postgres at ${safeUrl(connectionString)}: ${detail}${hint}`);
      }
    },
    async migrate() {
      // next to the package: src/db/index.ts (dev), dist/db/index.js (tsc) or dist/main.js (bundle)
      const here = path.dirname(fileURLToPath(import.meta.url));
      const folder = ["../drizzle", "../../drizzle"].map((p) => path.resolve(here, p)).find((p) => existsSync(path.join(p, "meta/_journal.json")));
      if (!folder) throw new Error(`migrations folder not found near ${here}`);
      // app and every scaled worker boot at once after a pull; one migrates, the rest wait and find nothing to do
      const client = await pool.connect();
      try {
        // waiting for the process that migrates, and a long index build, are not runaway queries
        await client.query("set statement_timeout = 0");
        await client.query("select pg_advisory_lock($1)", [MIGRATE_LOCK]);
        await client.query(`set lock_timeout = '${MIGRATE_LOCK_TIMEOUT}'`);
        await migrate(drizzle(client, { schema }), { migrationsFolder: folder });
      } catch (err) {
        if (lockTimedOut(err))
          throw new Error(
            `a migration waited more than ${MIGRATE_LOCK_TIMEOUT} for a table another transaction holds; it was stopped so queries do not queue behind it. Start again once that transaction ends.`,
            { cause: err },
          );
        throw err;
      } finally {
        await client.query("select pg_advisory_unlock($1)", [MIGRATE_LOCK]).catch(() => {});
        // back to what every pooled connection runs with
        await client.query(`reset lock_timeout; ${sessionSql(statementTimeoutMs)}`).catch(() => {});
        client.release();
      }
    },
    get poolMax() {
      return pool.options.max;
    },
    growPool(max) {
      if (max > pool.options.max) pool.options.max = max;
    },
    extraPool(max) {
      const extra = makePool(connectionString, max, log, statementTimeoutMs);
      extraPools.add(extra);
      return extra;
    },
    close: async () => {
      await Promise.all([...extraPools].map((p) => p.end().catch(() => {})));
      await pool.end();
    },
  };
}

/** Postgres' lock_not_available (55P03), anywhere in the error's causes (drizzle wraps the driver's error). */
function lockTimedOut(err: unknown): boolean {
  let e = err;
  for (let i = 0; i < 5 && e && typeof e === "object"; i++) {
    if ("code" in e && e.code === "55P03") return true;
    e = "cause" in e ? e.cause : undefined;
  }
  return false;
}

function safeUrl(u: string) {
  try {
    const url = new URL(u);
    url.password = url.password ? "***" : "";
    return url.toString();
  } catch {
    return "<DATABASE_URL>";
  }
}
