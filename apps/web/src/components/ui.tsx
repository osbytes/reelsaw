import { forwardRef, useEffect, useState, type ButtonHTMLAttributes, type ReactNode } from "react";
import * as Popover from "@radix-ui/react-popover";
import { Command } from "cmdk";
import { ScrollArea } from "./scroll-area";
import * as Dialog from "@radix-ui/react-dialog";
import * as RadixSelect from "@radix-ui/react-select";
import { Check, ChevronDown, ChevronUp, ChevronsUpDown, MoreHorizontal } from "lucide-react";
import type { ProjectStatus, ClipStatus } from "@reelsaw/shared";
import { t } from "@lingui/core/macro";
import { Trans } from "@lingui/react/macro";
// subscribes the component to locale changes; the core `t` reads the same i18n instance
import { useLingui as useLinguiContext } from "@lingui/react";

type Tone = "ok" | "acc" | "warn" | "err" | "idle";
const TONE_BG: Record<Tone, string> = { ok: "bg-ok-soft", acc: "bg-acc-soft", warn: "bg-warn-soft", err: "bg-err-soft", idle: "bg-sunk" };
const TONE_FG: Record<Tone, string> = { ok: "text-ok", acc: "text-acc-text", warn: "text-warn", err: "text-err", idle: "text-ink3" };

/** What a status line shows: a project or clip status, or `stopped` for a failed project a person stopped (not a failure). */
type DisplayStatus = ProjectStatus | ClipStatus | "stopped";

/** A project's display status: stopped when it is failed because someone stopped it. */
export const projectDisplayStatus = (p: { status: ProjectStatus; stopped?: boolean }): DisplayStatus => (p.stopped ? "stopped" : p.status);

/** The glyph, word (in the active locale) and tone of a status; read at render time so a locale change shows. */
const statusTable = (): Record<DisplayStatus, [glyph: string, word: string, tone: Tone]> => ({
  queued: ["◷", t`Queued`, "warn"],
  pending: ["○", t`Waiting`, "idle"],
  ingesting: ["◔", t`Preparing`, "acc"],
  transcribing: ["◔", t`Transcribing`, "acc"],
  refining: ["◔", t`Refining`, "acc"],
  analyzing: ["◔", t`Finding moments`, "acc"],
  rendering: ["◔", t`Rendering`, "acc"],
  preparing: ["…", t`Preparing`, "acc"],
  done: ["●", t`Ready`, "ok"],
  failed: ["▲", t`Failed`, "err"],
  stopped: ["■", t`Stopped`, "warn"],
});

export function statusMeta(s: DisplayStatus) {
  return statusTable()[s] ?? (["○", s, "idle"] as const);
}

/** Status indicator: a glyph and a word, never colour alone. */
export function StatusBadge({ status, label, tone }: { status: DisplayStatus; label?: string; tone?: Tone }) {
  useLinguiContext();
  const [g, w, own] = statusMeta(status);
  return (
    <span className={`chip text-ink ${TONE_BG[tone ?? own]}`}>
      <span className="font-mono">{g}</span> {label ?? w}
    </span>
  );
}

/** Inline status: glyph + word in the tone colour, no background. */
export function StatusText({ status, label, className = "" }: { status: DisplayStatus; label?: string | undefined; className?: string }) {
  useLinguiContext();
  const [g, w, tone] = statusMeta(status);
  return (
    <span className={`text-xs font-semibold whitespace-nowrap ${TONE_FG[tone]} ${className}`}>
      <span className="font-mono">{g}</span> {label ?? w}
    </span>
  );
}

export function Notice({ tone, glyph, children, className = "" }: { tone: Tone; glyph?: string; children: ReactNode; className?: string }) {
  return (
    <div className={`flex items-start gap-2.5 rounded-[12px] px-3 py-2.5 text-[13px] leading-snug text-ink ${TONE_BG[tone]} ${className}`}>
      {glyph && <span className={`font-mono font-semibold ${TONE_FG[tone]}`}>{glyph}</span>}
      <div className="min-w-0 flex-1">{children}</div>
    </div>
  );
}

export function Spinner({ className = "" }: { className?: string }) {
  return <span aria-hidden className={`inline-block h-3 w-3 animate-spin rounded-full border-2 border-line2 border-t-acc ${className}`} />;
}

/**
 * A button label that turns into a spinner while its work runs, keeping the label's width (the label goes invisible,
 * the spinner sits over it), so nothing moves. Put it inside the button and set the button's `disabled` / `aria-busy`.
 */
export function Pending({ busy, children }: { busy: boolean; children: ReactNode }) {
  return (
    <span className="relative inline-grid place-items-center">
      <span className={`col-start-1 row-start-1 inline-flex items-center gap-[inherit] ${busy ? "invisible" : ""}`}>{children}</span>
      {busy && <Spinner className="col-start-1 row-start-1" />}
    </span>
  );
}

