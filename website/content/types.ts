export type Faq = { q: string; a: string };
export type Link = { href: string; label: string };
export type Table = { columns: string[]; rows: string[][] };
export type Section = { heading: string; paragraphs?: string[]; bullets?: string[]; table?: Table };

/** One row of the feature-by-feature table: Reelsaw's cell is fixed, each competitor fills `them`. */
export type FeatureKey =
  | "entry"
  | "free"
  | "watermark"
  | "openSource"
  | "selfHost"
  | "local"
  | "providers"
  | "moments"
  | "reframe"
  | "captions"
  | "fillers"
  | "dubbing"
  | "publishing"
  | "agents"
  | "cap"
  | "accounts";

export type Competitor = {
  slug: string;
  name: string;
  site: string;
  pricingUrl: string;
  /** ISO date the vendor's public pricing page was read */
  checked: string;
  metaTitle: string;
  metaDescription: string;
  h1: string;
  intro: string[];
  pricing: { summary: string; plans: { name: string; price: string; includes: string }[]; note?: string };
  them: Record<FeatureKey, string>;
  /** The share card's three rows, a short reading of `them` (openSource, selfHost, local) */
  glance: Glance;
  betterAt: string[];
  pickThem: string[];
  pickReelsaw: string[];
  faqs: Faq[];
  sources: Link[];
};

/**
 * The picture a page leads with: the right half of its Open Graph card and, on the page, a figure under the intro.
 * Every kind is real output from content/demo.ts (or a real command), never a mock-up.
 */
export type PageVisual =
  /** Three of the demo run's rendered clips */
  | { kind: "clips" }
  /** A 16:9 source beside the 9:16 clip Reelsaw cut from it (a REFRAMES file in content/demo.ts) */
  | { kind: "reframe"; file: "game" | "talk" | "podcast-6" | "podcast-11" }
  /** The Most replayed stream with the peaks Reelsaw took */
  | { kind: "heatmap" }
  /**
   * A few lines of a terminal: `$ ` a command, `> ` a prompt, `→ ` a result, anything else a tool call. `partners`
   * are the products the page integrates with, shown as "Reelsaw + partner" with their marks from public/logos/: one
   * (n8n), or a fan with the first in front (Claude, then the other clients the page documents).
   */
  | { kind: "terminal"; lines: string[]; partners?: Partner[] };

/** A product Reelsaw works with, and its mark: a file name in public/logos/ (the vendor's own icon). */
export type Partner = { name: string; logo: string };

/** Yes, no or partly, for a comparison card's short rows. */
export type Glance = Record<"openSource" | "selfHost" | "local", "yes" | "no" | "partly">;

export type Guide = {
  slug: string;
  metaTitle: string;
  metaDescription: string;
  h1: string;
  intro: string[];
  sections: Section[];
  faqs: Faq[];
  sources: Link[];
  /** ISO date the page's facts were last checked; guides without one use CHECKED */
  updated?: string;
  /** Small print under the page, such as "not affiliated with" a game publisher */
  disclaimer?: string;
  /** The page's picture: its share card's visual and a figure under the intro  */
  visual?: PageVisual;
};

/** A use-case page: a guide aimed at one kind of footage or one trending search, with a short nav label. */
export type UseCase = Guide & { updated: string; nav: string; hint: string };
