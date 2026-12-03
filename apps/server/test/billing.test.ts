/**
 * Billing rules that need no Stripe and no database: which plan a cached subscription row grants (grace, lapse,
 * complimentary), how a Stripe subscription maps to our row, which webhook events carry a subscription, how the
 * plan feeds the quota chain, and that the plan list the website shows is the one the server enforces.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { isUndefined, omitBy } from "lodash-es";
import { allowanceWindow, effectivePlan, grantsOf, pendingCancelAt } from "../src/ee/billing/entitlements.js";
import { mapSubscription, rowDiffers, subscriptionIdOf } from "../src/ee/billing/service.js";
import { PLANS, planByLookupKey, planOf, ALL_LOOKUP_KEYS } from "../src/ee/billing/plans.js";
import { periodFor, type Grants } from "../src/quota.js";
import type { BillingSubscriptionRow } from "../src/db/schema.js";
import { isUpgradeOffer, upgradeLink } from "@reelsaw/shared";
import { publicPlan } from "../src/ee/billing/plans.js";

const now = new Date("2026-10-19T12:00:00Z");
const row = (o: Partial<BillingSubscriptionRow>): BillingSubscriptionRow => ({
  userId: "u1",
  stripeSubscriptionId: "sub_1",
  stripeCustomerId: "cus_1",
  plan: "creator",
  status: "active",
  interval: "month",
  priceId: "price_1",
  periodStart: new Date("2026-10-01T00:00:00Z"),
  periodEnd: new Date("2026-11-01T00:00:00Z"),
  cancelAtPeriodEnd: false,
  cancelAt: null,
  pastDueSince: null,
  endedAt: null,
  syncedAt: now,
  createdAt: now,
  updatedAt: now,
  ...o,
});

describe("effectivePlan", () => {
  it("no row, canceled, unpaid, incomplete and paused are Free", () => {
    assert.equal(effectivePlan(null, 7, now).plan.name, "free");
    for (const status of ["canceled", "unpaid", "incomplete", "incomplete_expired", "paused"] as const)
      assert.equal(effectivePlan(row({ status }), 7, now).plan.name, "free", status);
  });
  it("active and trialing grant the plan; cancel-at-period-end keeps it until Stripe says canceled", () => {
    assert.equal(effectivePlan(row({ status: "active" }), 7, now).plan.name, "creator");
    assert.equal(effectivePlan(row({ status: "trialing", plan: "pro" }), 7, now).reason, "trialing");
    assert.equal(effectivePlan(row({ status: "active", cancelAtPeriodEnd: true }), 7, now).plan.name, "creator");
  });
  it("past_due keeps the plan inside the grace period and falls back to Free after it", () => {
    const since = new Date(now.getTime() - 3 * 86_400_000);
    assert.deepEqual(effectivePlan(row({ status: "past_due", pastDueSince: since }), 7, now), { plan: planOf("creator"), reason: "grace" });
    assert.deepEqual(effectivePlan(row({ status: "past_due", pastDueSince: since }), 2, now), { plan: planOf("free"), reason: "lapsed" });
    assert.equal(effectivePlan(row({ status: "past_due", pastDueSince: since }), 0, now).plan.name, "free");
  });
  it("complimentary grants the plan with no period", () => {
    const g = grantsOf(row({ status: "complimentary", stripeSubscriptionId: null, plan: "pro" }), 7, "https://app.example.com", now);
    assert.equal(g.plan, "pro");
    assert.equal(g.period, null);
    assert.equal(g.watermark, false);
    assert.equal(g.upgrade, undefined);
  });
  it("an unknown plan name (a price with no lookup key) grants Free", () => {
    assert.equal(effectivePlan(row({ plan: "unknown:price_x" }), 7, now).plan.name, "free");
  });
});

describe("pendingCancelAt", () => {
  const at = new Date("2026-11-01T00:00:00Z");
  it("is the end date while the paid plan still holds: active, trialing, past_due in grace", () => {
    assert.equal(pendingCancelAt(row({ cancelAt: at }), 7, now), at);
    assert.equal(pendingCancelAt(row({ status: "trialing", cancelAt: at }), 7, now), at);
    assert.equal(pendingCancelAt(row({ status: "past_due", pastDueSince: now, cancelAt: at }), 7, now), at);
  });
  it("is null once the plan is gone: Stripe keeps cancel_at on an ended subscription, a lapse is already Free", () => {
    assert.equal(pendingCancelAt(row({ status: "canceled", cancelAt: at }), 7, now), null);
    assert.equal(pendingCancelAt(row({ status: "past_due", pastDueSince: new Date(now.getTime() - 9 * 86_400_000), cancelAt: at }), 7, now), null);
    assert.equal(pendingCancelAt(row({ status: "complimentary", cancelAt: at }), 7, now), null);
    assert.equal(pendingCancelAt(row({}), 7, now), null);
    assert.equal(pendingCancelAt(null, 7, now), null);
  });
});

describe("grants and the quota chain", () => {
  it("Free carries the upgrade hint and the calendar month; a paid plan carries its billing period", () => {
    const free = grantsOf(null, 7, "https://app.example.com", now);
    assert.equal(free.plan, "free");
    assert.match(free.upgrade!.text, /Starter gives 100 minutes a month/);
    assert.equal(free.firstVideoFreeMinutes, 60);
    assert.equal(free.upgrade!.url, "https://app.example.com/settings/billing");
    // the offer names Starter's price and that it takes the watermark off
    assert.equal(free.upgrade!.monthlyPrice, 12);
    assert.equal(free.upgrade!.watermark, false);
    assert.equal(free.watermark, null);
    assert.deepEqual(periodFor(free, now), { start: new Date("2026-10-01T00:00:00Z"), end: new Date("2026-11-01T00:00:00Z"), source: "calendar" });
    const paid = grantsOf(row({}), 7, "https://app.example.com", now);
    assert.equal(periodFor(paid, now).source, "billing");
    assert.equal(paid.limits.MAX_SOURCE_MINUTES_PER_MONTH, 300);
    assert.equal(grantsOf(row({ plan: "pro" }), 7, "https://app.example.com", now).queuePriority, 5);
    // every paid plan starts its jobs ahead of Free, and each higher plan ahead of the one below
    const ranks = PLANS.map((p) => p.queuePriority);
    assert.equal(ranks[0], 0);
    for (let i = 1; i < ranks.length; i++) assert.ok(ranks[i]! > ranks[i - 1]!, `${PLANS[i]!.name} ranks above ${PLANS[i - 1]!.name}`);
    // resource ceilings: Free 2 cores / 2400 MB, each higher plan more of both
    assert.deepEqual(free.resources, { maxCores: 2, maxMemMB: 2400 });
    PLANS.slice(1).forEach((p, i) => {
      const below = PLANS[i]?.resources ?? { maxCores: Infinity, maxMemMB: Infinity };
      assert.ok(p.resources.maxCores > below.maxCores && p.resources.maxMemMB > below.maxMemMB, `${p.name} holds more`);
    });
  });
  it("a stale period (row not yet synced past its end) falls back to the calendar month instead of counting forever", () => {
    const g: Grants = {
      plan: "creator",
      planLabel: "Creator",
      limits: {},
      watermark: false,
      period: { start: new Date("2026-08-01T00:00:00Z"), end: new Date("2026-09-01T00:00:00Z") },
    };
    assert.equal(periodFor(g, now).source, "calendar");
  });
});

describe("allowanceWindow", () => {
  const start = new Date("2026-01-31T10:00:00Z");
  const end = new Date("2027-01-31T10:00:00Z");
  it("a monthly subscription counts in its billing period", () => {
    assert.deepEqual(allowanceWindow(start, new Date("2026-02-28T10:00:00Z"), "month", new Date("2026-02-10T00:00:00Z")), {
      start,
      end: new Date("2026-02-28T10:00:00Z"),
    });
  });
  it("a yearly subscription counts in the current month of the year, anchored on the period start", () => {
    assert.deepEqual(allowanceWindow(start, end, "year", new Date("2026-02-10T00:00:00Z")), { start, end: new Date("2026-02-28T10:00:00Z") });
    assert.deepEqual(allowanceWindow(start, end, "year", new Date("2026-03-15T00:00:00Z")), {
      start: new Date("2026-02-28T10:00:00Z"),
      end: new Date("2026-03-31T10:00:00Z"),
    });
    const last = allowanceWindow(start, end, "year", new Date("2027-01-20T00:00:00Z"));
    assert.equal(last.end.toISOString(), end.toISOString(), "the last month ends with the period");
  });
  it("grants expose the window, so a yearly Pro gets 750 minutes a month", () => {
    const g = grantsOf(
      row({ plan: "pro", interval: "year", periodStart: start, periodEnd: end }),
      7,
      "https://app.example.com",
      new Date("2026-06-05T00:00:00Z"),
    );
    assert.equal(g.limits.MAX_SOURCE_MINUTES_PER_MONTH, 750);
    assert.ok(g.period && g.period.end.getTime() - g.period.start.getTime() < 32 * 86_400_000, "about a month, not a year");
  });
});

describe("mapSubscription", () => {
  const sub = (o: Record<string, unknown> = {}) =>
    ({
      id: "sub_9",
      customer: "cus_9",
      status: "active",
      cancel_at_period_end: false,
      ended_at: null,
      metadata: { userId: "u9" },
      items: {
        data: [
          {
            id: "si_1",
            current_period_start: 1_760_000_000,
            current_period_end: 1_762_600_000,
            price: { id: "price_pro_m", lookup_key: "pro_monthly", recurring: { interval: "month" } },
          },
        ],
      },
      ...o,
    }) as never;
  it("reads the plan from the price lookup key and the period from the item", () => {
    const m = mapSubscription(sub({ created: 1_760_000_100 }));
    assert.equal(m.stripeCreated?.getTime(), 1_760_000_100 * 1000);
    assert.equal(m.plan, "pro");
    assert.equal(m.interval, "month");
    assert.equal(m.unknownPrice, false);
    assert.equal(m.periodStart?.toISOString(), new Date(1_760_000_000 * 1000).toISOString());
    assert.equal(m.stripeCustomerId, "cus_9");
  });
  it("keeps an unknown price visible instead of guessing a plan", () => {
    const m = mapSubscription(
      sub({ items: { data: [{ id: "si_1", price: { id: "price_old", lookup_key: "legacy_2025", recurring: { interval: "year" } } }] } }),
    );
    assert.equal(m.plan, "unknown:price_old");
    assert.equal(m.interval, "year");
    assert.equal(m.unknownPrice, true);
  });
  it("a scheduled cancellation is read from cancel_at, or from the period-end flag, and is absent when it renews", () => {
    assert.equal(mapSubscription(sub()).cancelAt, null);
    assert.equal(mapSubscription(sub({ cancel_at_period_end: true })).cancelAt?.getTime(), 1_762_600_000 * 1000);
    const dated = mapSubscription(sub({ cancel_at: 1_761_000_000 }));
    assert.equal(dated.cancelAtPeriodEnd, false);
    assert.equal(dated.cancelAt?.getTime(), 1_761_000_000 * 1000);
  });

  it("rowDiffers sees every field a sync writes that the Billing page shows, the cancel date included", () => {
    const a = mapSubscription(sub());
    assert.equal(rowDiffers(a, mapSubscription(sub())), false);
    assert.equal(rowDiffers(null, a), true);
    assert.equal(rowDiffers(a, mapSubscription(sub({ cancel_at: 1_761_000_000 }))), true);
    assert.equal(rowDiffers(a, mapSubscription(sub({ status: "canceled" }))), true);
  });

  it("a status this SDK does not know grants nothing", () => {
    assert.equal(mapSubscription(sub({ status: "some_future_status" })).status, "incomplete");
  });
});

describe("subscriptionIdOf", () => {
  const ev = (type: string, object: Record<string, unknown>) => ({ type, data: { object } }) as never;
  it("finds the subscription on subscription, checkout and invoice events, and ignores the rest", () => {
    assert.equal(subscriptionIdOf(ev("customer.subscription.updated", { id: "sub_a" })), "sub_a");
    assert.equal(subscriptionIdOf(ev("checkout.session.completed", { subscription: "sub_b" })), "sub_b");
    assert.equal(subscriptionIdOf(ev("checkout.session.completed", { subscription: { id: "sub_b2" } })), "sub_b2");
    assert.equal(subscriptionIdOf(ev("invoice.payment_failed", { parent: { subscription_details: { subscription: "sub_c" } } })), "sub_c");
    // an account on a pre-2025 API version sends the top-level field instead of `parent`
    assert.equal(subscriptionIdOf(ev("invoice.paid", { subscription: "sub_d" })), "sub_d");
    assert.equal(subscriptionIdOf(ev("invoice.paid", { subscription: { id: "sub_e" } })), "sub_e");
    assert.equal(subscriptionIdOf(ev("checkout.session.completed", { subscription: null })), null);
    assert.equal(subscriptionIdOf(ev("payment_intent.succeeded", { id: "pi_1" })), null);
  });
});

describe("plans", () => {
  it("every paid plan has both lookup keys, and the keys are unique", () => {
    assert.equal(new Set(ALL_LOOKUP_KEYS).size, ALL_LOOKUP_KEYS.length);
    for (const k of ALL_LOOKUP_KEYS) assert.ok(planByLookupKey(k));
    assert.equal(planByLookupKey("nope"), null);
  });
  it("the website's pricing content is the server's plan list", async () => {
    const { PRICING } = await import("../../../website/content/pricing.js").catch(() => ({ PRICING: null }));
    if (!PRICING) return; // website not checked out next to the server (the package is outside the workspace)
    assert.deepEqual(
      PRICING.map((p) => ({
        name: p.name,
        price: p.price,
        minutes: p.minutes,
        storageMb: p.storageMb,
        projects: p.projects,
        watermark: p.watermark,
        first: p.firstVideoFreeMinutes,
        retention: p.retention,
      })),
      PLANS.map((p) => ({
        name: p.name,
        price: p.price,
        minutes: p.limits.MAX_SOURCE_MINUTES_PER_MONTH ?? 0,
        storageMb: p.limits.MAX_STORAGE_MB ?? 0,
        projects: p.limits.MAX_PROJECTS_PER_USER ?? 0,
        watermark: p.watermark !== false,
        first: p.firstVideoFreeMinutes,
        // a key the plan leaves out follows the instance: the website leaves it out too (never a 0 that reads as "kept")
        retention: omitBy(
          { source: p.retention.SOURCE_RETENTION_DAYS, clips: p.retention.CLIP_RETENTION_DAYS, project: p.retention.PROJECT_RETENTION_DAYS },
          isUndefined,
        ),
      })),
    );
  });
});

describe("upgrade offer links", () => {
  it("carry the offer and the project, keeping the link's own query", () => {
    const u = new URL(upgradeLink("https://app.example/settings/billing?x=1", "download", "p_1"));
    assert.equal(u.pathname, "/settings/billing");
    assert.equal(u.searchParams.get("x"), "1");
    assert.equal(u.searchParams.get("offer"), "download");
    assert.equal(u.searchParams.get("from"), "p_1");
  });

  it("leave out the project when the offer was not shown on one", () => {
    assert.equal(upgradeLink("/settings/billing", "partial_precheck"), "/settings/billing?offer=partial_precheck");
  });

  it("only take offers the app shows", () => {
    assert.equal(isUpgradeOffer("source_preview"), true);
    assert.equal(isUpgradeOffer("pricing"), false);
    assert.equal(isUpgradeOffer(null), false);
  });

  it("name the plan an upgrade offers, so Billing can lead with it", () => {
    for (const p of PLANS) {
      const next = publicPlan(p).next;
      if (next)
        assert.ok(
          PLANS.some((x) => x.name === next),
          `${p.name} → ${next}`,
        );
    }
    assert.equal(publicPlan(planOf("free")).next, "starter");
  });
});
