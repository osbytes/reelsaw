import { msg } from "@lingui/core/runtime-macro";
import { t } from "@/lib/i18n";
import { PRICING } from "@/content/pricing";
import { defaultOgAlt, ogContentType, ogSize, renderOgImage } from "@/lib/og";

export const alt = t(msg`${{ defaultOgAlt: defaultOgAlt }} — pricing`);
export const size = ogSize;
export const contentType = ogContentType;

export default function Image() {
  return renderOgImage({
    eyebrow: t(msg`Pricing`),
    title: t(msg`Start free hosted, or self-host for $0`),
    description: t(msg`Hosted plans are metered in minutes of source video, never per clip. Self-hosted has no plan, no meter and no watermark.`),
    visual: {
      kind: "plans",
      plans: [
        { label: t(msg`Self-hosted`), price: "$0", minutes: t(msg`No meter, no watermark`), accent: true },
        ...PRICING.map((p) => ({
          label: p.label,
          price: p.price ? t(msg`$${{ n: p.price.month }}/mo`) : "$0",
          minutes: t(msg`${{ n: p.minutes }} min a month`),
        })),
      ],
    },
  });
}
