import { useState } from "react";
import { useMutation } from "@tanstack/react-query";
import * as DropdownMenu from "@radix-ui/react-dropdown-menu";
import { CheckSquare, ExternalLink, Link2, MoreHorizontal, Play, Square, Trash2 } from "lucide-react";
import { Trans, useLingui } from "@lingui/react/macro";
import { useTRPC } from "../lib/trpc";
import { pendingToast } from "../lib/pendingToast";
import { useDeletedToast } from "../lib/deletedToast";
import { useRestoreWindow } from "../lib/retention";
import { useCopyShareLink } from "./ShareLinks";
import { ForgetDecisionsOption } from "./ForgetDecisionsOption";
import { ConfirmDialog } from "./ui";

const ACTIVE = new Set(["queued", "ingesting", "transcribing", "refining", "analyzing", "rendering"]);

/**
 * A project card's ⋯ menu, over the thumbnail's top corner: shown on hover like the card's checkbox (always on touch,
 * and while open). Stop / Resume / Delete are the same service calls as the project page's header and `retry_project`.
 */
export function ProjectCardMenu({
  project: p,
  selected,
  onToggleSelect,
  onChanged,
}: {
  project: { id: string; title: string; status: string; clipsDone: number };
  selected: boolean;
  onToggleSelect: () => void;
  onChanged: () => void;
}) {
  const { t } = useLingui();
  const trpc = useTRPC();
  const stop = useMutation(trpc.projects.stop.mutationOptions());
  const retry = useMutation(trpc.projects.retry.mutationOptions());
  const del = useMutation(trpc.projects.delete.mutationOptions());
  const copyShareLink = useCopyShareLink();
  const notifyDeleted = useDeletedToast();
  const [open, setOpen] = useState(false);
  const [askDelete, setAskDelete] = useState(false);
  const [forget, setForget] = useState(false);
  const keepWindow = useRestoreWindow("project", askDelete);
  const active = ACTIVE.has(p.status);

  return (
    <>
      <DropdownMenu.Root open={open} onOpenChange={setOpen}>
        <DropdownMenu.Trigger asChild>
          <button
            type="button"
            aria-label={t`Actions for ${p.title}`}
            title={t`More actions`}
            className={`absolute end-2.5 top-2.5 z-20 grid h-7 w-7 place-items-center rounded-[8px] bg-black/45 text-white backdrop-blur-sm hover:bg-black/70 focus-visible:opacity-100 group-hover:opacity-100 pointer-coarse:opacity-100 ${open ? "opacity-100" : "opacity-0"}`}
          >
            <MoreHorizontal className="h-4 w-4" />
          </button>
        </DropdownMenu.Trigger>
        <DropdownMenu.Portal>
          <DropdownMenu.Content side="bottom" align="end" sideOffset={6} className="menu w-[240px]">
            {active && (
              <DropdownMenu.Item
                className="menu-item"
                disabled={stop.isPending}
                title={t`Stop processing, then change settings and resume or re-run`}
                onSelect={() => void pendingToast(t`Stopping…`, stop.mutateAsync({ id: p.id }), (r) => (onChanged(), r.message), t`Couldn’t stop`)}
              >
                <Square className="h-4 w-4" /> <Trans>Stop processing</Trans>
              </DropdownMenu.Item>
            )}
            {p.status === "failed" && (
              <DropdownMenu.Item
                className="menu-item"
                disabled={retry.isPending}
                title={t`From the last stage that didn’t finish`}
                onSelect={() => void pendingToast(t`Resuming…`, retry.mutateAsync({ id: p.id }), () => (onChanged(), t`Pipeline resumed`), t`Couldn’t restart`)}
              >
                <Play className="h-4 w-4" /> <Trans>Resume</Trans>
              </DropdownMenu.Item>
            )}
            <DropdownMenu.Item className="menu-item" onSelect={() => window.open(`/p/${p.id}`, "_blank", "noopener")}>
              <ExternalLink className="h-4 w-4" /> <Trans>Open in new tab</Trans>
            </DropdownMenu.Item>
            <DropdownMenu.Item
              className="menu-item"
              disabled={!p.clipsDone}
              title={p.clipsDone ? t`A link anyone can download the zip from, without signing in` : t`No clip is rendered yet`}
              onSelect={() => copyShareLink({ kind: "export", projectId: p.id }, t`the zip of every rendered clip`)}
            >
              <Link2 className="h-4 w-4" /> <Trans>Copy link to zip</Trans>
            </DropdownMenu.Item>
            <DropdownMenu.Item className="menu-item" onSelect={onToggleSelect}>
              <CheckSquare className="h-4 w-4" /> {selected ? <Trans>Deselect</Trans> : <Trans>Select</Trans>}
            </DropdownMenu.Item>
            <DropdownMenu.Separator className="mx-1.5 my-1 h-px bg-line" />
            {/* after the menu closes, so the dialog takes focus from the trigger, not the closing menu */}
            <DropdownMenu.Item className="menu-item-danger" onSelect={() => window.setTimeout(() => setAskDelete(true), 0)}>
              <Trash2 className="h-4 w-4" /> <Trans>Delete project…</Trans>
            </DropdownMenu.Item>
          </DropdownMenu.Content>
        </DropdownMenu.Portal>
      </DropdownMenu.Root>
      <ConfirmDialog
        open={askDelete}
        onOpenChange={(o) => {
          if (!o) setAskDelete(false);
          setForget(false);
        }}
        title={t`Delete this project?`}
        body={(() => {
          const hint = keepWindow.hint();
          return t`The project, its transcript and every clip are hidden. Work in progress stops. ${hint} Storage still counts until you delete it forever.`;
        })()}
        confirm={t`Delete project`}
        danger
        onConfirm={() =>
          del.mutateAsync({ id: p.id, forgetDecisions: forget }).then((r) => {
            onChanged();
            notifyDeleted({ items: [{ kind: "project", id: p.id, title: p.title }], restorable: r.restorable, storedBytes: r.storedBytes });
          })
        }
      >
        <ForgetDecisionsOption checked={forget} onChange={setForget} later />
      </ConfirmDialog>
    </>
  );
}
