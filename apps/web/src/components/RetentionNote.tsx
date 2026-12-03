/**
 * When the instance's retention policy removes this project's files or the project (projects.get `retention`,
 * apps/server/src/retention.ts): one short line in the project header, the details on hover, nothing when the policy
 * keeps everything. "Kept" when the owner chose Keep in the project menu.
 */
import { t } from "@lingui/core/macro";
import { Trans } from "@lingui/react/macro";
import { formatDay } from "@reelsaw/shared";
import { type ProjectRetention, retentionApplies } from "../lib/retention";

/** within this many days the line turns to the warning colour */
const SOON_DAYS = 7;

export function RetentionNote({ retention: r }: { retention: ProjectRetention }) {
  if (r.keep)
    return (
      <span className="leading-5 text-ink3" title={t`Keep is on: the retention policy never removes this project, its source or its clips.`}>
        <Trans>Kept</Trans>
      </span>
    );
  if (!retentionApplies(r)) return null;
  const dates = [r.sourceExpiresAt, r.clipsExpireAt, r.projectExpiresAt].filter((d): d is string => !!d).sort();
  const first = dates[0];
  if (!first) return null;
  const day = formatDay(first);
  const soon = new Date(first).getTime() - Date.now() < SOON_DAYS * 86_400_000;
  const lines = [
    r.sourceExpiresAt ? t`Source video removed on ${formatDay(r.sourceExpiresAt)}` : null,
    r.clipsExpireAt ? t`First rendered clip file removed on ${formatDay(r.clipsExpireAt)}` : null,
    r.projectExpiresAt ? t`Project moves to Deleted on ${formatDay(r.projectExpiresAt)}` : null,
    t`Any change starts the count again. Choose Keep in the project menu to keep everything.`,
  ].filter((s): s is string => !!s);
  return (
    <span className={`leading-5 ${soon ? "text-warn" : "text-ink3"}`} title={lines.join("\n")}>
      {first === r.projectExpiresAt ? <Trans>Moves to Deleted {day}</Trans> : <Trans>Files removed {day}</Trans>}
    </span>
  );
}
