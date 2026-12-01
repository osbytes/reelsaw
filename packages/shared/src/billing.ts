/**
 * Billing routes the server and the web app both refer to: the Billing page, where Stripe sends people back
 * (and with which outcome), and the sign-up hand-off that lands a chosen plan on that page. One definition so
 * a renamed route cannot leave the server redirecting to a page that no longer exists.
 */
export const BILLING_PATH = "/settings/billing";

/** `?checkout=` values Stripe returns with (success / cancel URLs, the portal's after-completion redirect). */
export const CHECKOUT_OUTCOMES = ["success", "canceled", "changed"] as const;
export type CheckoutOutcome = (typeof CHECKOUT_OUTCOMES)[number];
export const isCheckoutOutcome = (v: string | null | undefined): v is CheckoutOutcome => CHECKOUT_OUTCOMES.includes(v as CheckoutOutcome);

export const CHECKOUT_PARAM = "checkout";
export const PLAN_PARAM = "plan";
export const INTERVAL_PARAM = "interval";
/** The project an upgrade offer was shown on: Billing passes it to checkout, and only that project is finished and re-rendered by itself after the plan change. */
export const FROM_PROJECT_PARAM = "from";

export type BillingInterval = "month" | "year";

/** The plan an account is on without a subscription. Nothing to check out, so a sign-up for it skips the Billing page. */
export const FREE_PLAN = "free";

/** The Billing page, optionally with the outcome of a Stripe round trip. */
export function billingPath(outcome?: CheckoutOutcome): string {
  return outcome ? `${BILLING_PATH}?${CHECKOUT_PARAM}=${outcome}` : BILLING_PATH;
}

/** The Billing page with a plan to start Checkout for (the website's sign-up buttons end up here). */
export function billingPlanPath(plan: string, interval: BillingInterval): string {
  return `${BILLING_PATH}?${PLAN_PARAM}=${encodeURIComponent(plan)}&${INTERVAL_PARAM}=${interval}`;
}

/** Which upgrade offer sent someone to the Billing page: the page leads with what that offer promised, and analytics reads each offer's path to checkout. */
export const OFFER_PARAM = "offer";

/**
 * Every place the app offers an upgrade (also the `placement` of `upgrade_offer_shown` / `upgrade_clicked`):
 * the Download ask (from a clip or the command palette) and the watermark notice, a video clipped only in part (on the project, or before it is created),
 * a quota refusal or precheck, the low-resolution editing preview (player and editor), and clips waiting for render capacity.
 */
export const UPGRADE_OFFERS = [
  "download",
  "palette_download",
  "watermark",
  "partial_project",
  "partial_precheck",
  "refusal",
  "precheck",
  "source_preview",
  "editor_source_preview",
  "capacity_wait",
] as const;
export type UpgradeOffer = (typeof UPGRADE_OFFERS)[number];
export const isUpgradeOffer = (v: string | null | undefined): v is UpgradeOffer => UPGRADE_OFFERS.includes(v as UpgradeOffer);

/** An upgrade offer's link (the Billing page, absolute or not) carrying the offer and, when it was shown on one, the project. */
export function upgradeLink(href: string, offer: UpgradeOffer, projectId?: string): string {
  const [path, query = ""] = href.split("?", 2) as [string, string?];
  const q = new URLSearchParams(query);
  q.set(OFFER_PARAM, offer);
  if (projectId) q.set(FROM_PROJECT_PARAM, projectId);
  return `${path}?${q.toString()}`;
}
