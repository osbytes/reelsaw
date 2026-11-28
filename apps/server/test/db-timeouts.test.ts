/**
 * The pool's connection timeouts (db/index.ts): a runaway statement is cancelled after DB_STATEMENT_TIMEOUT_SECONDS,
 * and the boot migration runs without that bound but with a lock timeout, then hands its connection back with the
 * pool's settings. Before, no statement timeout was set at all, so one stuck query held a pool connection for good.
 * Needs Postgres (TEST_DATABASE_URL, migrated to this checkout).
 */
import { after, describe, it } from "node:test";
import assert from "node:assert/strict";
import { createDatabase, DEFAULT_STATEMENT_TIMEOUT_MS } from "../src/db/index.js";
import { createLogger } from "../src/log.js";
import { dotenv } from "./helpers.js";

const url = process.env.TEST_DATABASE_URL ?? `postgres://reelsaw:${dotenv().POSTGRES_PASSWORD ?? "reelsaw"}@127.0.0.1:5432/reelsaw`;
const log = createLogger({ LOG_LEVEL: "fatal", LOG_FORMAT: "json" });
const show = async (pool: import("pg").Pool, name: string) => (await pool.query(`show ${name}`)).rows[0][name] as string;

describe("database timeouts", () => {
  const opened: Array<ReturnType<typeof createDatabase>> = [];
  const open = (opts: Parameters<typeof createDatabase>[2]) => {
    const d = createDatabase(url, log, opts);
    opened.push(d);
    return d;
  };
  after(() => Promise.all(opened.map((d) => d.close())));

  it("every pooled connection has a statement timeout, five minutes unless configured", async () => {
    assert.equal(DEFAULT_STATEMENT_TIMEOUT_MS, 300_000);
    assert.equal(await show(open({ poolMax: 1 }).pool, "statement_timeout"), "5min");
    assert.equal(await show(open({ poolMax: 1, statementTimeoutMs: 0 }).pool, "statement_timeout"), "0");
  });

  it("cancels a statement that runs past it", async () => {
    const d = open({ poolMax: 1, statementTimeoutMs: 200 });
    await assert.rejects(d.pool.query("select pg_sleep(2)"), (e: { code?: string }) => e.code === "57014");
    assert.equal((await d.pool.query("select 1 as ok")).rows[0].ok, 1, "the connection is usable afterwards");
  });

  it("migrates without the statement bound, then hands the connection back with the pool's settings", async () => {
    const d = open({ poolMax: 1, statementTimeoutMs: 1500 });
    await d.migrate();
    assert.equal(await show(d.pool, "statement_timeout"), "1500ms");
    assert.equal(await show(d.pool, "lock_timeout"), "0");
  });
});
