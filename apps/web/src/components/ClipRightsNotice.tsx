import { useMutation } from "@tanstack/react-query";
import * as DropdownMenu from "@radix-ui/react-dropdown-menu";
import { Hand, Scissors, X } from "lucide-react";
import { t } from "@lingui/core/macro";
import { useLingui } from "@lingui/react/macro";
import { toast } from "sonner";
import { formatList, formatMoney, formatNumber, type ClipRightsDismissReason, type ClipRightsNotice as Notice, type RightsSignal } from "@reelsaw/shared";
import { useTRPC } from "../lib/trpc";

/** One signal as a sentence: built here from its fields so it reads in the viewer's language. */
function line(s: RightsSignal): { lead: string; detail: string | null } {
  const c = s.campaign;
  if (c) {
    const rates = c.payouts.filter((p) => p.centsPer1kViews !== null);
    const detail = [
      ...rates.map((p) => {
        const rate = formatMoney(p.centsPer1kViews ?? 0, p.currency);
        const views = formatNumber(1000);
        const { platform } = p;
        return t`${rate} per ${views} views on ${platform}`;
      }),
      ...(c.platforms.length && !rates.length ? [formatList(c.platforms)] : []),
    ].join(" · ");
    const { title, siteLabel } = c;
    return { lead: t`The creator pays for clips: ${title} on ${siteLabel}`, detail: detail || null };
  }
  if (s.strength === "license") {
    const license = s.license ?? "";
    return s.stance === "allows"
      ? { lead: t`The uploader licenses this video for reuse (${license})`, detail: s.conditions ?? null }
      : { lead: t`The licence (${license}) forbids edits, and a clip is an edit`, detail: null };
  }
  const quote = s.quote ?? "";
  return s.stance === "allows"
    ? { lead: t`The creator invites clipping: “${quote}”`, detail: s.conditions ?? null }
    : { lead: t`The creator asks people not to reuse their videos: “${quote}”`, detail: null };
}

/**
 * What the source's creator or platform says about clipping, shown only when it is clear (clipRightsNotice decides,
 * on the server). The owner can hide it for the channel with a reason; a toast offers to undo.
 */
export function ClipRightsNotice({ projectId, notice, onChanged }: { projectId: string; notice: Notice | null; onChanged: () => unknown }) {
  const { t } = useLingui();
  const trpc = useTRPC();
  const update = useMutation(trpc.projects.update.mutationOptions());
  if (!notice || notice.dismissed) return null;
  const set = (reason: ClipRightsDismissReason | null) => update.mutateAsync({ id: projectId, clipRightsDismissed: reason }).then(onChanged);
  const failed = (e: unknown) => {
    const why = e instanceof Error ? e.message : t`something went wrong`;
    toast.error(t`Couldn’t save that: ${why}`);
  };
  const dismiss = (reason: ClipRightsDismissReason) =>
    void set(reason)
      .then(() => toast(t`Hidden on this channel’s projects`, { action: { label: t`Undo`, onClick: () => void set(null).catch(failed) } }))
      .catch(failed);
  const allows = notice.stance === "allows";
  const Icon = allows ? Scissors : Hand;
  return (
    <div className={`flex items-start gap-2 rounded-[10px] px-2.5 py-1.5 text-xs ${allows ? "bg-ok-soft" : "bg-warn-soft"}`}>
      <Icon className={`mt-0.5 h-3.5 w-3.5 shrink-0 ${allows ? "text-ok" : "text-warn"}`} aria-hidden />
      <ul className="min-w-0 flex-1 space-y-1">
        {notice.signals.slice(0, 2).map((s) => {
          const { lead, detail } = line(s);
          return (
            <li key={`${s.provider}:${s.url ?? ""}:${s.quote ?? ""}`} className="flex flex-wrap items-baseline gap-x-2">
              <span className="text-ink">{lead}</span>
              {detail && <span className="text-ink2">{detail}</span>}
              {s.url && (
                <a href={s.url} target="_blank" rel="noreferrer" className="font-semibold text-acc-text">
                  {t`Source`}
                </a>
              )}
            </li>
          );
        })}
      </ul>
      <DropdownMenu.Root>
        <DropdownMenu.Trigger asChild>
          <button type="button" className="btn-quiet -my-0.5 px-1 py-0.5 text-ink3" aria-label={t`Hide this`} title={t`Hide this`}>
            <X className="h-3.5 w-3.5" />
          </button>
        </DropdownMenu.Trigger>
        <DropdownMenu.Portal>
          <DropdownMenu.Content side="bottom" align="end" sideOffset={6} className="menu w-[240px]">
            <DropdownMenu.Item className="menu-item" onSelect={() => dismiss("own")}>
              {t`This is my channel`}
            </DropdownMenu.Item>
            <DropdownMenu.Item className="menu-item" onSelect={() => dismiss("permission")}>
              {t`I have the creator’s permission`}
            </DropdownMenu.Item>
            <DropdownMenu.Item className="menu-item" onSelect={() => dismiss("hide")}>
              {t`Don’t show this for this channel`}
            </DropdownMenu.Item>
          </DropdownMenu.Content>
        </DropdownMenu.Portal>
      </DropdownMenu.Root>
    </div>
  );
}
