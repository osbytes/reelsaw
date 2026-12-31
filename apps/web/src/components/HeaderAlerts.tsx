/**
 * Status chips for the top bar and the editor header (jobs paused, a stale bundle).
 * From `lg` each chip shows its full label. Below that they fold into one icon button; a tap opens a popover with
 * the words and the link or action, so nothing depends on hover (docs/PRINCIPLES.md).
 */
import { Link } from "react-router";
import { ChevronRight } from "lucide-react";
import { useQuery } from "@tanstack/react-query";
import { useTRPC } from "../lib/trpc";
import * as Popover from "@radix-ui/react-popover";
import { useLingui } from "@lingui/react/macro";
import { plural } from "@lingui/core/macro";
import { useMe, useSystemStatus } from "../lib/account";
import { refreshForNewVersion, useStaleChunkNudge } from "../lib/stale-chunk";
import { useUnsaved } from "../lib/unsaved";
import { urgent, useModelLifecycle } from "./ModelRetirement";
import { modelOf } from "@reelsaw/shared";

type Tone = "acc" | "warn" | "err";
const TONE: Record<Tone, string> = { acc: "bg-acc-soft", warn: "bg-warn-soft", err: "bg-err-soft" };

export interface HeaderAlert {
  id: string;
  glyph: string;
  /** What the chip and the popover say. */
  label: string;
  detail: string;
  tone: Tone;
  href?: string;
  onClick?: () => void;
}

export function useHeaderAlerts(): HeaderAlert[] {
  const { t } = useLingui();
  // workers report what they are short of every 15 s (ops/workers.ts), so polling faster only repeats the same answer
  const paused = useSystemStatus(30_000).data?.paused;
  const isAdmin = useMe().data?.role === "admin";
  const stale = useStaleChunkNudge();
  const dirty = useUnsaved();
  // admins only (the query is off for everyone else): a model in use that its provider is retiring
  const lifecycle = useModelLifecycle().data;
  // admins only: Reelsaw started without working models (MODEL_CHECK=warn, the desktop app) and new projects wait
  const trpc = useTRPC();
  const modelProblem = useQuery({ ...trpc.admin.models.get.queryOptions(), enabled: isAdmin, refetchInterval: 30_000 }).data?.problem;
  const alerts: HeaderAlert[] = [];
  if (isAdmin && modelProblem) {
    alerts.push({
      id: "models-not-ready",
      glyph: "!",
      label: t`Choose models · Set up`,
      detail: t`The models in use do not answer, so new projects wait. Open Settings → System → Models to choose working ones.`,
      tone: "err",
      href: "/settings/system#models",
    });
  }
  if (stale) {
    alerts.push({
      id: "stale",
      glyph: "↑",
      label: dirty ? t`Save, then refresh` : t`Newer version · Refresh`,
      detail: dirty ? t`A newer version is ready. Refreshing now would discard unsaved edits.` : t`This tab is running an older version.`,
      tone: "acc",
      onClick: refreshForNewVersion,
    });
  }
  if (paused) {
    const reason = paused === "disk" ? t`disk nearly full` : t`${paused} busy`;
    alerts.push({
      id: "paused",
      glyph: "◷",
      label: t`Jobs paused · ${reason}`,
      detail: t`Heavy jobs wait until a worker has room`,
      tone: "warn",
      // admins land on the workers that are short; everyone else has nothing to change, so it stays a note
      ...(isAdmin ? { href: "/settings/system#workers" } : {}),
    });
  }
  const first = lifecycle?.models.find((m) => m.retirement);
  if (isAdmin && lifecycle && first?.retirement) {
    const r = first.retirement;
    const name = modelOf(first.model);
    const days = r.daysLeft ?? 0;
    const others = lifecycle.retiring - 1;
    const label =
      r.status === "retired"
        ? t`${name} retired · Review`
        : r.status === "deprecated"
          ? t`${name} deprecated · Review`
          : plural(days, { one: `${name} retires in # day · Review`, other: `${name} retires in # days · Review` });
    alerts.push({
      id: "model-retirement",
      glyph: "!",
      label: others > 0 ? `${label} ${plural(others, { one: "(+# more)", other: "(+# more)" })}` : label,
      detail: t`A model in use is being retired by its provider. Open Settings → System → Models to switch.`,
      tone: urgent(lifecycle.worst) ? "err" : "warn",
      href: "/settings/system#models",
    });
  }
  return alerts;
}