/** Placeholder block for content that is still loading. Size it with the same classes as the real thing. */
export function Skeleton({ className = "" }: { className?: string }) {
  return <span aria-hidden className={`block animate-pulse rounded bg-sunk motion-reduce:animate-none ${className}`} />;
}

/** Wraps a skeleton region so assistive tech hears one "Loading…" instead of nothing. */
export function SkeletonRegion({ children, label, className = "" }: { children: ReactNode; label?: string; className?: string }) {
  useLinguiContext();
  return (
    <div role="status" aria-busy="true" className={className}>
      <span className="sr-only">{label ?? t`Loading…`}</span>
      {children}
    </div>
  );
}

export function ProgressBar({ value, className = "" }: { value: number; className?: string }) {
  return (
    <div className={`h-1 w-full overflow-hidden rounded-full bg-sunk ${className}`}>
      <div className="h-full rounded-full bg-acc transition-all" style={{ width: `${Math.round(Math.max(0, Math.min(1, value)) * 100)}%` }} />
    </div>
  );
}

/** Pill segmented control on a sunk track. */
export function Segmented<T extends string | number>({
  value,
  options,
  onChange,
  className = "",
  size = "md",
  ariaLabel,
  disabled,
}: {
  value: T;
  options: Array<{ value: T; label: ReactNode; title?: string }>;
  onChange: (v: T) => void;
  className?: string;
  size?: "sm" | "md";
  ariaLabel?: string;
  /** the whole control greyed out (it keeps its place, so nothing moves when it turns on) */
  disabled?: boolean | undefined;
}) {
  return (
    <div className={`seg ${disabled ? "opacity-50" : ""} ${className}`} role="radiogroup" aria-label={ariaLabel} aria-disabled={disabled || undefined}>
      {options.map((o) => (
        <button
          key={String(o.value)}
          type="button"
          role="radio"
          aria-checked={o.value === value}
          title={o.title}
          disabled={disabled}
          onClick={() => onChange(o.value)}
          className={`flex-1 rounded-[8px] font-semibold whitespace-nowrap transition disabled:cursor-not-allowed ${size === "sm" ? "px-2.5 py-1 text-xs" : "px-3 py-1.5 text-[13px]"} ${o.value === value ? "bg-panel text-ink shadow-[0_1px_2px_rgba(0,0,0,.12)]" : "text-ink2 enabled:hover:text-ink"}`}
        >
          {o.label}
        </button>
      ))}
    </div>
  );
}

export function Kbd({ children }: { children: ReactNode }) {
  return <span className="kbd">{children}</span>;
}

/** Centered confirm / info dialog in the design's style. */
export function Modal({
  open,
  onOpenChange,
  title,
  children,
  width = 420,
}: {
  open: boolean;
  onOpenChange: (o: boolean) => void;
  title: ReactNode;
  children: ReactNode;
  width?: number | undefined;
}) {
  // portaled menus (Select, Combobox) live outside this node; a click on one is not a dismiss
  const keepIfMenu = (e: { target: EventTarget | null; preventDefault: () => void }) => {
    if (e.target instanceof Element && e.target.closest(".menu")) e.preventDefault();
  };
  return (
    <Dialog.Root open={open} onOpenChange={onOpenChange}>
      <Dialog.Portal>
        <Dialog.Overlay className="fixed inset-0 z-[70] bg-black/40" />
        <Dialog.Content
          className="fixed start-1/2 top-1/2 z-[71] flex max-h-[90dvh] w-[calc(100vw-32px)] -translate-x-1/2 -translate-y-1/2 flex-col gap-3 overflow-hidden rounded-[18px] border border-line bg-panel p-5 text-ink shadow-pop outline-none"
          style={{ maxWidth: width }}
          onPointerDownOutside={keepIfMenu}
          onFocusOutside={keepIfMenu}
        >
          <Dialog.Title className="shrink-0 text-lg font-bold">{title}</Dialog.Title>
          {children}
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}

/** Cancel / confirm over a one-paragraph body; `children` go under it (e.g. a list of what still uses the item). */
/**
 * A yes/no question before an action. `onConfirm` returns the work's promise (a mutation's `mutateAsync`, not
 * `mutate`): the dialog stays open with a spinner on the button until it settles, and a failure shows here instead of
 * vanishing with the dialog (so don't also toast it). The type makes fire-and-forget impossible ("Work in flight shows",
 * docs/PRINCIPLES.md); a confirm with nothing to wait on returns `Promise.resolve()`.
 */
export function ConfirmDialog({
  open,
  onOpenChange,
  title,
  body,
  confirm,
  danger,
  onConfirm,
  children,
  width,
}: {
  open: boolean;
  onOpenChange: (o: boolean) => void;
  title: string;
  body: ReactNode;
  confirm: string;
  danger?: boolean;
  onConfirm: () => Promise<unknown>;
  children?: ReactNode;
  width?: number;
}) {
  useLinguiContext();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    if (open) setError(null);
  }, [open]);
  const run = async () => {
    setBusy(true);
    setError(null);
    try {
      await onConfirm();
      onOpenChange(false);
    } catch (e) {
      setError(e instanceof Error ? e.message : t`Something went wrong`);
    } finally {
      setBusy(false);
    }
  };
  return (
    <Modal open={open} onOpenChange={(o) => !busy && onOpenChange(o)} title={title} width={width}>
      <Dialog.Description asChild>
        <p className="text-sm leading-relaxed text-ink2">{body}</p>
      </Dialog.Description>
      {children}
      {error && (
        <p role="alert" className="text-sm text-err">
          {error}
        </p>
      )}
      <div className="mt-1 flex justify-end gap-2">
        <button className="btn-ghost" disabled={busy} onClick={() => onOpenChange(false)}>
          <Trans>Cancel</Trans>
        </button>
        <button className={danger ? "btn-danger-solid" : "btn-ink"} disabled={busy} aria-busy={busy} onClick={() => void run()}>
          <Pending busy={busy}>{confirm}</Pending>
        </button>
      </div>
    </Modal>
  );
}

