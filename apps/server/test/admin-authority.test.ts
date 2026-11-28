/**
 * Admin authority is the role AND a credential that may administer (auth.ts `actsAsAdmin`), read in one place. Before,
 * the restore/purge owner scope and the report's instance diagnostics read the role alone, so an admin's key without
 * instance administration, or an MCP/OAuth connector, could reach other accounts. The source scan fails on a new
 * role-only check in the request paths; a check about the account itself (not about reaching others) says so with a
 * `role-ok: <why>` comment on the line or the one above.
 * node --import tsx --test test/admin-authority.test.ts
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { actsAsAdmin } from "../src/auth.js";
import { reportCapabilities } from "../src/report/capabilities.js";

const src = path.join(import.meta.dirname, "..", "src");
/** Where a request is authorised: tRPC procedures, the HTTP routes, MCP tools and the issue report. */
const SCANNED = ["trpc", "http.ts", "mcp.ts", "report"];
const ROLE_CHECK = /\brole\s*[!=]==?\s*["']admin["']|["']admin["']\s*[!=]==?\s*\w*\.?role\b/;

function files(p: string): string[] {
  const full = path.join(src, p);
  if (fs.statSync(full).isFile()) return [full];
  return fs.readdirSync(full).flatMap((f) => files(path.join(p, f)));
}

describe("actsAsAdmin", () => {
  it("needs both the admin role and a credential that may administer", () => {
    assert.equal(actsAsAdmin({ user: { role: "admin" }, canAdminister: true }), true);
    assert.equal(actsAsAdmin({ user: { role: "admin" }, canAdminister: false }), false, "an admin's limited key or connector");
    assert.equal(actsAsAdmin({ user: { role: "user" }, canAdminister: true }), false);
    assert.equal(actsAsAdmin({ user: { role: null }, canAdminister: true }), false);
  });

  it("an admin's limited credential gets no instance-wide report diagnostics", () => {
    const svc = { ee: null, telemetry: { enabled: { sentry: false, posthog: false } } };
    assert.equal(reportCapabilities(svc, { user: { role: "admin" }, canAdminister: false }).instance, false);
    assert.equal(reportCapabilities(svc, { user: { role: "admin" }, canAdminister: true }).instance, true);
    const hosted = { ee: { billing: true } as never, telemetry: { enabled: { sentry: false, posthog: false } } };
    assert.equal(reportCapabilities(hosted, { user: { role: "admin" }, canAdminister: false }).system, false, "hosted: like any non-admin");
  });

  it("the request paths check admin authority through actsAsAdmin, never the role alone", () => {
    const found = SCANNED.flatMap(files)
      .filter((f) => f.endsWith(".ts"))
      .flatMap((f) =>
        fs
          .readFileSync(f, "utf8")
          .split("\n")
          .map((line, i, all) => ({ where: `${path.relative(src, f)}:${i + 1}`, line, above: all[i - 1] ?? "" }))
          .filter(({ line, above }) => ROLE_CHECK.test(line) && !`${above}${line}`.includes("role-ok:")),
      )
      .map(({ where, line }) => `${where}: ${line.trim()}`);
    assert.deepEqual(found, [], "use actsAsAdmin(who) (auth.ts), or mark a check about the account itself with `role-ok: <why>`");
  });
});
