/**
 * Abuse guards against the running app: a temporary-address domain is refused once the setting is on, the
 * accounts-per-address cap holds, one mailbox cannot register twice, and the per-account change rate refuses
 * with a sentence. Settings are changed through the admin API and put back afterwards.
 * Run: pnpm --filter @reelsaw/server test   (needs `docker compose up`)
 */
import { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { ACCOUNT_EXISTS_MESSAGE, FLAG_GROUPS } from "@reelsaw/shared";
import { roomInPeriod } from "./calendar.js";
import { BASE, db, postSignUp, signUp } from "./helpers.js";

const json = { "content-type": "application/json", origin: BASE };
async function trpc(cookie: string, path: string, input?: unknown, method: "GET" | "POST" = "POST") {
  const url =
    method === "GET"
      ? `${BASE}/api/trpc/${path}${input !== undefined ? `?input=${encodeURIComponent(JSON.stringify(input))}` : ""}`
      : `${BASE}/api/trpc/${path}`;
  const res = await fetch(url, { method, headers: { ...json, cookie }, body: method === "POST" ? JSON.stringify(input ?? {}) : undefined });
  const body = (await res.json()) as { result?: { data: unknown }; error?: { message: string; data: { code: string } } };
  return { status: res.status, data: body.result?.data as never, error: body.error };
}
/** A raw sign-up attempt from a given (proxied) address: the app must run with TRUST_PROXY=true (stack.yml sets it); returns the status and the server's sentence. */
const trySignup = (email: string, ip: string) => postSignUp({ email, password: `pw-${randomUUID()}`, name: "Guard" }, { "x-forwarded-for": ip });

describe("abuse guards", () => {
  const pool = db();
  let admin: Awaited<ReturnType<typeof signUp>>;
  const made: string[] = [];
  before(async () => {
    admin = await signUp();
    await pool.query(`update "user" set role = 'admin' where id = $1`, [admin.userId]);
    const r = await trpc(admin.cookie, "admin.settings.set", { BLOCK_DISPOSABLE_EMAILS: true, MAX_SIGNUPS_PER_IP_PER_DAY: 2 });
    assert.equal(r.error, undefined, r.error?.message);
  });
  after(async () => {
    await trpc(admin.cookie, "admin.settings.set", { BLOCK_DISPOSABLE_EMAILS: null, MAX_SIGNUPS_PER_IP_PER_DAY: null }).catch(() => {});
    await pool.query(`delete from "user" where id = any($1)`, [[admin.userId, ...made]]);
    await pool.end();
  });

  it("refuses a temporary-address domain with a sentence", async () => {
    const r = await trySignup(`t-${randomUUID().slice(0, 8)}@mailinator.com`, "203.0.113.9");
    assert.equal(r.status, 422, r.text);
    assert.match(r.text, /Temporary email addresses cannot be used here/);
  });

  it("caps accounts per address per day and keeps one account per mailbox", async () => {
    const ip = `203.0.113.${Math.floor(Math.random() * 200) + 10}`;
    const tag = randomUUID().slice(0, 8);
    const a = await trySignup(`guard.${tag}@example.test`, ip);
    assert.equal(a.status, 200, a.text);
    made.push(a.userId!);
    const b = await trySignup(`other.${tag}@example.test`, ip);
    assert.equal(b.status, 200, b.text);
    made.push(b.userId!);
    const c = await trySignup(`third.${tag}@example.test`, ip);
    assert.equal(c.status, 422, c.text);
    assert.match(c.text, /Too many accounts were created from this network today/);
    const dup = await trySignup(`Guard.${tag}+promo@example.test`, "203.0.113.250");
    assert.equal(dup.status, 422, dup.text);
    assert.ok(dup.text.includes(ACCOUNT_EXISTS_MESSAGE), dup.text); // one sentence for taken and unknown addresses alike
    const stored = await pool.query(`select email_key, signup_ip from "user" where id = $1`, [a.userId]);
    assert.equal(stored.rows[0].email_key, `guard.${tag}@example.test`);
    assert.equal(stored.rows[0].signup_ip, ip);
  });

  it("refuses the fourth change in a minute with a sentence (per-user override); reads are not counted", async () => {
    const u = await signUp();
    made.push(u.userId);
    const set = await trpc(admin.cookie, "admin.users.setLimits", { id: u.userId, limits: { MAX_REQUESTS_PER_MINUTE: 3 } });
    assert.equal(set.error, undefined, set.error?.message);
    await roomInPeriod(pool, "minute");
    for (let i = 0; i < 3; i++) {
      const r = await trpc(u.cookie, "me.updateProjectDefaults", { language: "en" });
      assert.equal(r.error, undefined, r.error?.message);
    }
    const fourth = await trpc(u.cookie, "me.updateProjectDefaults", { language: "en" });
    assert.equal(fourth.error?.data.code, "TOO_MANY_REQUESTS");
    assert.match(fourth.error!.message, /More than 3 changes in a minute/);
    const read = await trpc(u.cookie, "me.get", undefined, "GET");
    assert.equal(read.error, undefined);
    const lim = (await trpc(admin.cookie, "admin.users.limits", { id: u.userId }, "GET")).data as {
      usage: Record<string, number>;
      source: Record<string, string>;
    };
    assert.equal(lim.source.MAX_REQUESTS_PER_MINUTE, "override");
    assert.ok(lim.usage.MAX_REQUESTS_PER_MINUTE >= 3);
  });

  it("the flag pass marks the shared address and the Users page can filter on it", async () => {
    const ip = `198.51.100.${Math.floor(Math.random() * 200) + 10}`;
    await trpc(admin.cookie, "admin.settings.set", { MAX_SIGNUPS_PER_IP_PER_DAY: 0 });
    for (let i = 0; i < 3; i++) {
      const r = await trySignup(`farm.${randomUUID().slice(0, 8)}@example.test`, ip);
      assert.equal(r.status, 200, r.text);
      made.push(r.userId!);
    }
    const { flagAccounts } = await import("../src/abuse.js");
    const { drizzle } = await import("drizzle-orm/node-postgres");
    const { schema } = await import("../src/db/index.js");
    const d = drizzle(pool, { schema });
    const { createUnitOfWork } = await import("../src/uow.js");
    const { createLogger } = await import("../src/log.js");
    const quiet = createLogger({ LOG_LEVEL: "fatal", LOG_FORMAT: "json" });
    // a real unit of work: the flag pass records user.flagged with u.emit (no handler follows it, so no queue is touched)
    const fake = {
      database: { db: d } as never,
      log: quiet,
      tx: createUnitOfWork(pool, {} as never, quiet),
    };
    const r = await flagAccounts(fake as never);
    assert.ok(r.flagged >= 3, `flagged ${r.flagged}`);
    const list = (await trpc(admin.cookie, "admin.users.list", { flagged: true, limit: 100 }, "GET")).data as {
      items: Array<{ signupIp: string | null; flags: string[] }>;
    };
    const ours = list.items.filter((x) => x.signupIp === ip);
    assert.equal(ours.length, 3);
    for (const x of ours) assert.ok(x.flags.includes("shared_ip"), x.flags.join(","));
    // one reason at a time: the same accounts under shared_ip, none of them under disposable_email
    const byReason = async (flag: string) =>
      ((await trpc(admin.cookie, "admin.users.list", { flag, limit: 100 }, "GET")).data as { items: Array<{ signupIp: string | null }> }).items.filter(
        (x) => x.signupIp === ip,
      ).length;
    assert.equal(await byReason("shared_ip"), 3);
    assert.equal(await byReason("disposable_email"), 0);
    const counts = (await trpc(admin.cookie, "admin.users.flagCounts", undefined, "GET")).data as Record<string, number>;
    assert.ok(counts.shared_ip! >= 3 && counts.any! >= counts.shared_ip!, JSON.stringify(counts));
    // grouped by flag: sections in FLAG_GROUPS order, ours in shared_ip, and a section's filter lists exactly it
    type Section = { key: string; total: number; filter: Record<string, unknown>; items: Array<{ signupIp: string | null; flags: string[] }> };
    const g = (await trpc(admin.cookie, "admin.users.groups", { by: "flag", limit: 100 }, "GET")).data as { total: number; groups: Section[] };
    const keys = g.groups.map((s) => s.key);
    assert.deepEqual(
      keys,
      FLAG_GROUPS.filter((k) => keys.includes(k)),
    );
    const shared = g.groups.find((s) => s.key === "shared_ip");
    assert.ok(shared && shared.total >= 3, JSON.stringify(keys));
    assert.equal(shared.items.filter((x) => x.signupIp === ip).length, 3);
    for (const s of g.groups) for (const x of s.items) assert.ok(s.key === "none" ? x.flags.length === 0 : x.flags.includes(s.key), `${x.flags} in ${s.key}`);
    assert.ok(
      g.groups.every((s) => s.total <= g.total),
      "a section never holds more than the whole list",
    );
    const inSection = (await trpc(admin.cookie, "admin.users.list", { ...shared.filter, limit: 100 }, "GET")).data as { total: number };
    assert.equal(inSection.total, shared.total);
    const unflagged = (await trpc(admin.cookie, "admin.users.list", { group: { by: "flag", key: "none" }, limit: 100 }, "GET")).data as {
      items: Array<{ signupIp: string | null; flags: string[] }>;
    };
    assert.ok(unflagged.items.every((x) => x.flags.length === 0 && x.signupIp !== ip));
    // grouped by address inside shared_ip: our three accounts are one section keyed by the address, and its filter lists exactly them
    const byIp = (await trpc(admin.cookie, "admin.users.groups", { ...shared.filter, by: "ip", limit: 100 }, "GET")).data as {
      total: number;
      groups: Section[];
    };
    const mine = byIp.groups.find((s) => s.key === ip);
    assert.ok(mine, JSON.stringify(byIp.groups.map((s) => s.key)));
    assert.equal(mine.total, 3);
    assert.ok(mine.items.every((x) => x.signupIp === ip && x.flags.includes("shared_ip")));
    const addresses = byIp.groups.filter((s) => s.key !== "rest");
    assert.ok(
      addresses.every((s, i) => i === 0 || addresses[i - 1]!.total >= s.total),
      "busiest address first",
    );
    assert.equal(
      byIp.groups.reduce((n, s) => n + s.total, 0),
      byIp.total,
      "every account in exactly one address section",
    );
    const fromIp = (await trpc(admin.cookie, "admin.users.list", { ...mine.filter, limit: 100 }, "GET")).data as { total: number };
    assert.equal(fromIp.total, 3);
    const unshared = (await trpc(admin.cookie, "admin.users.list", { signupIp: ip, sharedIp: false, limit: 100 }, "GET")).data as { total: number };
    assert.equal(unshared.total, 0, "an address three accounts share is never in rest");
    const ev = await pool.query(`select count(*)::int as n from events where type = 'user.flagged' and user_id = any($1)`, [made.slice(-3)]);
    assert.equal(ev.rows[0].n, 3);
  });

  it("caps layer templates per account; a removed one counts until it is deleted forever", async () => {
    const u = await signUp();
    made.push(u.userId);
    const set = await trpc(admin.cookie, "admin.users.setLimits", { id: u.userId, limits: { MAX_LAYER_TEMPLATES_PER_USER: 2 } });
    assert.equal(set.error, undefined, set.error?.message);
    const save = (name: string) =>
      trpc(u.cookie, "layerTemplates.create", { name, layers: [{ id: "t1", kind: "text", text: "Link in bio", x: 0.5, y: 0.8, timing: { mode: "fill" } }] });
    const a = await save("One");
    assert.equal(a.error, undefined, a.error?.message);
    assert.equal((await save("Two")).error, undefined);
    const third = await save("Three");
    assert.equal(third.error?.data.code, "FORBIDDEN");
    assert.match(third.error?.message ?? "", /You have 2 layer templates, the most this account may keep/);
    const id = (a.data as { id: string }).id;
    assert.equal((await trpc(u.cookie, "layerTemplates.delete", { id })).error, undefined);
    assert.equal((await save("Three")).error?.data.code, "FORBIDDEN", "a removed template still counts while it can be restored");
    assert.equal((await trpc(u.cookie, "layerTemplates.purge", { id })).error, undefined);
    assert.equal((await save("Three")).error, undefined, "deleting one forever makes room");
  });
});