/** Radix Select never accepts "" as an item value, so "no choice" travels as this. */
const NONE = "__none__";

export type SelectOption = { value: string; label: ReactNode; hint?: string | undefined; disabled?: boolean };

/**
 * The one dropdown for choosing a value (never a native `<select>`). The trigger matches `.input`
 * (md) or a compact button (sm); give it a width via `className` so a longer label never shifts layout.
 * An option with value "" is allowed (it means "unset").
 */
export function Select({
  value,
  onValueChange,
  options,
  placeholder,
  size = "md",
  className = "",
  ariaLabel,
  onClick,
  disabled,
}: {
  value: string;
  onValueChange: (v: string) => void;
  options: SelectOption[];
  placeholder?: string;
  size?: "sm" | "md" | undefined;
  className?: string | undefined;
  ariaLabel: string;
  onClick?: (e: React.MouseEvent) => void;
  disabled?: boolean;
}) {
  const cls = size === "sm" ? "rounded-[8px] px-2 py-1 text-xs" : "rounded-[10px] px-3 py-2 text-sm";
  return (
    // z-[80]: a Select inside Modal (overlay z-70) must paint above it. Combobox uses the same z-index.
    // Width/placement live on a wrapper: the trigger is `w-full`, and a later `w-*` in className
    // does not reliably override that, so a flex sibling (Failed work filters) would get crushed.
    <RadixSelect.Root disabled={disabled} value={value === "" ? NONE : value} onValueChange={(v) => onValueChange(v === NONE ? "" : v)}>
      <div className={className || "w-full"}>
        <RadixSelect.Trigger
          aria-label={ariaLabel}
          onClick={onClick}
          className={`flex h-full w-full items-center justify-between gap-2 border border-line bg-panel text-start text-ink outline-none transition focus:border-acc data-[placeholder]:text-ink3 data-[state=open]:border-acc disabled:cursor-not-allowed disabled:opacity-50 ${cls}`}
        >
          <span className="min-w-0 truncate">
            <RadixSelect.Value placeholder={placeholder} />
          </span>
          <RadixSelect.Icon asChild>
            <ChevronDown className="h-4 w-4 shrink-0 text-ink3" />
          </RadixSelect.Icon>
        </RadixSelect.Trigger>
      </div>
      <RadixSelect.Portal>
        <RadixSelect.Content
          position="popper"
          sideOffset={6}
          collisionPadding={12}
          className="menu pointer-events-auto z-[80] max-h-[min(20rem,var(--radix-select-content-available-height))] w-[max(var(--radix-select-trigger-width),12rem)] overflow-hidden p-0"
        >
          <RadixSelect.ScrollUpButton className="flex h-6 items-center justify-center text-ink3">
            <ChevronUp className="h-4 w-4" />
          </RadixSelect.ScrollUpButton>
          <RadixSelect.Viewport className="p-1.5">
            {options.map((o) => (
              <RadixSelect.Item
                key={o.value || NONE}
                value={o.value === "" ? NONE : o.value}
                disabled={o.disabled}
                className="menu-item pe-8 data-[state=checked]:font-semibold relative"
              >
                <RadixSelect.ItemText>{o.label}</RadixSelect.ItemText>
                {o.hint && <span className="menu-hint">{o.hint}</span>}
                <RadixSelect.ItemIndicator className="absolute end-2.5 inline-flex">
                  <Check className="h-4 w-4" />
                </RadixSelect.ItemIndicator>
              </RadixSelect.Item>
            ))}
          </RadixSelect.Viewport>
          <RadixSelect.ScrollDownButton className="flex h-6 items-center justify-center text-ink3">
            <ChevronDown className="h-4 w-4" />
          </RadixSelect.ScrollDownButton>
        </RadixSelect.Content>
      </RadixSelect.Portal>
    </RadixSelect.Root>
  );
}

