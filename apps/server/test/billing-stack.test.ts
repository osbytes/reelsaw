/**
 * Billing against the running app with the Stripe mock (test/stripe-mock.ts): checkout → webhooks (delivered in
 * reverse and twice) → plan in force within seconds; a failed payment keeps the plan inside the grace period; a
 * cancellation returns the account to Free; a redelivered event is acknowledged without a second sync; an unsigned
 * webhook is refused. Skipped unless STRIPE_MOCK_URL is set.
 *
 *   pnpm stripe:mock                                    (terminal 1)
 *   app running with REELSAW_EE=true STRIPE_API_BASE=http://host.docker.internal:4242 STRIPE_SECRET_KEY=sk_test_mock STRIPE_WEBHOOK_SECRET=whsec_mock
 *   STRIPE_MOCK_URL=http://localhost:4242 pnpm test -- test/billing-stack.test.ts
 */
import { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { roomInPeriod } from "./calendar.js";
import { BASE, db, signUp } from "./helpers.js";

const MOCK = process.env.STRIPE_MOCK_URL;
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
const mock = async (path: string, body: unknown = {}) =>
  (await fetch(`${MOCK}${path}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) })).json() as Promise<{
    subscription?: string;
    delivered: Array<{ status: number; body: string }>;
    status?: number;
  }>;
type State = {
  plan: { name: string };
  reason: string;
  subscription: { status: string; cancelAtPeriodEnd: boolean; cancelAt: string | null } | null;
  afterCancel: { at: string; planLabel: string; limits: Record<string, number>; over: { key: string; sentence: string }[]; expect: string[] } | null;
  limits: Record<string, number>;
  usage: Record<string, number>;
  watermark: { on: boolean; source: string };
  period: { source?: string } | null;
  canManage: boolean;
};
type SourceCheck = {
  minutes: number | null;
  partial: { minutes: number; totalMinutes: number; firstVideo: boolean; sentence: string; upgrade: { label: string; href: string } | null } | null;
  fits: boolean | null;
  message: string | null;
  quota: { key: string; primary?: { kind: string; label: string } } | null;
  allowance: { perMonth: number; left: number; firstVideoFree: number } | null;
};
async function until<T>(fn: () => Promise<T>, ok: (v: T) => boolean, ms = 20_000): Promise<T> {
  const t0 = Date.now();
  for (;;) {
    const v = await fn();
    if (ok(v) || Date.now() - t0 > ms) return v;
    await new Promise((r) => setTimeout(r, 500));
  }
}

describe("billing (stack + stripe mock)", { skip: !MOCK && "STRIPE_MOCK_URL not set" }, () => {
  const pool = db();
  let user: Awaited<ReturnType<typeof signUp>>;
  let subscriptionId = "";
  before(async () => {
    user = await signUp();
  });
  after(async () => {
    await pool.query(`delete from "user" where id = $1`, [user.userId]);
    await pool.end();
  });
  const state = async () => (await trpc(user.cookie, "billing.get", undefined, "GET")).data as State;
  const events = async (type: string) =>
    Number((await pool.query(`select count(*)::int as n from events where user_id = $1 and type = $2`, [user.userId, type])).rows[0].n);

  it("a new account is on Free with the watermark and the Free limits", async () => {
    const s = await state();
    assert.equal(s.plan.name, "free");
    assert.equal(s.limits.MAX_SOURCE_MINUTES_PER_MONTH, 20);
    assert.equal(s.watermark.on, true);
    assert.equal(s.canManage, false);
    const me = (await trpc(user.cookie, "me.get", undefined, "GET")).data as {
      ee: { billing: boolean };
      watermark: { on: boolean; upgrade?: { label: string; href: string } };
    };
    assert.equal(me.ee.billing, true);
    assert.equal(me.watermark.on, true);
    // the Free account is offered the plan that takes the watermark off, with its price
    assert.equal(me.watermark.upgrade?.label, "Starter removes it for $12 a month");
    assert.match(me.watermark.upgrade?.href ?? "", /\/settings\/billing$/);
  });

  it("checkSource accepts a first video longer than the free 60 minutes as its first 60, and offers the plan for the rest", async () => {
    const long = (await trpc(user.cookie, "projects.checkSource", { durationSec: 94 * 60 }, "GET")).data as SourceCheck;
    // not refused: the start the first-video allowance covers is processed, the rest when the minutes are there
    assert.equal(long.fits, true);
    assert.equal(long.minutes, 94);
    assert.equal(long.message, null);
    assert.equal(long.partial?.minutes, 60);
    assert.equal(long.partial?.totalMinutes, 94);
    assert.equal(long.partial?.firstVideo, true);
    assert.match(long.partial?.sentence ?? "", /^This video is 94 minutes\. Reelsaw clips the first 60 minutes now, free as your first video\./);
    assert.equal(long.partial?.upgrade?.label, "Starter: 100 minutes a month for $12");
    assert.deepEqual(long.allowance && { perMonth: long.allowance.perMonth, left: long.allowance.left, firstVideoFree: long.allowance.firstVideoFree }, {
      perMonth: 20,
      left: 20,
      firstVideoFree: 60,
    });
    const short = (await trpc(user.cookie, "projects.checkSource", { durationSec: 45 * 60 }, "GET")).data as SourceCheck;
    assert.equal(short.fits, true);
    assert.equal(short.message, null);
    const both = await trpc(user.cookie, "projects.checkSource", { durationSec: 60, sourceUrl: "https://example.com/v.mp4" }, "GET");
    assert.equal(both.error?.data.code, "BAD_REQUEST");
  });

  it("the first video is free up to 60 minutes; the next ones count against the 20-minute month", async () => {
    // minutes come from source_usage (the ledger a purged project keeps), so each video is a project row and a usage row
    let n = 0;
    const mk = async (title: string, sec: number) => {
      const id = randomUUID();
      await pool.query(
        `insert into projects (id, user_id, title, source_type, source_url, duration_sec, status, settings, created_at, updated_at) values ($1, $2, $3, 'url', 'https://example.com/v.mp4', $4, 'done', '{}', now(), now())`,
        [id, user.userId, title, sec],
      );
      await pool.query(`insert into source_usage (user_id, project_id, duration_sec, created_at) values ($1, $2, $3, now() + ($4 || ' seconds')::interval)`, [
        user.userId,
        id,
        sec,
        String(n++),
      ]);
    };
    await roomInPeriod(pool, "month");
    await mk("First, 45 min", 45 * 60);
    let s = await state();
    assert.equal(s.usage.MAX_SOURCE_MINUTES_PER_MONTH, 0, "the first video does not count");
    await mk("Second, 15 min", 15 * 60);
    s = await state();
    assert.equal(s.usage.MAX_SOURCE_MINUTES_PER_MONTH, 15);
    await mk("Third, 10 min", 10 * 60);
    const refused = await trpc(user.cookie, "projects.create", { sourceUrl: "https://example.com/other.mp4" });
    assert.equal(refused.error?.data.code, "TOO_MANY_REQUESTS");
    assert.match(refused.error!.message, /Monthly limit of 20 minutes of video reached \(25 used\); resets on .*Starter: 100 minutes a month for \$12: http/);
    // checked before submit, the same refusal and offer come back without creating anything
    const pre = (await trpc(user.cookie, "projects.checkSource", { durationSec: 5 * 60 }, "GET")).data as SourceCheck;
    assert.equal(pre.fits, false);
    assert.match(pre.message ?? "", /Monthly limit of 20 minutes of video reached/);
    assert.equal(pre.quota?.primary?.kind, "upgrade");
    assert.deepEqual(pre.allowance && { left: pre.allowance.left, firstVideoFree: pre.allowance.firstVideoFree }, { left: 0, firstVideoFree: 0 });
    await pool.query(`delete from projects where user_id = $1`, [user.userId]);
    await pool.query(`delete from source_usage where user_id = $1`, [user.userId]);
  });

  // stack only: source_usage rows with no length (still downloading, or failed before the probe) never take the free first video
  it("the first-video allowance goes to the earliest video whose length is known", async () => {
    // a second apart from now on, not backdated: early on the 1st a backdated row would fall in last month
    const mk = (title: string, sec: number | null, afterSec: number) => {
      const id = `fv-${title}-${Date.now()}`;
      return pool.query(`insert into source_usage (user_id, project_id, duration_sec, created_at) values ($1, $2, $3, now() + ($4 || ' seconds')::interval)`, [
        user.userId,
        id,
        sec,
        String(afterSec),
      ]);
    };
    await roomInPeriod(pool, "month");
    await mk("pending", null, 0);
    let s = await state();
    assert.equal(s.usage.MAX_SOURCE_MINUTES_PER_MONTH, 0);
    await mk("first", 45 * 60, 1);
    await mk("second", 15 * 60, 2);
    s = await state();
    assert.equal(s.usage.MAX_SOURCE_MINUTES_PER_MONTH, 15, "the 45-minute video is the free one, not the earlier row without a length");
    await pool.query(`delete from source_usage where user_id = $1`, [user.userId]);
  });

  // two projects with watermarked clips: the checkout names the first, so only it is re-rendered by itself
  const upgradeFrom = `up-from-${randomUUID().slice(0, 8)}`;
  const other = `up-other-${randomUUID().slice(0, 8)}`;
  const clipStatus = async (projectId: string) => String((await pool.query(`select status from clips where project_id = $1`, [projectId])).rows[0]?.status);

  it("checkout returns the mock's page; completing it delivers events in reverse and twice, and the plan lands", async () => {
    for (const id of [upgradeFrom, other]) {
      await pool.query(
        `insert into projects (id, user_id, title, source_type, source_url, duration_sec, status, settings) values ($1, $2, $1, 'url', 'https://example.com/v.mp4', 600, 'done', '{}')`,
        [id, user.userId],
      );
      await pool.query(
        `insert into clips (id, project_id, index, title, hook, start_sec, end_sec, score, reasoning, hashtags, status, watermark) values ($1, $2, 0, 'T', 'H', 0, 25, 70, 'r', '[]', 'done', true)`,
        [`${id}-c`, id],
      );
    }
    const r = await trpc(user.cookie, "billing.checkout", { plan: "creator", interval: "month", fromProjectId: upgradeFrom });
    assert.equal(r.error, undefined, r.error?.message);
    const { url, kind } = r.data as { url: string; kind: string };
    assert.equal(kind, "checkout");
    const sessionId = /\/_mock\/checkout\/(cs_[a-z0-9]+)/.exec(url)?.[1];
    assert.ok(sessionId, url);
    const done = await mock(`/_mock/complete/${sessionId}`, { reverse: true, duplicate: true });
    subscriptionId = done.subscription!;
    assert.equal(done.delivered.length, 4);
    for (const d of done.delivered) assert.equal(d.status, 200, d.body);
    const dup = done.delivered[3]!;
    assert.match(dup.body, /"duplicate":true/);
    const s = await until(state, (x) => x.plan.name === "creator");
    assert.equal(s.plan.name, "creator");
    assert.equal(s.reason, "active");
    assert.equal(s.limits.MAX_SOURCE_MINUTES_PER_MONTH, 300);
    assert.equal(s.watermark.on, false);
    assert.equal(s.watermark.source, "plan");
    assert.equal(s.period?.source, undefined); // the Billing page gets ISO dates; the source is on the admin query
    assert.equal(s.canManage, true);
    assert.equal(await events("billing.subscribed"), 1);
    const ev = await pool.query(`select count(*)::int as n from billing_events where subscription_id = $1 and processed_at is null`, [subscriptionId]);
    assert.equal(ev.rows[0].n, 0, "every event processed");
    const row = await pool.query(`select plan, status, interval, period_end from billing_subscriptions where user_id = $1`, [user.userId]);
    assert.equal(row.rows[0].plan, "creator");
    assert.equal(row.rows[0].interval, "month");
    assert.ok(row.rows[0].period_end > new Date());

    // the upgrade's own project renders again without the watermark by itself; the other one waits for a pick
    assert.notEqual(
      await until(
        () => clipStatus(upgradeFrom),
        (x) => x !== "done",
      ),
      "done",
      "the upgrade's project is re-rendered",
    );
    assert.equal(await clipStatus(other), "done", "another project is not re-rendered by itself");
    type Work = { watermarkOn: boolean; upgradeProject: { id: string } | null; rerender: { total: number; projects: Array<{ id: string; clips: number }> } };
    const w = (await trpc(user.cookie, "projects.upgradeWork", undefined, "GET")).data as Work;
    assert.equal(w.watermarkOn, false);
    assert.equal(w.upgradeProject?.id, upgradeFrom);
    assert.deepEqual(
      w.rerender.projects.map((p) => [p.id, p.clips]),
      [[other, 1]],
    );
    const started = await trpc(user.cookie, "projects.startUpgradeWork", { rerender: [other] });
    assert.equal(started.error, undefined, started.error?.message);
    assert.equal((started.data as { rerenderedClips: number }).rerenderedClips, 1);
    assert.notEqual(await clipStatus(other), "done");
    await pool.query(`delete from projects where id = any($1)`, [[upgradeFrom, other]]);
  });

  it("a second checkout for a live subscription becomes a portal plan change, not a new subscription", async () => {
    const r = await trpc(user.cookie, "billing.checkout", { plan: "pro", interval: "month" });
    assert.equal(r.error, undefined, r.error?.message);
    assert.equal((r.data as { kind: string }).kind, "change");
    assert.match((r.data as { url: string }).url, /flow=subscription_update_confirm/);
    const same = await trpc(user.cookie, "billing.checkout", { plan: "creator", interval: "month" });
    assert.match(same.error?.message ?? "", /already on Creator/);
  });

  // stack + Stripe mock only: a lagging cache row must not lead to a second subscription
  it("a stale cache row does not start a second Checkout: the existing subscription is resynced and the Portal offered", async () => {
    await pool.query(`delete from billing_subscriptions where user_id = $1`, [user.userId]);
    const r = await trpc(user.cookie, "billing.checkout", { plan: "pro", interval: "month" });
    assert.equal(r.error, undefined, r.error?.message);
    assert.equal((r.data as { kind: string }).kind, "portal");
    const s = await until(state, (x) => x.subscription !== null);
    assert.ok(s.subscription, "the row is back, rewritten from Stripe");
  });

  it("a plan change at Stripe reaches the row and writes billing.changed", async () => {
    await mock(`/_mock/change/${subscriptionId}`, { lookupKey: "pro_yearly" });
    const s = await until(state, (x) => x.plan.name === "pro");
    assert.equal(s.plan.name, "pro");
    assert.equal(s.limits.MAX_SOURCE_MINUTES_PER_MONTH, 750);
    assert.equal(await events("billing.changed"), 1);
  });

  it("a failed payment keeps the plan inside the grace period and is audited once", async () => {
    await mock(`/_mock/fail/${subscriptionId}`, { reverse: true });
    const s = await until(state, (x) => x.subscription?.status === "past_due");
    assert.equal(s.subscription?.status, "past_due");
    assert.equal(s.plan.name, "pro");
    assert.equal(s.reason, "grace");
    assert.equal(await events("billing.payment_failed"), 1);
    await mock(`/_mock/fail/${subscriptionId}`); // again: no second audit row, still past_due
    await new Promise((r) => setTimeout(r, 1500));
    assert.equal(await events("billing.payment_failed"), 1);
  });

  it("recovery and a redelivered old event leave the row in Stripe's current state", async () => {
    await mock(`/_mock/recover/${subscriptionId}`);
    const s = await until(state, (x) => x.subscription?.status === "active");
    assert.equal(s.reason, "active");
    const re = await mock(`/_mock/redeliver/${subscriptionId}`);
    assert.match(re.delivered[0]!.body, /"duplicate":true/);
    const after = await state();
    assert.equal(after.subscription?.status, "active");
    const pending = await pool.query(`select count(*)::int as n from billing_events where subscription_id = $1 and processed_at is null`, [subscriptionId]);
    assert.equal(pending.rows[0].n, 0);
  });

  it("an unsigned webhook is refused with 400 and records nothing", async () => {
    const before = (await pool.query(`select count(*)::int as n from billing_events`)).rows[0].n;
    const r = await mock("/_mock/unsigned");
    assert.equal(r.status, 400);
    assert.equal((await pool.query(`select count(*)::int as n from billing_events`)).rows[0].n, before);
  });

  it("a cancellation on a date (cancel_at, no period-end flag) is shown and announced; taking it back is too", async () => {
    const at = Math.floor(Date.now() / 1000) + 5 * 86400;
    await mock(`/_mock/cancel/${subscriptionId}`, { at });
    const s = await until(state, (x) => !!x.subscription?.cancelAt);
    assert.equal(s.plan.name, "pro");
    assert.equal(s.subscription?.cancelAtPeriodEnd, false);
    assert.equal(new Date(s.subscription!.cancelAt!).getTime(), at * 1000);
    assert.equal(s.afterCancel?.at, s.subscription?.cancelAt);
    // what Free will be, said ahead: its limits, and the rest of what changes
    assert.equal(s.afterCancel?.planLabel, "Free");
    assert.equal(s.afterCancel?.limits.MAX_SOURCE_MINUTES_PER_MONTH, 20);
    assert.ok(s.afterCancel?.expect.some((x) => /Nothing is deleted/.test(x)));
    assert.ok(s.afterCancel?.expect.some((x) => /watermark/.test(x)));
    assert.equal(await events("billing.cancel_scheduled"), 1);
    await mock(`/_mock/uncancel/${subscriptionId}`);
    const u = await until(state, (x) => !x.subscription?.cancelAt);
    assert.equal(u.afterCancel, null);
    assert.equal(await events("billing.cancel_undone"), 1);
    assert.equal(await events("billing.canceled"), 0, "nothing ended");
  });

  it("cancel at period end keeps the plan; a deletion returns the account to Free with the watermark, one event per step", async () => {
    await mock(`/_mock/cancel/${subscriptionId}`, { atPeriodEnd: true });
    const s = await until(state, (x) => !!x.subscription?.cancelAtPeriodEnd);
    assert.equal(s.plan.name, "pro");
    assert.equal(s.subscription?.cancelAt, s.afterCancel?.at);
    assert.equal(await events("billing.cancel_scheduled"), 2, "the earlier dated one, and this one");
    assert.equal(await events("billing.canceled"), 0, "scheduling is not the end");
    await mock(`/_mock/cancel/${subscriptionId}`);
    const f = await until(state, (x) => x.plan.name === "free");
    assert.equal(f.plan.name, "free");
    assert.equal(f.reason, "ended");
    assert.equal(f.watermark.on, true);
    assert.equal(f.limits.MAX_SOURCE_MINUTES_PER_MONTH, 20);
    assert.equal(f.afterCancel, null);
    // Stripe keeps cancel_at on the ended subscription; the page must not read it as still pending
    assert.equal(f.subscription?.cancelAt ?? null, null);
    assert.equal(await events("billing.canceled"), 1);
    // a redelivered deletion is the same end, not a second one
    await mock(`/_mock/redeliver/${subscriptionId}`);
    await new Promise((res) => setTimeout(res, 1500));
    assert.equal(await events("billing.canceled"), 1);
  });

  it("a complimentary grant survives a late event of the ended subscription, and admin sync keeps it", async () => {
    const r = await trpc(user.cookie, "admin.billing.setPlan", { id: user.userId, plan: "creator" }).catch(() => null);
    // the account is not an admin yet; grant through the database helper the admin UI uses once promoted below
    await pool.query(`update "user" set role = 'admin' where id = $1`, [user.userId]);
    const set = await trpc(user.cookie, "admin.billing.setPlan", { id: user.userId, plan: "creator" });
    assert.equal(set.error, undefined, set.error?.message ?? String(r));
    assert.equal((await state()).reason, "complimentary");
    const re = await mock(`/_mock/redeliver/${subscriptionId}`);
    assert.match(re.delivered[0]!.body, /"duplicate":true|"queued":true/);
    await mock(`/_mock/cancel/${subscriptionId}`); // a fresh deleted event for the ended subscription
    await new Promise((res) => setTimeout(res, 2500));
    const s = await state();
    assert.equal(s.reason, "complimentary");
    assert.equal(s.plan.name, "creator");
    const sync = await trpc(user.cookie, "admin.billing.sync", { id: user.userId });
    assert.equal(sync.error, undefined, sync.error?.message);
    assert.equal((await state()).reason, "complimentary", "admin sync does not wipe the grant");
    await trpc(user.cookie, "admin.billing.setPlan", { id: user.userId, plan: null });
    await pool.query(`update "user" set role = 'user' where id = $1`, [user.userId]);
  });

  it("events for a removed account are recorded as orphans, not retried forever", async () => {
    const victim = await signUp();
    const r = await trpc(victim.cookie, "billing.checkout", { plan: "starter", interval: "month" });
    const sessionId = /\/_mock\/checkout\/(cs_[a-z0-9]+)/.exec((r.data as { url: string }).url)![1];
    const done = await mock(`/_mock/complete/${sessionId}`);
    const victimSub = done.subscription!;
    await until(
      async () => (await trpc(victim.cookie, "billing.get", undefined, "GET")).data as State,
      (x) => x.plan.name === "starter",
    );
    await pool.query(`update "user" set role = 'admin' where id = $1`, [user.userId]);
    const removed = await trpc(user.cookie, "admin.users.remove", { id: victim.userId });
    assert.equal(removed.error, undefined, removed.error?.message);
    await new Promise((res) => setTimeout(res, 1500)); // the after-commit cancel at Stripe
    const late = await mock(`/_mock/cancel/${victimSub}`);
    assert.equal(late.delivered[0]!.status, 200);
    const ev = await until(
      async () =>
        (
          await pool.query(`select processed_at is not null as done, error from billing_events where subscription_id = $1 order by received_at desc limit 1`, [
            victimSub,
          ])
        ).rows[0] as { done: boolean; error: string | null },
      (x) => x.done,
    );
    assert.equal(ev.done, true);
    assert.match(ev.error ?? "", /account was removed|no account/);
    await pool.query(`update "user" set role = 'user' where id = $1`, [user.userId]);
  });

  it("reconcile finds nothing to fix afterwards", async () => {
    await pool.query(`update "user" set role = 'admin' where id = $1`, [user.userId]);
    const r = await trpc(user.cookie, "admin.billing.sync", { id: user.userId });
    assert.equal(r.error, undefined, r.error?.message);
    assert.equal((r.data as { synced: number }).synced, 0);
  });
});
