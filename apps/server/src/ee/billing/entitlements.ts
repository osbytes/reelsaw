/**
 * What an account's subscription grants, from the cached `billing_subscriptions` row (rewritten from Stripe by
 * the sync job). One indexed read per call; quota.ts calls it inside the transaction that enforces the number,
 * so a plan change that committed a moment ago is what the next check sees.
 */
import { eq, inArray } from "drizzle-orm";
import { schema, type Db } from "../../db/index.js";
import { BILLING_STATUSES, type BillingInterval, type BillingSubscriptionRow } from "../../db/schema.js";
import type { Entitlements, Grants } from "../../quota.js";
import { FREE, planOf, type Plan } from "./plans.js";
import { billingPath } from "@reelsaw/shared";

/** Statuses under which the plan is in force (past_due only inside the grace period). */
export const LIVE_STATUSES = new Set(["trialing", "active", "past_due", "complimentary"]);

/**
 * The plan in force for a row: active and trialing grant it; past_due keeps it for `graceDays` after the first
 * failed payment; complimentary always; everything else (canceled, unpaid, incomplete, paused, no row) is Free.
 */
/** What the plan decision reads: a full row, or the values a sync is about to write. */
export type PlanInput = Pick<BillingSubscriptionRow, "status" | "plan" | "pastDueSince" | "updatedAt">;

export function effectivePlan(
  row: PlanInput | null | undefined,
  graceDays: number,
  now = new Date(),
): { plan: Plan; reason: "none" | "active" | "trialing" | "complimentary" | "grace" | "lapsed" | "ended" } {
  if (!row) return { plan: FREE, reason: "none" };
  switch (row.status) {
    case "active":
      return { plan: planOf(row.plan), reason: "active" };
    case "trialing":
      return { plan: planOf(row.plan), reason: "trialing" };
    case "complimentary":
      return { plan: planOf(row.plan), reason: "complimentary" };
    case "past_due": {
      const since = row.pastDueSince ?? row.updatedAt;
      return now.getTime() < since.getTime() + graceDays * 86_400_000 ? { plan: planOf(row.plan), reason: "grace" } : { plan: FREE, reason: "lapsed" };
    }
    default:
      return { plan: FREE, reason: "ended" };
  }
}

/**
 * The day a scheduled cancellation ends a paid plan the account still has, else null. Stripe keeps `cancel_at` on
 * a subscription after it ends, so an ended, lapsed or complimentary row can carry one: the one check the Billing
 * page, `get_billing` and the "plan ends" mail use for "a cancellation is pending".
 */
export function pendingCancelAt(row: (PlanInput & { cancelAt: Date | null }) | null | undefined, graceDays: number, now = new Date()): Date | null {
  if (!row?.cancelAt) return null;
  const { reason } = effectivePlan(row, graceDays, now);
  return reason === "active" || reason === "trialing" || reason === "grace" ? row.cancelAt : null;
}

/** `k` calendar months after `anchor`, the day clamped to the target month's length (31 Jan + 1 → 28/29 Feb, + 2 → 31 Mar). */
function monthsAfter(anchor: Date, k: number): Date {
  const y = anchor.getUTCFullYear();
  const m = anchor.getUTCMonth() + k;
  const last = new Date(Date.UTC(y, m + 1, 0)).getUTCDate();
  return new Date(Date.UTC(y, m, Math.min(anchor.getUTCDate(), last), anchor.getUTCHours(), anchor.getUTCMinutes(), anchor.getUTCSeconds()));
}

/**
 * The window a plan's monthly minutes count in. Monthly subscriptions: the billing period. Yearly ones: the
 * current month of the year, each anchored on the period start's day (the allowance is per month, not 12× at
 * once); the last one ends with the period.
 */
export function allowanceWindow(periodStart: Date, periodEnd: Date, interval: BillingInterval | null, now: Date): { start: Date; end: Date } {
  if (interval !== "year") return { start: periodStart, end: periodEnd };
  let k = 0;
  while (monthsAfter(periodStart, k + 1) <= now && monthsAfter(periodStart, k + 1) < periodEnd) k++;
  const end = monthsAfter(periodStart, k + 1);
  return { start: monthsAfter(periodStart, k), end: end < periodEnd ? end : periodEnd };
}

export function grantsOf(row: BillingSubscriptionRow | null | undefined, graceDays: number, appUrl: string, now = new Date()): Grants {
  const { plan, reason } = effectivePlan(row, graceDays, now);
  const next = plan.next ? planOf(plan.next) : null;
  const period =
    row && plan !== FREE && row.periodStart && row.periodEnd && reason !== "complimentary"
      ? allowanceWindow(row.periodStart, row.periodEnd, row.interval, now)
      : null;
  const nextMinutes = next?.limits.MAX_SOURCE_MINUTES_PER_MONTH;
  return {
    plan: plan.name,
    planLabel: plan.label,
    limits: plan.limits,
    watermark: plan.watermark,
    firstVideoFreeMinutes: plan.firstVideoFreeMinutes,
    retention: plan.retention,
    queuePriority: plan.queuePriority,
    sourceHeight: plan.sourceHeight,
    resources: plan.resources,
    period,
    ...(next
      ? {
          upgrade: {
            text: `${next.label} gives ${nextMinutes ? `${nextMinutes.toLocaleString("en-US")} minutes a month` : "more"}`,
            url: new URL(billingPath(), appUrl).toString(),
            plan: next.name,
            planLabel: next.label,
            limits: next.limits,
            monthlyPrice: next.price?.month,
            watermark: next.watermark,
            sourceHeight: next.sourceHeight,
            resources: next.resources,
          },
        }
      : {}),
  };
}

export function createEntitlements(deps: {
  graceDays: () => number;
  appUrl: string;
  /** FREE_RESERVE_CORES: the cores of a machine Free accounts' leases leave for paid ones (0 = none) */
  freeReserveCores?: () => number;
}): Entitlements & Required<Pick<Entitlements, "retentionGroups">> & { rowFor(db: Db, userId: string): Promise<BillingSubscriptionRow | null> } {
  const rowFor = async (db: Db, userId: string) =>
    (await db.query.billingSubscriptions.findFirst({ where: eq(schema.billingSubscriptions.userId, userId) })) ?? null;
  return {
    rowFor,
    async grantsFor(db, userId) {
      const g = grantsOf(await rowFor(db, userId), deps.graceDays(), deps.appUrl);
      return g.plan === FREE.name ? { ...g, reserveCores: deps.freeReserveCores?.() ?? 0 } : g;
    },
    async retentionGroups(db) {
      // only rows that can put a paid plan in force; the decision itself is effectivePlan's, as for every other grant
      const rows = await db.query.billingSubscriptions.findMany({
        where: inArray(
          schema.billingSubscriptions.status,
          BILLING_STATUSES.filter((s) => LIVE_STATUSES.has(s)),
        ),
        columns: { userId: true, status: true, plan: true, pastDueSince: true, updatedAt: true },
      });
      const now = new Date();
      const byPlan = new Map<string, string[]>();
      for (const r of rows) {
        const { plan } = effectivePlan(r, deps.graceDays(), now);
        if (plan === FREE) continue;
        byPlan.set(plan.name, [...(byPlan.get(plan.name) ?? []), r.userId]);
      }
      return { free: FREE.retention, plans: [...byPlan].map(([name, userIds]) => ({ plan: name, retention: planOf(name).retention, userIds })) };
    },
  };
}
