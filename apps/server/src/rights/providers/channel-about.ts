/**
 * What the creator says about reuse on their channel's About page: a standing policy ("all my streams are free to
 * clip", "no reuploads of my content") that covers every video. Read with the same model prompt and quote check as
 * the video description, and kept per channel (creator_rights) for a week: every project from the channel shares one
 * look. YouTube only for now; another site is a `channelText` that reads its channel page.
 */
import type { RightsProvider } from "../signals.js";
import { statementsIn } from "./creator-statement.js";

const WEEK_MS = 7 * 86_400_000;

export const channelAbout: RightsProvider = {
  id: "channel-about",
  creator: { ttlMs: WEEK_MS },
  usesModel: true,
  applies: (f) => !!f.channelUrl && (f.extractor ?? "").toLowerCase().startsWith("youtube") && f.channelRefs.length > 0,
  collect: async (f, deps, signal) => {
    if (!f.channelUrl) return [];
    const text = await deps.channelText(f.channelUrl, signal);
    if (!text?.trim()) return [];
    return statementsIn(
      text,
      f.uploader,
      {
        what: "the About page of a video channel",
        allows: "The creator invites reuse of their videos on their channel page",
        forbids: "The creator asks people not to reuse their videos, on their channel page",
        url: f.channelUrl,
        functionId: "rights.channel-about",
      },
      deps,
      signal,
    );
  },
};
