import { msg } from "@lingui/core/runtime-macro";
import { t } from "@/lib/i18n";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { COMPETITORS, competitorBySlug } from "@/content/competitors";
import { defaultOgAlt, defaultOgDescription, defaultOgTitle, ogBlurb, ogContentType, ogSize, renderOgImage } from "@/lib/og";

export const size = ogSize;
export const contentType = ogContentType;
export const alt = defaultOgAlt;

export function generateStaticParams() {
  return COMPETITORS.map((c) => ({ slug: c.slug }));
}

/** public/logos/<slug>.svg or .png when the vendor's mark is there, else the card draws a monogram */
function logoFile(slug: string) {
  return [`${slug}.svg`, `${slug}.png`].find((f) => existsSync(join(process.cwd(), "public/logos", f)));
}

export default async function Image({ params }: { params: Promise<{ slug: string }> }) {
  const { slug } = await params;
  const c = competitorBySlug(slug);
  if (!c) {
    return renderOgImage({ title: defaultOgTitle, description: defaultOgDescription });
  }
  return renderOgImage({
    eyebrow: t(msg`Reelsaw vs ${{ name: c.name }}`),
    title: c.h1,
    description: ogBlurb(c.metaDescription),
    visual: { kind: "versus", name: c.name, logo: logoFile(c.slug), glance: c.glance },
  });
}
