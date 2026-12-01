/**
 * The top of Billing when an upgrade offer sent the visitor (enterprise edition; see ../LICENSE): what that offer
 * promised, the plan that gives it and one button to Checkout, before the account summary and the full plan grid.
 * Shown from the first render (the offer is in the URL), so the plan line fills in while billing.get loads instead of
 * the panel arriving later and pushing the page down.
 */
import { formatMoney, formatNumber, type UpgradeOffer } from "@reelsaw/shared";
import { Trans, useLingui } from "@lingui/react/macro";
import type { inferRouterOutputs } from "@trpc/server";
import type { AppRouter } from "@reelsaw/server";
import { Pending, Skeleton } from "../../components/ui";

type Plan = inferRouterOutputs<AppRouter>["billing"]["get"]["plans"][number];

const usd = (dollars: number) => formatMoney(Math.round(dollars * 100), "USD");

/** The offers that promise the same thing read the same here. */
type Gain = "watermark" | "source" | "minutes" | "queue";
const GAIN: Record<UpgradeOffer, Gain> = {
  download: "watermark",
  palette_download: "watermark",
  watermark: "watermark",
  source_preview: "source",
  editor_source_preview: "source",
  partial_project: "minutes",
  partial_precheck: "minutes",
  refusal: "minutes",
  precheck: "minutes",
  capacity_wait: "queue",
};

export function OfferPanel({
  offer,
  forProject,
  plan,
  loading,
  interval,
  busy,
  onCheckout,
}: {
  offer: UpgradeOffer;
  /** the offer was shown on a project, which is finished by itself after checkout */
  forProject: boolean;
  /** the plan an upgrade from the current one offers; undefined while loading or at the top plan */
  plan: Plan | undefined;
  loading: boolean;
  interval: "month" | "year";
  busy: boolean;
  onCheckout: (plan: string) => void;
}) {
  const { t } = useLingui();
  const gain = GAIN[offer];
  const headline =
    gain === "watermark"
      ? t`Clips without the watermark`
      : gain === "source"
        ? t`Edit from the full-quality video`
        : gain === "minutes"
          ? t`Clip the whole video`
          : t`Start your renders sooner`;
  const label = plan?.label ?? "";
  const minutes = formatNumber(plan?.limits.MAX_SOURCE_MINUTES_PER_MONTH ?? 0);
  const what = !plan
    ? ""
    : gain === "watermark"
      ? forProject
        ? t`${label} removes the watermark, and Reelsaw renders this project's clips again without it by itself.`
        : t`${label} removes the watermark from your clips.`
      : gain === "source"
        ? t`${label} loads your video at full quality in the editor. Your clips already render in HD on every plan.`
        : gain === "minutes"
          ? forProject
            ? t`${label} gives ${minutes} minutes of video a month, and Reelsaw finishes this video by itself after checkout.`
            : t`${label} gives ${minutes} minutes of video a month.`
          : t`${label} starts your jobs ahead of Free and runs more of them at once.`;
  const price = plan?.price ? (interval === "year" ? t`${usd(plan.price.year)} a year` : t`${usd(plan.price.month)} a month`) : "";

  return (
    <section className="flex flex-col gap-3 rounded-[16px] border border-acc bg-acc-soft p-5" aria-label={headline}>
      <h2 className="text-[15px] font-bold">{headline}</h2>
      {loading ? (
        <div className="flex flex-col gap-3">
          <Skeleton className="h-4 w-3/4" />
          <Skeleton className="h-8 w-44" />
        </div>
      ) : plan ? (
        <>
          <p className="text-sm text-ink2">
            {what} <span className="font-mono text-ink">{price}</span>
          </p>
          <div className="flex flex-wrap items-center gap-3">
            <button type="button" className="btn-primary min-w-[11rem]" disabled={busy} aria-busy={busy} onClick={() => onCheckout(plan.name)}>
              <Pending busy={busy}>
                <Trans>Continue with {label}</Trans>
              </Pending>
            </button>
            <span className="text-xs text-ink3">
              <Trans>Checkout is on Stripe. Every plan is compared below.</Trans>
            </span>
          </div>
        </>
      ) : (
        <p className="text-sm text-ink2">
          <Trans>Your plan already includes the most there is. Every plan is compared below.</Trans>
        </p>
      )}
    </section>
  );
}