/** The name is the visible text (WCAG 2.5.3); `title` adds what it means, as the description. */
function AlertChip({ alert }: { alert: HeaderAlert }) {
  const className = `chip min-w-0 shrink-0 ${TONE[alert.tone]} text-ink no-underline`;
  const inner = (
    <>
      <span className="relative -top-px font-mono leading-none" aria-hidden>
        {alert.glyph}
      </span>
      {alert.label}
    </>
  );
  if (alert.href) {
    return (
      <Link to={alert.href} className={className} title={alert.detail}>
        {inner}
      </Link>
    );
  }
  return (
    <button type="button" className={className} title={alert.detail} onClick={alert.onClick}>
      {inner}
    </button>
  );
}

/** One row of the popover: the alert's words, and the whole row is its link or action when it has one. */
function AlertRow({ alert }: { alert: HeaderAlert }) {
  const inner = (
    <>
      <span className="w-4 shrink-0 text-center font-mono leading-5" aria-hidden>
        {alert.glyph}
      </span>
      <span className="min-w-0 flex-1">
        <span className="block font-semibold">{alert.label}</span>
        <span className="block text-xs text-ink2">{alert.detail}</span>
      </span>
      {alert.href && <ChevronRight className="mt-0.5 h-4 w-4 shrink-0 text-ink3" aria-hidden />}
    </>
  );
  const row = "flex w-full items-start gap-2 rounded-[9px] px-2.5 py-2 text-start text-[13px] text-ink no-underline";
  if (alert.href) {
    return (
      <Popover.Close asChild>
        <Link to={alert.href} className={`${row} hover:bg-sunk`}>
          {inner}
        </Link>
      </Popover.Close>
    );
  }
  if (alert.onClick) {
    return (
      <Popover.Close asChild>
        <button type="button" className={`${row} hover:bg-sunk`} onClick={alert.onClick}>
          {inner}
        </button>
      </Popover.Close>
    );
  }
  return <div className={row}>{inner}</div>;
}

function AlertsPopover({ alerts }: { alerts: HeaderAlert[] }) {
  const tone: Tone = alerts.some((a) => a.tone === "err") ? "err" : alerts.some((a) => a.tone === "warn") ? "warn" : "acc";
  const summary = alerts.map((a) => a.label).join(", ");
  return (
    <Popover.Root>
      <Popover.Trigger asChild>
        <button
          type="button"
          className={`relative grid h-[34px] w-[34px] shrink-0 place-items-center rounded-[10px] ${TONE[tone]} text-ink`}
          // the count is on the button, so it is in the name too (WCAG 2.5.3)
          aria-label={alerts.length > 1 ? `${alerts.length}: ${summary}` : summary}
          title={summary}
        >
          <span className="font-mono text-sm leading-none font-semibold" aria-hidden>
            {alerts[0]!.glyph}
          </span>
          {alerts.length > 1 && (
            <span className="absolute -end-1 -top-1 grid h-4 min-w-4 place-items-center rounded-full bg-ink px-1 text-[10px] leading-none font-bold text-panel">
              {alerts.length}
            </span>
          )}
        </button>
      </Popover.Trigger>
      <Popover.Portal>
        <Popover.Content align="end" sideOffset={8} collisionPadding={12} className="menu w-72 max-w-[calc(100vw-24px)]" aria-label={summary}>
          {alerts.map((a) => (
            <AlertRow key={a.id} alert={a} />
          ))}
        </Popover.Content>
      </Popover.Portal>
    </Popover.Root>
  );
}

export function HeaderAlerts() {
  const alerts = useHeaderAlerts();
  if (!alerts.length) return null;
  return (
    <>
      <div className="hidden shrink-0 items-center gap-2 lg:flex">
        {alerts.map((a) => (
          <AlertChip key={a.id} alert={a} />
        ))}
      </div>
      <div className="shrink-0 lg:hidden">
        <AlertsPopover alerts={alerts} />
      </div>
    </>
  );
}
