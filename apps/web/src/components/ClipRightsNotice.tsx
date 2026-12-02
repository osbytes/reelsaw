import { useMutation } from "@tanstack/react-query";
import * as DropdownMenu from "@radix-ui/react-dropdown-menu";
import * as Popover from "@radix-ui/react-popover";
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

/** Hide the notice for the channel with a reason; a toast offers Undo. */
function useDismiss(projectId: string, onChanged: () => unknown) {
  const { t } = useLingui();
  const trpc = useTRPC();
  const update = useMutation(trpc.projects.update.mutationOptions());
  const set = (reason: ClipRightsDismissReason | null) => update.mutateAsync({ id: projectId, clipRightsDismissed: reason }).then(onChanged);
  const failed = (e: unknown) => {
    const why = e instanceof Error ? e.message : t`something went wrong`;
    toast.error(t`Couldn’t save that: ${why}`);
  };
  return (reason: ClipRightsDismissReason) =>
    void set(reason)
      .then(() => toast(t`Hidden on this channel’s projects`, { action: { label: t`Undo`, onClick: () => void set(null).catch(failed) } }))
      .catch(failed);
}

/** The reasons to hide it, in the order the menu and the popover list them. */
function useReasons(): [ClipRightsDismissReason, string][] {
  const { t } = useLingui();
  return [
    ["own", t`This is my channel`],
    ["permission", t`I have the creator’s permission`],
    ["hide", t`Don’t show this for this channel`],
  ];
}

function Signals({ notice }: { notice: Notice }) {
  const { t } = useLingui();
  return (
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
  );
}

interface Props {
  projectId: string;
  notice: Notice;
  onChanged: () => unknown;
}

/**
 * The creator invites clipping: a quiet chip in the project's header line; the details, the link and Hide open from it.
 * An invitation needs no attention until someone wants the terms.
 */
export function ClipRightsChip({ projectId, notice, onChanged }: Props) {
  const { t } = useLingui();
  const dismiss = useDismiss(projectId, onChanged);
  const reasons = useReasons();
  const campaign = notice.signals.some((s) => s.campaign);
  const label = campaign ? t`Paid clipping campaign` : t`Clipping invited`;
  return (
    <Popover.Root>
      <Popover.Trigger asChild>
        <button type="button" className="inline-flex items-center gap-1 leading-5 text-ok hover:underline" title={t`What the creator says about clipping`}>
          <Scissors className="h-3.5 w-3.5" aria-hidden />
          {label}
        </button>
      </Popover.Trigger>
      <Popover.Portal>
        <Popover.Content
          align="start"
          sideOffset={8}
          collisionPadding={12}
          className="z-50 flex w-[min(380px,calc(100vw-24px))] flex-col gap-3 rounded-[14px] border border-line bg-panel p-3.5 text-xs shadow-pop"
        >
          <Signals notice={notice} />
          <div className="flex flex-wrap items-center gap-1.5 border-t border-line pt-2.5">
            <span className="text-ink3">{t`Hide for this channel:`}</span>
            {reasons.map(([reason, text]) => (
              <Popover.Close key={reason} asChild>
                <button type="button" className="btn-ghost px-2 py-0.5 text-xs" onClick={() => dismiss(reason)}>
                  {text}
                </button>
              </Popover.Close>
            ))}
          </div>
        </Popover.Content>
      </Popover.Portal>
    </Popover.Root>
  );
}

/**
 * The creator asks people not to reuse: a line beside the source, since it is worth seeing before clipping. The owner
 * can hide it for the channel with a reason.
 */
export function ClipRightsNotice({ projectId, notice, onChanged }: Props) {
  const { t } = useLingui();
  const dismiss = useDismiss(projectId, onChanged);
  const reasons = useReasons();
  return (
    <div className="flex items-start gap-2 rounded-[10px] bg-warn-soft px-2.5 py-1.5 text-xs">
      <Hand className="mt-0.5 h-3.5 w-3.5 shrink-0 text-warn" aria-hidden />
      <Signals notice={notice} />
      <DropdownMenu.Root>
        <DropdownMenu.Trigger asChild>
          <button type="button" className="btn-quiet -my-0.5 px-1 py-0.5 text-ink3" aria-label={t`Hide this`} title={t`Hide this`}>
            <X className="h-3.5 w-3.5" />
          </button>
        </DropdownMenu.Trigger>
        <DropdownMenu.Portal>
          <DropdownMenu.Content side="bottom" align="end" sideOffset={6} className="menu w-[240px]">
            {reasons.map(([reason, text]) => (
              <DropdownMenu.Item key={reason} className="menu-item" onSelect={() => dismiss(reason)}>
                {text}
              </DropdownMenu.Item>
            ))}
          </DropdownMenu.Content>
        </DropdownMenu.Portal>
      </DropdownMenu.Root>
    </div>
  );
}
