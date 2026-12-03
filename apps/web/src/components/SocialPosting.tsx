import { useEffect, useMemo, useState } from "react";
import { Trans, useLingui } from "@lingui/react/macro";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import * as Dialog from "@radix-ui/react-dialog";
import { toast } from "sonner";
import { formatDateTime, SOCIAL_PLATFORM_FACTS, SOCIAL_PRIVACY, type SocialPlatform, type SocialPrivacy } from "@reelsaw/shared";
import { useTRPC } from "../lib/trpc";
import { ConfirmDialog, Modal, Pending, Select } from "./ui";

/**
 * Social posting (docs/SOCIAL.md): Settings → Connected accounts, and a clip's "Post to social…" dialog with its
 * posts. The same services back the post_clip MCP tool and `reelsaw social`.
 */

const platformLabel = (p: SocialPlatform) => SOCIAL_PLATFORM_FACTS[p].label;

/** The ?social=connected|error&platform&message the OAuth callback comes back with: one toast, then the URL is clean. */
function useConnectReturn() {
  const { t } = useLingui();
  const qc = useQueryClient();
  const trpc = useTRPC();
  useEffect(() => {
    const q = new URLSearchParams(window.location.search);
    const result = q.get("social");
    if (!result) return;
    const message = q.get("message") ?? "";
    if (result === "connected") toast(message || t`Account connected`);
    else toast.error(message || t`The account could not be connected`);
    for (const k of ["social", "platform", "message"]) q.delete(k);
    const rest = q.toString();
    history.replaceState(null, "", `${window.location.pathname}${rest ? `?${rest}` : ""}${window.location.hash}`);
    void qc.invalidateQueries({ queryKey: trpc.social.overview.queryKey() });
  }, [qc, trpc, t]);
}

/** Settings → Connected accounts. Hidden on a server that offers no platform and has no accounts left over. */
export function SocialAccountsSection() {
  const { t } = useLingui();
  const trpc = useTRPC();
  const qc = useQueryClient();
  useConnectReturn();
  const overview = useQuery(trpc.social.overview.queryOptions());
  const [confirm, setConfirm] = useState<{ id: string; name: string } | null>(null);
  const connect = useMutation(
    trpc.social.connect.mutationOptions({
      onSuccess: (r) => {
        window.location.assign(r.url);
      },
      onError: (e) => toast.error(e.message),
    }),
  );
  const disconnect = useMutation(
    trpc.social.disconnect.mutationOptions({
      onSuccess: (r) => {
        toast(r.message);
        void qc.invalidateQueries({ queryKey: trpc.social.pathKey() });
      },
    }),
  );
  const platforms = (overview.data?.platforms ?? []).filter((p) => p.available);
  const accounts = overview.data?.accounts ?? [];
  if (!platforms.length && !accounts.length) return null;
  const confirmName = confirm?.name ?? "";

  return (
    <section id="social" className="flex scroll-mt-4 flex-col gap-3 rounded-[16px] border border-line bg-panel p-5">
      <h2 className="text-[15px] font-bold">
        <Trans>Social accounts</Trans>
      </h2>
      <p className="text-[13px] text-ink2">
        <Trans>Accounts Reelsaw can post your clips to. Post or schedule from a clip's menu, or have a project post every new clip.</Trans>
      </p>
      {accounts.length > 0 && (
        <ul className="divide-y divide-line text-[13px]">
          {accounts.map((a) => (
            <li key={a.id} className="flex min-h-[2.75rem] items-center gap-3 py-2">
              <span className="min-w-0 flex-1">
                <span className="block truncate font-semibold">
                  {a.name}
                  {a.handle && <span className="font-normal text-ink3"> @{a.handle}</span>}
                </span>
                <span className={`block truncate text-xs ${a.status === "reconnect" || !a.available ? "text-err" : "text-ink3"}`}>
                  {platformLabel(a.platform)}
                  {" · "}
                  {!a.available
                    ? t`not offered on this server any more`
                    : a.status === "reconnect"
                      ? (a.error ?? t`needs reconnecting`)
                      : (a.error ?? t`connected`)}
                </span>
              </span>
              {a.status === "reconnect" && a.available && (
                <button
                  type="button"
                  className="btn-ghost text-xs"
                  disabled={connect.isPending}
                  onClick={() => connect.mutate({ platform: a.platform, returnTo: "/settings#social" })}
                >
                  <Trans>Reconnect</Trans>
                </button>
              )}
              <button type="button" className="btn-danger w-[6.5rem] text-xs" onClick={() => setConfirm({ id: a.id, name: a.name })}>
                <Trans>Disconnect</Trans>
              </button>
            </li>
          ))}
        </ul>
      )}
      {platforms.length > 0 && (
        <div className="flex flex-wrap gap-2">
          {platforms.map((p) => (
            <button
              type="button"
              key={p.platform}
              className="btn-ghost border border-line text-xs"
              disabled={connect.isPending}
              aria-busy={connect.isPending && connect.variables?.platform === p.platform}
              onClick={() => connect.mutate({ platform: p.platform, returnTo: "/settings#social" })}
            >
              <Pending busy={connect.isPending && connect.variables?.platform === p.platform}>
                <Trans>Connect {p.label}</Trans>
              </Pending>
            </button>
          ))}
        </div>
      )}
      <ConfirmDialog
        open={!!confirm}
        onOpenChange={(o) => !o && setConfirm(null)}
        title={t`Disconnect this account?`}
        body={<Trans>Reelsaw forgets “{confirmName}” and cancels its scheduled posts. Posts already published stay on the platform.</Trans>}
        confirm={t`Disconnect`}
        danger
        onConfirm={() => (confirm ? disconnect.mutateAsync({ accountId: confirm.id }) : Promise.resolve())}
      />
    </section>
  );
}

