/**
 * Clip rights: the report the server collects after ingest about what a source's creator or platform says about
 * clipping (`sourceMeta.rights`, apps/server/src/rights/), and the one rule for what of it a person or an agent is
 * shown (`clipRightsNotice`). Shared so the project page, get_project and the server agree.
 */
import { z } from "zod";

/**
 * How much a signal is worth, strongest first. `license`: a reuse licence the platform records (Creative Commons);
 * `statement`: the creator's own words (the description, the channel page); `listing`: a third party saying so (a paid
 * clipping campaign).
 */
export const RIGHTS_STRENGTHS = ["license", "statement", "listing"] as const;

const payoutSchema = z.object({ platform: z.string(), centsPer1kViews: z.number().nullable(), currency: z.string() });

export const rightsSignalSchema = z.object({
  provider: z.string(),
  stance: z.enum(["allows", "forbids"]),
  strength: z.enum(RIGHTS_STRENGTHS),
  /** one plain English sentence, for logs and agents; screens build their own from the fields below */
  summary: z.string(),
  /** the creator's words, verbatim, when the signal came from text */
  quote: z.string().optional(),
  /**
   * a statement only: the words plainly grant or refuse clipping or reuse ("feel free to clip my streams"), not just
   * sound friendly ("share this video!"). Only an explicit statement is shown.
   */
  explicit: z.boolean().optional(),
  /** where to check it */
  url: z.string().optional(),
  /** conditions that come with an `allows` (credit, a link back), in the creator's terms */
  conditions: z.string().optional(),
  /** a licence signal: the licence's name as the platform gives it ("Creative Commons Attribution license") */
  license: z.string().optional(),
  /** a campaign signal: the campaign as listed */
  campaign: z
    .object({
      siteLabel: z.string(),
      title: z.string(),
      organization: z.string().nullable(),
      platforms: z.array(z.string()),
      payouts: z.array(payoutSchema),
    })
    .optional(),
});
export type RightsSignal = z.infer<typeof rightsSignalSchema>;

export const providerOutcomeSchema = z.discriminatedUnion("status", [
  /** `cached`: a creator-level answer reused from creator_rights, as of `checkedAt` */
  z.object({ provider: z.string(), status: z.literal("ok"), found: z.number(), cached: z.boolean().optional(), checkedAt: z.string().optional() }),
  z.object({ provider: z.string(), status: z.literal("skipped") }),
  z.object({ provider: z.string(), status: z.literal("failed"), reason: z.string() }),
]);
export type ProviderOutcome = z.infer<typeof providerOutcomeSchema>;

export const rightsReportSchema = z.object({
  version: z.number(),
  checkedAt: z.string(),
  /** the videoId the report is about: a report for another video is collected again */
  videoId: z.string().nullable(),
  /** `mixed`: sources disagree (read the signals); `unstated`: nothing found, which is not permission */
  verdict: z.enum(["allows", "forbids", "mixed", "unstated"]),
  signals: z.array(rightsSignalSchema),
  sources: z.array(providerOutcomeSchema),
  /** the channel the report is about (its strongest ref): a dismissal is kept per account per channel */
  channelRef: z.string().nullable().optional(),
});
export type RightsReport = z.infer<typeof rightsReportSchema>;

/**
 * Why an account hid the notice for a channel: `own` (it is their channel), `permission` (they have the creator's
 * permission), `hide` (they do not want it shown). Each hides it on every project from that channel.
 */
export const CLIP_RIGHTS_DISMISS_REASONS = ["own", "permission", "hide"] as const;
export type ClipRightsDismissReason = (typeof CLIP_RIGHTS_DISMISS_REASONS)[number];

export interface ClipRightsNotice {
  stance: "allows" | "forbids";
  /** the signals behind it, strongest first: licences, campaigns, and explicit statements only */
  signals: RightsSignal[];
  /** the channel it is about, which a dismissal names */
  channelRef: string | null;
  /** set when the account hid it for this channel: a screen shows nothing, an agent still sees why */
  dismissed: ClipRightsDismissReason | null;
}

/**
 * What to show about a stored report, or null. Only a clear answer is shown: every signal agrees, no source failed,
 * and at least one signal is strong on its own (a licence, a paid campaign, or the creator's explicit words). A gray
 * area (sources disagree, nothing found, a source that could not be read, only vague wording) shows nothing. Pure.
 */
export function clipRightsNotice(report: unknown, dismissed: ClipRightsDismissReason | null = null): ClipRightsNotice | null {
  const r = rightsReportSchema.safeParse(report);
  if (!r.success) return null;
  const { verdict, signals, sources } = r.data;
  if (verdict !== "allows" && verdict !== "forbids") return null;
  if (sources.some((s) => s.status === "failed")) return null;
  if (signals.some((s) => s.stance !== verdict)) return null;
  const confident = signals.filter((s) => s.strength !== "statement" || s.explicit === true);
  if (!confident.length) return null;
  return {
    stance: verdict,
    signals: [...confident].sort((a, b) => RIGHTS_STRENGTHS.indexOf(a.strength) - RIGHTS_STRENGTHS.indexOf(b.strength)),
    channelRef: r.data.channelRef ?? null,
    dismissed,
  };
}