/** `keywords`: other words the filter matches (another name, a code), not shown. */
export type ComboboxOption = { value: string; label: string; hint?: string; keywords?: string[] };

/**
 * The one single-choice picker with typeahead, for plain lists that are too long for a `Select`
 * (Radix Popover + cmdk). Same trigger as `Select`; give it a width via `className`. Rich rows
 * (thumbnails, badges) are a purpose-built picker such as BumperCombobox.
 */
export function Combobox({
  value,
  onValueChange,
  options,
  placeholder: placeholderProp,
  emptyText: emptyTextProp,
  className = "",
  ariaLabel,
  size = "md",
}: {
  value: string;
  onValueChange: (v: string) => void;
  options: ComboboxOption[];
  placeholder?: string;
  emptyText?: string;
  className?: string;
  ariaLabel: string;
  size?: "sm" | "md";
}) {
  useLinguiContext();
  const placeholder = placeholderProp ?? t`Choose…`;
  const emptyText = emptyTextProp ?? t`No matches`;
  const [open, setOpen] = useState(false);
  const cls = size === "sm" ? "rounded-[8px] px-2 py-1 text-xs" : "rounded-[10px] px-3 py-2 text-sm";
  const current = options.find((o) => o.value === value);
  return (
    <Popover.Root open={open} onOpenChange={setOpen}>
      <Popover.Trigger asChild>
        <button
          type="button"
          role="combobox"
          aria-expanded={open}
          aria-label={ariaLabel}
          className={`flex w-full items-center justify-between gap-2 border border-line bg-panel text-start text-ink outline-none transition focus:border-acc data-[state=open]:border-acc disabled:cursor-not-allowed disabled:opacity-50 ${cls} ${className}`}
        >
          <span className={`min-w-0 truncate ${current ? "" : "text-ink3"}`}>{current?.label ?? placeholder}</span>
          <ChevronsUpDown className="h-4 w-4 shrink-0 text-ink3" />
        </button>
      </Popover.Trigger>
      <Popover.Portal>
        <Popover.Content
          align="start"
          sideOffset={6}
          collisionPadding={12}
          className="menu pointer-events-auto z-[80] w-[max(var(--radix-popover-trigger-width),12rem)] overflow-hidden p-0"
        >
          <Command loop>
            <Command.Input
              placeholder={t`Type to filter…`}
              className="w-full border-b border-line bg-transparent px-3 py-2.5 text-sm outline-none placeholder:text-ink3"
            />
            <ScrollArea className="max-h-[min(260px,calc(var(--radix-popover-content-available-height)-60px))]">
              <Command.List className="p-1.5">
                <Command.Empty className="px-3 py-6 text-center text-sm text-ink3">{emptyText}</Command.Empty>
                {options.map((o) => (
                  <Command.Item
                    key={o.value}
                    value={`${o.label} ${o.value}`}
                    {...(o.keywords ? { keywords: o.keywords } : {})}
                    onSelect={() => {
                      onValueChange(o.value);
                      setOpen(false);
                    }}
                    className="menu-item relative pe-8 data-[selected=true]:bg-sunk"
                  >
                    <span className={o.value === value ? "font-semibold" : ""}>{o.label}</span>
                    {o.hint && <span className="menu-hint">{o.hint}</span>}
                    {o.value === value && <Check className="absolute end-2.5 h-4 w-4" />}
                  </Command.Item>
                ))}
              </Command.List>
            </ScrollArea>
          </Command>
        </Popover.Content>
      </Popover.Portal>
    </Popover.Root>
  );
}

/** The ⋯ button that opens a row's or page's action menu (use as `DropdownMenu.Trigger asChild`). `sm` is the height of a `btn-ghost text-xs` row button (2rem), `md` of a header button (2.25rem); square. */
export const MoreButton = forwardRef<
  HTMLButtonElement,
  Omit<ButtonHTMLAttributes<HTMLButtonElement>, "aria-label"> & { "aria-label": string; size?: "sm" | "md" }
>(function MoreButton({ className = "", size = "sm", ...props }, ref) {
  useLinguiContext();
  return (
    <button
      ref={ref}
      type="button"
      title={t`More actions`}
      {...props}
      className={`btn-ghost shrink-0 px-0 ${size === "sm" ? "h-8 w-8" : "h-9 w-9"} ${className}`}
    >
      <MoreHorizontal className="h-4 w-4" />
    </button>
  );
});