/** "2026-12-03T14:30" for a datetime-local input, in local time. */
const localInputValue = (d: Date) => {
  const p = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}T${p(d.getHours())}:${p(d.getMinutes())}`;
};

/** Post or schedule one clip; lists the clip's posts with cancel / retry, and the project's auto-post choice. */
export function PostClipDialog({
  open,
  onOpenChange,
  clip,
  projectId,
}: {
  open: boolean;
  onOpenChange: (o: boolean) => void;
  clip: { id: string; title: string; caption: string; hashtags: string[]; done: boolean };
  projectId: string;
}) {
  const { t } = useLingui();
  const trpc = useTRPC();
  const qc = useQueryClient();
  const overview = useQuery({ ...trpc.social.overview.queryOptions(), enabled: open });
  const posts = useQuery({ ...trpc.social.clipPosts.queryOptions({ clipIds: [clip.id] }), enabled: open });
  const project = useQuery({ ...trpc.projects.get.queryOptions({ id: projectId }), enabled: open });
  const [picked, setPicked] = useState<string[]>([]);
  const [title, setTitle] = useState("");
  const [description, setDescription] = useState("");
  const [tags, setTags] = useState("");
  const [privacy, setPrivacy] = useState<SocialPrivacy>("public");
  const [later, setLater] = useState(false);
  const [at, setAt] = useState("");
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    if (!open) return;
    setTitle(clip.title);
    setDescription(clip.caption);
    setTags(clip.hashtags.join(" "));
    setError(null);
    setLater(false);
    setAt(localInputValue(new Date(Date.now() + 3_600_000)));
  }, [open, clip.title, clip.caption, clip.hashtags]);

  const accounts = (overview.data?.accounts ?? []).filter((a) => a.available && a.status === "active");
  const chosen = accounts.filter((a) => picked.includes(a.id));
  // a privacy every chosen platform has
  const privacies = useMemo(() => SOCIAL_PRIVACY.filter((p) => chosen.every((a) => SOCIAL_PLATFORM_FACTS[a.platform].privacy.includes(p))), [chosen]);
  useEffect(() => {
    if (privacies.length && !privacies.includes(privacy)) setPrivacy(privacies[0] ?? "public");
  }, [privacies, privacy]);
  const privacyLabel: Record<SocialPrivacy, string> = { public: t`Public`, unlisted: t`Unlisted`, private: t`Private` };
  const statusLabel: Record<string, string> = {
    scheduled: t`Scheduled`,
    queued: t`Queued`,
    posting: t`Posting`,
    published: t`Published`,
    failed: t`Failed`,
    cancelled: t`Cancelled`,
  };

  const refresh = () => void qc.invalidateQueries({ queryKey: trpc.social.pathKey() });
  const post = useMutation(
    trpc.social.post.mutationOptions({
      onSuccess: (r) => {
        toast(r.message);
        refresh();
        setPicked([]);
      },
      onError: (e) => setError(e.message),
    }),
  );
  const cancel = useMutation(trpc.social.cancel.mutationOptions({ onSuccess: refresh, onError: (e) => toast.error(e.message) }));
  const retry = useMutation(trpc.social.retry.mutationOptions({ onSuccess: refresh, onError: (e) => toast.error(e.message) }));
  const update = useMutation(
    trpc.projects.update.mutationOptions({
      onSuccess: () => void qc.invalidateQueries({ queryKey: trpc.projects.get.queryKey({ id: projectId }) }),
      onError: (e) => toast.error(e.message),
    }),
  );
  const auto = project.data?.settings.autoPost ?? null;
  const autoOn = !!auto?.accountIds.length;

  const submit = () => {
    setError(null);
    const when = later ? new Date(at) : null;
    if (when && !(when.getTime() > Date.now())) return setError(t`Pick a time in the future.`);
    const hashtags = tags
      .split(/[\s,]+/)
      .map((s) => s.replace(/^#/, ""))
      .filter(Boolean);
    post.mutate({
      clipId: clip.id,
      accountIds: picked,
      privacy,
      title,
      description,
      hashtags,
      ...(when ? { at: when } : {}),
    });
  };

  const list = posts.data ?? [];
  return (
    <Modal open={open} onOpenChange={onOpenChange} title={t`Post to social`} width={520}>
      <Dialog.Description className="text-[13px] text-ink2">
        <Trans>Post the rendered clip now or at a set time. Each account gets the text shortened to fit its platform.</Trans>
      </Dialog.Description>
      <div className="flex min-h-0 flex-col gap-3 overflow-y-auto">
        {overview.isSuccess && !accounts.length ? (
          <p className="text-[13px] text-ink2">
            <Trans>
              No connected accounts. Connect one in{" "}
              <a href="/settings#social" className="text-acc-text">
                Settings
              </a>
              .
            </Trans>
          </p>
        ) : (
          <fieldset className="flex flex-col gap-1.5">
            <legend className="mb-1 text-xs font-semibold text-ink2">
              <Trans>Accounts</Trans>
            </legend>
            {accounts.map((a) => (
              <label key={a.id} className="flex items-center gap-2 text-[13px]">
                <input
                  type="checkbox"
                  className="h-4 w-4 accent-[var(--acc)]"
                  checked={picked.includes(a.id)}
                  onChange={(e) => setPicked((cur) => (e.target.checked ? [...cur, a.id] : cur.filter((x) => x !== a.id)))}
                />
                <span className="min-w-0 truncate">
                  {platformLabel(a.platform)} · {a.name}
                </span>
              </label>
            ))}
          </fieldset>
        )}
        <label className="flex flex-col gap-1 text-xs font-semibold text-ink2">
          <Trans>Title</Trans>
          <input className="input" value={title} maxLength={200} onChange={(e) => setTitle(e.target.value)} />
        </label>
        <label className="flex flex-col gap-1 text-xs font-semibold text-ink2">
          <Trans>Text</Trans>
          <textarea className="input min-h-[5rem]" value={description} maxLength={5000} onChange={(e) => setDescription(e.target.value)} />
        </label>
        <label className="flex flex-col gap-1 text-xs font-semibold text-ink2">
          <Trans>Hashtags</Trans>
          <input className="input" value={tags} onChange={(e) => setTags(e.target.value)} placeholder={t`shorts podcast`} />
        </label>
        <div className="flex flex-wrap items-center gap-3">
          <Select
            ariaLabel={t`Who can see it`}
            className="w-[10rem]"
            value={privacy}
            onValueChange={(v) => setPrivacy(SOCIAL_PRIVACY.find((p) => p === v) ?? "public")}
            options={SOCIAL_PRIVACY.map((p) => ({ value: p, label: privacyLabel[p], disabled: !privacies.includes(p) }))}
          />
          <label className="flex items-center gap-2 text-[13px]">
            <input type="checkbox" className="h-4 w-4 accent-[var(--acc)]" checked={later} onChange={(e) => setLater(e.target.checked)} />
            <Trans>Schedule</Trans>
          </label>
          {later && (
            <input
              type="datetime-local"
              className="input w-[14rem]"
              value={at}
              min={localInputValue(new Date())}
              onChange={(e) => setAt(e.target.value)}
              aria-label={t`Post at`}
            />
          )}
        </div>
        {!clip.done && (
          <p className="text-xs text-ink3">
            <Trans>The clip is still rendering: posts wait for it.</Trans>
          </p>
        )}
        {error && (
          <p role="alert" className="text-sm text-err">
            {error}
          </p>
        )}
        {accounts.length > 0 && (
          <label className="flex items-start gap-2 text-[13px]">
            <input
              type="checkbox"
              className="mt-0.5 h-4 w-4 accent-[var(--acc)]"
              checked={autoOn}
              disabled={update.isPending || (!autoOn && !picked.length)}
              onChange={(e) => update.mutate({ id: projectId, settings: { autoPost: e.target.checked ? { accountIds: picked, privacy } : null } })}
            />
            <span>
              {autoOn ? (
                <Trans>New clips of this project are posted automatically ({auto?.accountIds.length ?? 0} accounts).</Trans>
              ) : (
                <Trans>Also post every new clip of this project to the ticked accounts.</Trans>
              )}
            </span>
          </label>
        )}
        {list.length > 0 && (
          <ul className="divide-y divide-line border-t border-line text-[13px]">
            {list.map((p) => {
              const when = p.publishedAt ?? p.scheduledAt ?? p.createdAt;
              return (
                <li key={p.id} className="flex min-h-[2.5rem] items-center gap-2 py-1.5">
                  <span className="min-w-0 flex-1">
                    <span className="block truncate">
                      {platformLabel(p.platform)} · {p.account}
                    </span>
                    <span className={`block truncate text-xs ${p.status === "failed" ? "text-err" : "text-ink3"}`}>
                      {statusLabel[p.status] ?? p.status} · {formatDateTime(when)}
                      {p.error ? ` · ${p.error}` : ""}
                    </span>
                  </span>
                  {p.url && (
                    <a href={p.url} target="_blank" rel="noreferrer" className="text-xs text-acc-text">
                      <Trans>Open</Trans>
                    </a>
                  )}
                  {(p.status === "scheduled" || p.status === "queued") && (
                    <button type="button" className="btn-ghost text-xs" disabled={cancel.isPending} onClick={() => cancel.mutate({ postId: p.id })}>
                      <Trans>Cancel</Trans>
                    </button>
                  )}
                  {p.status === "failed" && p.accountId && (
                    <button type="button" className="btn-ghost text-xs" disabled={retry.isPending} onClick={() => retry.mutate({ postId: p.id })}>
                      <Trans>Retry</Trans>
                    </button>
                  )}
                </li>
              );
            })}
          </ul>
        )}
      </div>
      <div className="flex shrink-0 justify-end gap-2">
        <button type="button" className="btn-ghost" onClick={() => onOpenChange(false)}>
          <Trans>Close</Trans>
        </button>
        <button type="button" className="btn-ink" disabled={!picked.length || post.isPending} aria-busy={post.isPending} onClick={submit}>
          <Pending busy={post.isPending}>{later ? t`Schedule` : t`Post`}</Pending>
        </button>
      </div>
    </Modal>
  );
}
