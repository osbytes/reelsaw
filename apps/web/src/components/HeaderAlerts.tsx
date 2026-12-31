/**
 * Status chips for the top bar and the editor header (jobs paused, a stale bundle).
 * Desktop shows each chip with its full label. At 390 px they would overflow or collapse to a
 * glyph (hover-only, against PRINCIPLES.md): one alert keeps a short word; two or more fold
 * into a "N alerts" chip that opens a menu of the full items.
 */
import { Link } from "react-router";
import { useQuery } from "@tanstack/react-query";
import { useTRPC } from "../lib/trpc";
import * as DropdownMenu from "@radix-ui/react-dropdown-menu";
import { Plural, useLingui } from "@lingui/react/macro";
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
  /** Compact label for a 390 px bar (always visible; never tooltip-only). */
  short: string;
  /** Full label for sm+ chips and the overflow menu. */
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
      short: t`Models`,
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
      short: dirty ? t`Save first` : t`Refresh`,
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
      short: t`Paused`,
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
      short: t`Models`,
      label: others > 0 ? `${label} ${plural(others, { one: "(+# more)", other: "(+# more)" })}` : label,
      detail: t`A model in use is being retired by its provider. Open Settings → System → Models to switch.`,
      tone: urgent(lifecycle.worst) ? "err" : "warn",
      href: "/settings/system#models",
    });
  }
  return alerts;
}

/** The name is the visible text (WCAG 2.5.3); `title` adds what it means, as the description. */
function AlertChip({ alert, compact }: { alert: HeaderAlert; compact?: boolean }) {
  const className = `chip min-w-0 shrink-0 ${TONE[alert.tone]} text-ink no-underline`;
  const inner = (
    <>
      <span className="relative -top-px font-mono leading-none" aria-hidden>
        {alert.glyph}
      </span>
      {compact ? alert.short : alert.label}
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

function AlertsMenu({ alerts }: { alerts: HeaderAlert[] }) {
  const tone: Tone = alerts.some((a) => a.tone === "err") ? "err" : alerts.some((a) => a.tone === "warn") ? "warn" : "acc";
  return (
    <DropdownMenu.Root>
      <DropdownMenu.Trigger asChild>
        <button type="button" className={`chip min-w-0 shrink-0 ${TONE[tone]} text-ink`} title={alerts.map((a) => a.detail).join(". ")}>
          <span className="relative -top-px font-mono leading-none" aria-hidden>
            {alerts[0]!.glyph}
          </span>
          <Plural value={alerts.length} one="# alert" other="# alerts" />
        </button>
      </DropdownMenu.Trigger>
      <DropdownMenu.Portal>
        <DropdownMenu.Content align="end" sideOffset={8} className="menu">
          {alerts.map((a) =>
            a.href ? (
              <DropdownMenu.Item key={a.id} className="menu-item" asChild>
                <Link to={a.href}>
                  <span className="font-mono" aria-hidden>
                    {a.glyph}
                  </span>
                  {a.label}
                </Link>
              </DropdownMenu.Item>
            ) : (
              <DropdownMenu.Item key={a.id} className="menu-item" onSelect={a.onClick}>
                <span className="font-mono" aria-hidden>
                  {a.glyph}
                </span>
                {a.label}
              </DropdownMenu.Item>
            ),
          )}
        </DropdownMenu.Content>
      </DropdownMenu.Portal>
    </DropdownMenu.Root>
  );
}

/** `fullFrom`: the width where chips get their full labels; a bar with many buttons (the clip editor's) waits for `lg`. */
export function HeaderAlerts({ fullFrom = "sm" }: { fullFrom?: "sm" | "lg" }) {
  const alerts = useHeaderAlerts();
  if (!alerts.length) return null;
  return (
    <>
      <div className={`hidden shrink-0 items-center gap-2 ${fullFrom === "lg" ? "lg:flex" : "sm:flex"}`}>
        {alerts.map((a) => (
          <AlertChip key={a.id} alert={a} />
        ))}
      </div>
      <div className={`shrink-0 ${fullFrom === "lg" ? "lg:hidden" : "sm:hidden"}`}>
        {alerts.length === 1 ? <AlertChip alert={alerts[0]!} compact /> : <AlertsMenu alerts={alerts} />}
      </div>
    </>
  );
}
