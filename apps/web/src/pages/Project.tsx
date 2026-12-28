import { useEffect, useMemo, useRef, useState } from "react";
import { SourceQualityOffer } from "../components/SourceQualityOffer";
import { RetentionNote } from "../components/RetentionNote";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link, useNavigate, useParams } from "react-router";
import { Check, ChevronDown, ChevronRight, Link2, PanelRightClose, PanelRightOpen, X } from "lucide-react";
import * as DropdownMenu from "@radix-ui/react-dropdown-menu";
import * as Dialog from "@radix-ui/react-dialog";
import * as Popover from "@radix-ui/react-popover";
import { useTRPC } from "../lib/trpc";
import { pendingToast } from "../lib/pendingToast";
import { toast } from "sonner";
import { msg, plural, select, t } from "@lingui/core/macro";
import type { MessageDescriptor } from "@lingui/core";
import { Trans, useLingui } from "@lingui/react/macro";
import { useProjectEvents } from "../lib/projectEvents";
import { LiveStatusPill } from "../components/LiveStatusPill";
import { describeEvent, groupByRun, reasonLabel, type Tone } from "../lib/activity";
import { summarizeError } from "../lib/errors";
import { writeHash, readHash, linkWith, fmtSec, useHashParams } from "../lib/hash";
import { ProjectPageSkeleton } from "../components/PageSkeletons";
import { ConfirmDialog, MoreButton, Pending, ProgressBar, Skeleton, SkeletonRegion } from "../components/ui";
import { ForgetDecisionsOption } from "../components/ForgetDecisionsOption";
import { NotFound } from "../components/NotFound";
import { ScrollArea } from "../components/scroll-area";
import { ShortcutSheet } from "../components/ShortcutSheet";
import { useShortcut, useShortcuts, useSheetKey } from "../lib/shortcuts";
import { ClipCard, type ClipView } from "../components/ClipCard";
import { UpgradeNotice } from "../components/UpgradeNotice";
import { ProjectRanges, RangeHeading, showsRanges } from "../components/ProjectRanges";
import { ProjectBumpersModal } from "../components/BumperField";
import { ProjectTemplateModal } from "../components/TemplatePicker";
import { TranscriptFileModal } from "../components/TranscriptFileModal";
import { BatchBar } from "../components/BatchBar";
import { useCopyShareLink } from "../components/ShareLinks";
import { TranscriptPanel } from "../components/TranscriptPanel";
import { usePlayback } from "../lib/playback";
import { openReport } from "../lib/report";
import { useMe } from "../lib/account";
import { stageTimes, useNow } from "../lib/timing";
import {
  DELETED_PATH,
  formatDay,
  formatLocale,
  formatNumber,
  formatTime,
  masksSourceText,
  NEW_PROJECT_PATH,
  newProjectPath,
  newUploadPath,
  type ProjectEvent,
} from "@reelsaw/shared";
import { useDeletedToast } from "../lib/deletedToast";
import { retentionApplies, useRestoreWindow } from "../lib/retention";
import { describeStageDetail, type StageDetail } from "../lib/stage-detail";
import { pageTitle, useDocumentTitle } from "../lib/title";

const STAGE_LABEL: Record<string, MessageDescriptor> = {
  ingest: msg`Preparing source`,
  transcribe: msg`Transcribe`,
  refine: msg`Refine`,
  analyze: msg`Find moments`,
  render: msg`Render`,
};
/** A project status as a word, for sentences ("The project is rendering right now"). */
const statusWord = (status: string) =>
  select(status, {
    queued: "queued",
    ingesting: "preparing the source",
    transcribing: "transcribing",
    refining: "refining",
    analyzing: "finding moments",
    rendering: "rendering",
    done: "done",
    failed: "failed",
    other: status,
  });
/** A time of day in the active locale: "3:04 PM". */
const timeOfDay = (d: string | number | Date) => new Date(d).toLocaleTimeString(formatLocale(), { hour: "numeric", minute: "2-digit" });
/** How far a live status has got. On failure, prefer `p.stage` via STAGE_REACHED so we don't treat every failure as "past transcription". */
const STAGE_INDEX: Record<string, number> = { queued: -1, ingesting: 0, transcribing: 1, refining: 2, analyzing: 3, rendering: 4, done: 5, failed: 99 };
const STAGE_REACHED: Record<string, number> = { ingest: 0, transcribe: 1, refine: 2, analyze: 3, render: 4 };
const ACTIVE = new Set(["queued", "ingesting", "transcribing", "refining", "analyzing", "rendering"]);
const TONE_GLYPH: Record<Tone, string> = { ok: "●", run: "◔", warn: "◷", err: "▲" };
const TONE_FG: Record<Tone, string> = { ok: "text-ok", run: "text-acc-text", warn: "text-warn", err: "text-err" };

const LOG_CAP = 2000;
const capLog = (l: ProjectEvent[]) => (l.length > LOG_CAP ? l.slice(l.length - LOG_CAP) : l);
/** Adds events to an id-ordered log without duplicates; sorts once, and only when the new ones do not simply append. */
function mergeEvents(log: ProjectEvent[], add: ProjectEvent[]): ProjectEvent[] {
  const lastOld = log.at(-1)?.id ?? -Infinity;
  let have: Set<number> | undefined;
  const fresh = add.filter((e) => e.id > lastOld || !(have ??= new Set(log.map((x) => x.id))).has(e.id));
  if (!fresh.length) return log;
  const out = [...log, ...fresh];
  const ordered = fresh.every((e, i) => e.id > (i ? fresh[i - 1]!.id : lastOld));
  return ordered ? out : out.sort((a, b) => a.id - b.id);
}

function useWidth() {
  const [w, setW] = useState(window.innerWidth);
  useEffect(() => {
    const on = () => setW(window.innerWidth);
    window.addEventListener("resize", on);
    return () => window.removeEventListener("resize", on);
  }, []);
  return w;
}

/** A click that starts a mutation and isn't awaited by anything: a refusal (quota, already running, 5xx) becomes a toast, not a silent unhandled rejection. */
const orToast = (p: Promise<unknown>, what: string) =>
  p.catch((e: unknown) => {
    const reason = e instanceof Error ? e.message : t`something went wrong`;
    toast.error(t`${what}: ${reason}`);
  });

export function ProjectPage() {
  const { t, i18n } = useLingui();
  const { id = "" } = useParams();
  const trpc = useTRPC();
  const qc = useQueryClient();
  const nav = useNavigate();
  const me = useMe();
  const isAdmin = me.data?.role === "admin";
  const q = useQuery(trpc.projects.get.queryOptions({ id }));
  useDocumentTitle(pageTitle(q.data?.title));
  // the words, segments and flags are megabytes on a long source: their own query, refreshed only by transcript changes
  const tq = useQuery(trpc.transcripts.get.queryOptions({ projectId: id }));
  const transcript = tq.data ?? null;
  const retry = useMutation(trpc.projects.retry.mutationOptions());
  const stop = useMutation(trpc.projects.stop.mutationOptions());
  const keepProject = useMutation(trpc.projects.update.mutationOptions());
  const rerun = useMutation(trpc.projects.rerun.mutationOptions());
  const reanalyze = useMutation(trpc.projects.reanalyze.mutationOptions());
  const refine = useMutation(trpc.projects.refine.mutationOptions());
  const del = useMutation(trpc.projects.delete.mutationOptions());
  const notifyDeleted = useDeletedToast();
  const rerender = useMutation(trpc.clips.rerender.mutationOptions());
  const rerenderMany = useMutation(trpc.clips.rerenderMany.mutationOptions());
  const copyShareLink = useCopyShareLink();
  const revokeLinks = useMutation(
    trpc.mediaLinks.revoke.mutationOptions({
      onSuccess: (r) => {
        toast(r.message);
        void qc.invalidateQueries({ queryKey: trpc.mediaLinks.list.pathKey() });
      },
      onError: (e) => toast.error(e.message),
    }),
  );
  const setSourceText = useMutation(trpc.projects.setSourceText.mutationOptions());

  const [log, setLog] = useState<ProjectEvent[]>([]);
  // clips whose render went back to the queue for capacity (hosted plans) and has not started since
  const capacityClips = useMemo(() => {
    const waiting = new Set<string>();
    for (const e of log) {
      const id = (e.payload as { clipId?: unknown }).clipId;
      if (typeof id !== "string") continue;
      if (e.type === "clip.capacity_wait") waiting.add(id);
      else if (e.type === "clip.rendering" || e.type === "clip.done" || e.type === "clip.failed") waiting.delete(id);
    }
    return waiting;
  }, [log]);
  const [progress, setProgress] = useState<{ stage: string; value: number; message?: string | undefined; detail?: StageDetail | undefined } | null>(null);
  const [clipProgress, setClipProgress] = useState<Record<string, number>>({});
  const [activeClip, setActiveClip] = useState<string | null>(null);
  const [srcTime, setSrcTime] = useState(0);
  const [confirm, setConfirm] = useState<null | "repick" | "refine" | "rerun" | "delete" | "revokeLinks">(null);
  const [forgetDecisions, setForgetDecisions] = useState(false);
  const keepWindow = useRestoreWindow("project", confirm === "delete");
  const [actOpen, setActOpen] = useState(false);
  const [bumpersOpen, setBumpersOpen] = useState(false);
  const [templateOpen, setTemplateOpen] = useState(false);
  const [filesOpen, setFilesOpen] = useState(false);
  const [drawer, setDrawer] = useState(true);
  const [preview, setPreview] = useState<ClipView | null>(null);
  const [stallDismissed, setStallDismissed] = useState<number | null>(null);
  const width = useWidth();
  const compact = width < 900;
  const [mtab, setMtab] = useState<"transcript" | "clips" | "activity">("transcript");
  // phones: the failed / stopped notice has its own place under the tabs when it was there before what is on screen (the
  // page opened on it, or a tab was picked since); one that arrives later is laid over, so nothing being read moves
  const [noticeInFlow, setNoticeInFlow] = useState<boolean | null>(null);
  const sourceRef = useRef<HTMLVideoElement>(null);
  const previewRef = useRef<HTMLVideoElement>(null);
  // one owner for what's audible: Space, the Play button and the transcript's play-in-context share it
  const playback = usePlayback(sourceRef);
  const playing = playback.playing;

  const invalidate = () => qc.invalidateQueries({ queryKey: trpc.projects.get.queryKey({ id }) });

  // The stream replays the newest events, then says how many there are (`events.replayed`); older ones load on request.
  const [replayed, setReplayed] = useState(false);
  const [total, setTotal] = useState(0);
  const [hasOlder, setHasOlder] = useState(false);
  const [loadingOlder, setLoadingOlder] = useState(false);
  const { status: stream } = useProjectEvents(id, {
    list: true,
    onEvent: (evt) => {
      setLog((l) => capLog(mergeEvents(l, [evt])));
      setTotal((n) => n + 1);
    },
    onProgress: (evt) => {
      const p = evt.payload as { stage: string; progress: number; message?: string; detail?: StageDetail; clipId?: string };
      setProgress({ stage: p.stage, value: p.progress, message: p.message, detail: p.detail });
      if (p.clipId) setClipProgress((c) => ({ ...c, [p.clipId!]: p.progress }));
    },
    onReplayed: (events, m, reconnect) => {
      setReplayed(true);
      setTotal(m.total);
      if (reconnect && m.hasMore) {
        // the replay is only the newest events, so some between the drop and now are missing: start the log over
        // from what the replay carries, offer the rest as "Load older" and re-read the project
        setLog(capLog(mergeEvents([], events)));
        setHasOlder(true);
        void invalidate();
        return;
      }
      setLog((l) => capLog(mergeEvents(l, events)));
      if (!reconnect) setHasOlder(m.hasMore);
    },
  });
  // the in-memory log is capped (newest kept); the rest stays reachable through "Load older"
  useEffect(() => {
    if (log.length >= LOG_CAP) setHasOlder(true);
  }, [log.length]);
  async function loadOlder() {
    const oldest = log[0]?.id;
    if (!oldest) return;
    setLoadingOlder(true);
    try {
      const page = await qc.fetchQuery({ ...trpc.projects.eventsPage.queryOptions({ id, before: oldest, limit: 200 }), staleTime: 0 });
      setLog((l) => {
        const have = new Set(l.map((e) => e.id));
        return [...page.events.filter((e) => !have.has(e.id)), ...l];
      });
      setHasOlder(page.hasMore);
    } catch (err) {
      const reason = (err as Error).message.slice(0, 100);
      toast.error(t`Couldn’t load older activity: ${reason}`);
    } finally {
      setLoadingOlder(false);
    }
  }

  useEffect(() => {
    setLog([]);
    setReplayed(false);
    setTotal(0);
    setHasOlder(false);
    setProgress(null);
    setClipProgress({});
    setActiveClip(null);
  }, [id]);

  const p = q.data;
  const stageIdx = p ? (p.status === "failed" && p.stage ? (STAGE_REACHED[p.stage] ?? -1) : (STAGE_INDEX[p.status] ?? -1)) : -1;
  const active = !!p && ACTIVE.has(p.status);
  const sortedClips = useMemo(() => (p?.clips ?? []).slice().sort((a, b) => a.index - b.index), [p]);
  // clips under the range they came from, in source order, when the project chose ranges; the rest after them
  const clipGroups = useMemo(() => {
    const chosen = (p?.ranges ?? []).filter((r) => r.origin !== "whole").sort((a, b) => a.startSec - b.startSec);
    if (!chosen.length) return [{ range: null, index: 0, clips: sortedClips }];
    const ids = new Set(chosen.map((r) => r.id));
    const groups = chosen.map((range, i) => ({ range, index: (range.number ?? i + 1) - 1, clips: sortedClips.filter((c) => c.rangeId === range.id) }));
    const rest = sortedClips.filter((c) => !c.rangeId || !ids.has(c.rangeId));
    // a range picked with nothing in it keeps its heading, so it does not look like it was never clipped
    return [...groups.filter((g) => g.clips.length || g.range.picked), ...(rest.length ? [{ range: null, index: 0, clips: rest }] : [])];
  }, [p, sortedClips]);
  // #range=<id> opens the page at that range's clips
  const rangeHash = typeof window !== "undefined" ? /^#range=([\w-]+)$/.exec(window.location.hash)?.[1] : undefined;
  useEffect(() => {
    if (rangeHash && clipGroups.some((g) => g.range?.id === rangeHash)) document.getElementById(`range-${rangeHash}`)?.scrollIntoView({ block: "start" });
  }, [rangeHash, clipGroups]);
  const capacityWaiting = sortedClips.filter((c) => capacityClips.has(c.id) && c.status !== "done" && c.status !== "failed").length;
  // clips the owner deleted (or a re-pick replaced) and can still restore
  const deletedCount = p?.replacedClips?.length ?? 0;
  const readyCount = sortedClips.filter((c) => c.status === "done").length;
  const failedClips = sortedClips.filter((c) => c.status === "failed");
  const failedCount = failedClips.length;

  // wall clock per stage from the events, and what this instance expects from its past projects
  const times = useMemo(() => stageTimes(log), [log]);
  const estimates = p?.estimates ?? null;
  const expectedFor = (stage: string) => estimates?.find((e) => e.stage === stage) ?? null;
  const now = useNow(active);
  // the log grouped by run (newest first); each finished event carries its own duration from the server
  const runGroups = useMemo(
    () => groupByRun(log, (e) => describeEvent(e, { expectedSec: (stage) => expectedFor(stage)?.expectedSec ?? null, admin: isAdmin }), hasOlder),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [log, estimates, hasOlder, isAdmin],
  );
  const activity = useMemo(() => runGroups.flatMap((g) => g.entries), [runGroups]);
  // the latest run is open, older ones collapsed; a click or #run=<seq> overrides
  const [openRuns, setOpenRuns] = useState<Record<number, boolean>>({});
  // the running stage: elapsed so far and what to expect, for the header and the waiting panel
  const eta = (() => {
    if (!p || !active || !p.stage) return null;
    const t = times[p.stage];
    const est = expectedFor(p.stage);
    if (!t && !est) return null;
    const elapsedSec = t ? Math.max(0, (now - t.startedAt) / 1000) : null;
    return { stage: p.stage, elapsedSec, expectedSec: est?.expectedSec ?? null, source: est?.source ?? null, samples: est?.samples ?? 0 };
  })();
  const stalled = useMemo(() => {
    const last = [...log].reverse().find((e) => e.type !== "stage.progress");
    return active && last?.type === "job.stalled" && last.id !== stallDismissed ? last : null;
  }, [log, active, stallDismissed]);

  function seekSource(t: number, clipId?: string) {
    const v = sourceRef.current;
    if (clipId) setActiveClip(clipId);
    if (!v) return;
    playback.stopLoop(); // seeking elsewhere ends play-in-context
    v.currentTime = t;
    v.play().catch(() => {});
  }
  const togglePlay = playback.toggle;

  // ----- deep links: #clip=<id> opens the preview, #card=<id> highlights a card, #t=<sec> seeks the source -----
  const hash = useHashParams();
  const hashClip = hash.get("clip");
  const hashCard = hash.get("card");
  const hashT = hash.get("t");
  const hashRun = Number(hash.get("run")) || null;
  useEffect(() => {
    if (!hashRun) return;
    setOpenRuns((o) => ({ ...o, [hashRun]: true }));
    setActOpen(true);
  }, [hashRun]);
  const clipsLoaded = !!q.data;
  // multi-select for bulk actions; kept in the hash (#sel=id1,id2) so it survives reloads and can be shared
  const [sel, setSel] = useState<string[]>(() => (readHash().get("sel") ?? "").split(",").filter(Boolean));
  useEffect(() => {
    if (!clipsLoaded) return;
    const live = new Set(q.data!.clips.map((x) => x.id));
    setSel((cur) => (cur.every((x) => live.has(x)) ? cur : cur.filter((x) => live.has(x))));
  }, [clipsLoaded, q.data]);
  useEffect(() => {
    if (clipsLoaded) writeHash({ sel: sel.join(",") || null });
  }, [sel, clipsLoaded]);
  const selCount = sel.length;
  const toggleSel = (cid: string) => setSel((cur) => (cur.includes(cid) ? cur.filter((x) => x !== cid) : [...cur, cid]));
  const focusCard = (id: string, toTab = false) => {
    setActiveClip(id);
    setDrawer(true);
    if (toTab) setMtab("clips");
    requestAnimationFrame(() => document.querySelector(`[data-clip="${id}"]`)?.scrollIntoView({ block: "center", behavior: "smooth" }));
  };
  useEffect(() => {
    if (!clipsLoaded) return;
    const c = hashClip ? q.data!.clips.find((x) => x.id === hashClip) : undefined;
    if (c) setPreview(c as ClipView);
    const card = hashCard ?? hashClip;
    if (card) focusCard(card, !!hashCard && !hashClip);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [clipsLoaded, hashClip, hashCard]);
  useEffect(() => {
    const v = sourceRef.current;
    const t = Number(hashT);
    if (!v || !hashT || !Number.isFinite(t)) return;
    const go = () => {
      v.currentTime = t;
      setSrcTime(t);
    };
    if (v.readyState >= 1) go();
    else v.addEventListener("loadedmetadata", go, { once: true });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [hashT, clipsLoaded]);
  useEffect(() => {
    if (clipsLoaded) writeHash({ clip: preview?.id ?? null });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [preview?.id]);
  // clicking a clip's marker in the transcript: highlight its card, show it, and park the source at its start
  const focusClipFromTranscript = (cid: string) => {
    const c = q.data?.clips.find((x) => x.id === cid);
    if (!c) return;
    focusCard(cid, compact);
    const v = sourceRef.current;
    playback.stopLoop();
    if (v) {
      v.pause();
      v.currentTime = c.startSec;
      setSrcTime(c.startSec);
    }
  };
  const copyLink = (params: Record<string, string>) =>
    navigator.clipboard
      .writeText(linkWith(params))
      .then(() => toast(t`Link copied`))
      .catch(() => toast.error(t`Couldn’t copy the link`));

  // Space plays / pauses the source video anywhere on the page except while typing
  useShortcut(
    "space",
    (e) => {
      const el = e.target as HTMLElement;
      if (el.closest("input, select")) return; // a focused checkbox keeps Space for itself
      // the clip preview dialog owns Space: it controls the preview video, never the source
      const pv = previewRef.current;
      if (pv) {
        e.preventDefault();
        if (pv.paused) void pv.play().catch(() => {});
        else pv.pause();
        return;
      }
      // any other dialog (confirm, report, ...) keeps Space for itself
      if (el.closest('[role="dialog"]')) return;
      if (!sourceRef.current) return;
      e.preventDefault(); // also stops Space from re-clicking the focused button
      togglePlay(); // pauses / resumes play-in-context too, keeping it armed
    },
    { preventDefault: false },
  );

  useShortcuts(t`Project page`, [[t`Play / pause the source video`, "Space"]]);
  const [keysOpen, setKeysOpen] = useState(false);
  useSheetKey(() => setKeysOpen((o) => !o));

  if (q.isLoading) return <ProjectPageSkeleton compact={compact} width={width} />;
  if (q.error || !p) return <NotFound what="project" error={q.error} onRetry={() => q.refetch()} />;

  const overlays = transcript?.overlays ?? [];
  const presentation = !!transcript?.textProfile?.presentation;
  const masking = overlays.length > 0 && masksSourceText(p.settings.sourceText, transcript?.textProfile);
  const hasCaptions = overlays.some((o) => o.kind === "caption");
  const host = (() => {
    try {
      return p.sourceUrl ? new URL(p.sourceUrl).host.replace(/^www\./, "") : null;
    } catch {
      return null;
    }
  })();
  // parts done of total with the time left, for a stage that saves its parts (live tick first, else the stored value)
  const stageDetail = (progress && progress.stage === p.stage ? progress.detail : undefined) ?? p.stageDetail ?? null;
  const activityLoading = !replayed && activity.length === 0;
  // While a run is going, a one-off "ok" line (a saved fix, a clip that finished) must not read as the run being
  // over: the header shows the newest line of the current run that is still working or needs attention.
  const current = active ? (runGroups[0]?.entries.find((x) => x.d.tone !== "ok")?.d ?? null) : null;
  const live =
    current ?? activity[0]?.d ?? (active ? { text: t`Waiting for the worker…`, tone: "run" as Tone } : { text: t`No activity yet`, tone: "ok" as Tone });
  const dur = p.durationSec ?? 0;
  const clipTotal = sortedClips.length;

  const shownEvents = formatNumber(log.length);
  const allEvents = formatNumber(Math.max(total, log.length));
  const fmtRun = (sec: number) => (sec < 60 ? `${formatNumber(Math.round(sec))} s` : formatTime(sec));
  const activityList = (
    <div className="flex flex-col gap-1 text-[13px]">
      {activityLoading && (
        <SkeletonRegion label={t`Loading activity…`} className="flex flex-col gap-1.5">
          <div className="flex h-6 items-center gap-2">
            <Skeleton className="h-3.5 w-3.5" />
            <Skeleton className="h-3.5 w-14 rounded-full" />
            <Skeleton className="h-3.5 w-2/3" />
          </div>
          {["w-4/5", "w-3/5", "w-2/3", "w-1/2", "w-3/4"].map((w, i) => (
            <div key={i} className="grid h-5 grid-cols-[64px_14px_minmax(0,1fr)] items-center gap-2">
              <Skeleton className="ms-auto h-3 w-11" />
              <Skeleton className="h-3 w-3 rounded-full" />
              <Skeleton className={`h-3.5 ${w}`} />
            </div>
          ))}
        </SkeletonRegion>
      )}
      {!activityLoading && runGroups.length === 0 && (
        <p className="text-ink3">
          <Trans>Nothing yet.</Trans>
        </p>
      )}
      {runGroups.map((g, i) => {
        const open = openRuns[g.seq] ?? i === 0;
        const running = formatTime(Math.max(0, (now - g.startedAt) / 1000));
        const took = g.runSec !== null ? fmtRun(g.runSec) : "";
        const dur =
          g.outcome === "running"
            ? t`running ${running}`
            : g.runSec !== null
              ? g.outcome === "failed"
                ? t`failed after ${took}`
                : t`done in ${took}`
              : g.outcome === "failed"
                ? t`failed`
                : g.outcome === "done"
                  ? t`done`
                  : g.outcome;
        const why = reasonLabel(g.reason);
        const seq = g.seq;
        const label = [
          g.continued ? (seq ? t`… Run ${seq}` : t`… Run`) : t`Run ${seq}`,
          why ? why[0]!.toUpperCase() + why.slice(1) : null,
          dur,
          timeOfDay(g.startedAt),
        ]
          .filter(Boolean)
          .join(" · ");
        const tone: Tone = g.outcome === "running" ? "run" : g.outcome === "failed" ? "err" : "ok";
        return (
          <section key={g.seq} id={`run-${g.seq}`}>
            <button
              className="flex h-6 w-full items-center gap-2 rounded-[6px] text-start hover:text-acc-text"
              aria-expanded={open}
              onClick={() => {
                setOpenRuns((o) => ({ ...o, [g.seq]: !open }));
                writeHash({ run: open ? null : g.seq });
              }}
            >
              <ChevronRight className={`h-3.5 w-3.5 shrink-0 text-ink3 ${open ? "rotate-90" : ""}`} />
              <ToneGlyph tone={tone} />
              <b className="min-w-0 flex-1 truncate font-semibold leading-5" title={label}>
                {label}
              </b>
              <span className="shrink-0 whitespace-nowrap font-mono text-[11px] tabular-nums text-ink3">
                {plural(g.entries.length, { one: "# event", other: "# events" })}
              </span>
            </button>
            {open && (
              <ol className="mt-1.5 flex flex-col gap-1.5 pb-2">
                {g.entries.map(({ e, d }) => {
                  // entries about a clip jump to its card
                  const cid = (e.payload as { clipId?: string }).clipId;
                  const target = cid && sortedClips.some((c) => c.id === cid) ? cid : null;
                  return (
                    <li key={e.id} className="grid h-5 grid-cols-[64px_14px_minmax(0,1fr)] items-center gap-2" title={d.text}>
                      <span className="whitespace-nowrap text-end font-mono text-[11px] tabular-nums leading-5 text-ink3">{timeOfDay(e.createdAt)}</span>
                      <ToneGlyph tone={d.tone} />
                      {target ? (
                        <button
                          className="min-w-0 truncate text-start leading-5 hover:text-acc-text"
                          onClick={() => {
                            focusCard(target, true);
                            setActOpen(false);
                          }}
                        >
                          {d.text}
                        </button>
                      ) : (
                        <span className="min-w-0 truncate leading-5">{d.text}</span>
                      )}
                    </li>
                  );
                })}
              </ol>
            )}
          </section>
        );
      })}
      {replayed && (hasOlder || total > log.length) && (
        <div className="flex h-8 items-center justify-between gap-2 pt-1 text-xs text-ink3">
          <span className="tabular-nums">
            <Trans>
              Showing the last {shownEvents} of {allEvents} events
            </Trans>
          </span>
          {hasOlder && (
            <button className="btn-quiet px-2 py-1 text-xs" disabled={loadingOlder} onClick={() => void loadOlder()}>
              {loadingOlder ? t`Loading…` : t`Load older`}
            </button>
          )}
        </div>
      )}
    </div>
  );

  // latest status line in the header; the full feed opens in a popover below it
  const activityTrigger = (
    <Popover.Root open={actOpen} onOpenChange={setActOpen}>
      <Popover.Trigger asChild>
        <button
          className={`inline-flex min-w-0 max-w-[420px] items-center gap-2 rounded-[6px] text-start hover:text-ink ${live.tone === "err" ? "text-err" : live.tone === "warn" ? "text-warn" : live.tone === "ok" && !active ? "font-semibold text-ok" : "text-ink2"}`}
          title={t`Activity`}
        >
          {activityLoading ? (
            <span className="flex h-5 items-center gap-2" role="status">
              <span className="sr-only">
                <Trans>Loading activity…</Trans>
              </span>
              <Skeleton className="h-3 w-3 rounded-full" />
              <Skeleton className="h-3.5 w-40" />
            </span>
          ) : (
            <>
              <ToneGlyph tone={live.tone} />
              <span className="min-w-0 truncate leading-5">{live.text}</span>
            </>
          )}
          <ChevronDown className="h-3.5 w-3.5 shrink-0 text-ink3" />
        </button>
      </Popover.Trigger>
      <Popover.Portal>
        <Popover.Content
          align="start"
          // line the feed's glyph column up under the status line's glyph: padding 16 + time 64 + gap 8
          alignOffset={-88}
          sideOffset={8}
          onOpenAutoFocus={(e) => e.preventDefault()} // don't ring the first entry on open
          collisionPadding={12}
          className="z-50 flex max-h-[min(60dvh,var(--radix-popover-content-available-height))] w-[min(460px,calc(100vw-24px))] flex-col rounded-[14px] border border-line bg-panel shadow-pop"
        >
          <div className="flex shrink-0 items-center gap-2 border-b border-line px-4 py-2.5">
            <b>
              <Trans>Activity</Trans>
            </b>
            <span className="text-xs text-ink3">{active ? t`updates live` : t`history`}</span>
            {sortedClips.length > 0 && (
              <span className={`ms-auto text-xs ${readyCount === sortedClips.length ? "font-semibold text-ok" : "text-ink2"}`}>
                <Trans>
                  {readyCount} of {clipTotal} clips ready
                </Trans>
              </span>
            )}
          </div>
          <ScrollArea className="max-h-[min(calc(60dvh-46px),calc(var(--radix-popover-content-available-height)-46px))]">
            <div className="px-4 py-3">{activityList}</div>
          </ScrollArea>
        </Popover.Content>
      </Popover.Portal>
    </Popover.Root>
  );

  const header = (
    <div
      className={`flex shrink-0 items-center border-b border-line px-4 sm:px-5 ${compact ? "flex-nowrap gap-3 py-2.5" : "flex-wrap gap-x-5 gap-y-3 py-3.5"}`}
    >
      <div className="min-w-0 flex-[1_1_320px]">
        {/* the breadcrumb is the heading: its last crumb is the title, so the name is not printed twice */}
        <div className={`flex min-w-0 items-baseline gap-1.5 ${compact ? "" : "text-sm"}`}>
          {!compact && (
            <>
              <Link to="/" className="shrink-0 text-ink3 no-underline hover:text-ink">
                <Trans>Projects</Trans>
              </Link>
              <span className="shrink-0 text-ink3">/</span>
            </>
          )}
          <h1 className={`min-w-0 font-bold leading-tight tracking-tight [text-wrap:pretty] ${compact ? "line-clamp-2 text-base" : "truncate text-xl"}`}>
            {p.title}
          </h1>
        </div>
        <div className="mt-1 flex flex-wrap gap-x-3.5 gap-y-1 text-[13px] text-ink2">
          {dur ? <span className="font-mono text-xs leading-5">{formatTime(dur)}</span> : null}
          {p.width && p.height ? <span>{p.height}p</span> : null}
          {p.sourceType === "url" && p.sourceUrl ? (
            <a href={p.sourceUrl} target="_blank" rel="noreferrer" className="max-w-[260px] truncate text-ink2 no-underline hover:text-acc-text">
              {host ?? p.sourceUrl}
            </a>
          ) : (
            <span>
              <Trans>Uploaded file</Trans>
            </span>
          )}
          {activityTrigger}
          <RetentionNote retention={p.retention} />
          {active && stageDetail && (
            <span className="font-mono text-xs tabular-nums leading-5 text-ink3" title={t`Saved as each part finishes: Retry continues where it stopped`}>
              {describeStageDetail(stageDetail)}
            </span>
          )}
          {eta && (
            <span
              className="inline-block min-w-[104px] font-mono text-xs tabular-nums leading-5 text-ink3"
              title={(() => {
                const label = STAGE_LABEL[eta.stage];
                const stage = label ? i18n._(label) : eta.stage;
                if (eta.expectedSec === null) return t`${stage}: elapsed`;
                return eta.source === "history"
                  ? plural(eta.samples, {
                      one: `${stage}: elapsed / expected, from # finished project with these models`,
                      other: `${stage}: elapsed / expected, from # finished projects with these models`,
                    })
                  : t`${stage}: elapsed / expected, default until a project finishes with these models`;
              })()}
            >
              {eta.elapsedSec !== null ? formatTime(eta.elapsedSec) : "–:––"}
              {eta.expectedSec !== null ? ` / ~${formatTime(eta.expectedSec)}` : ""}
            </span>
          )}
        </div>
      </div>
      <div className="flex items-center gap-2">
        {readyCount > 0 ? (
          <a
            className="btn-primary py-2 no-underline"
            href={`/api/projects/${p.id}/export.zip`}
            download
            title={t`Zip of every rendered clip with YouTube / TikTok metadata, paste-ready text and a manifest`}
          >
            {compact ? t`Export` : plural(readyCount, { one: "Export # clip", other: "Export # clips" })}
          </a>
        ) : (
          <button className="btn-primary py-2" disabled>
            <Trans>Export</Trans>
          </button>
        )}
        <DropdownMenu.Root>
          <DropdownMenu.Trigger asChild>
            <MoreButton size="md" aria-label={t`Project actions`} />
          </DropdownMenu.Trigger>
          <DropdownMenu.Portal>
            <DropdownMenu.Content side="bottom" align="end" sideOffset={6} className="menu w-[270px]">
              {active && (
                <>
                  <DropdownMenu.Item
                    className="menu-item block"
                    disabled={stop.isPending}
                    onSelect={() => void pendingToast(t`Stopping…`, stop.mutateAsync({ id }), (r) => (invalidate(), r.message), t`Couldn’t stop`)}
                  >
                    <Trans>Stop processing</Trans>
                    <div className="text-xs text-ink3">
                      <Trans>Then change settings and resume or re-run</Trans>
                    </div>
                  </DropdownMenu.Item>
                  <DropdownMenu.Separator className="mx-1.5 my-1 h-px bg-line" />
                </>
              )}
              <DropdownMenu.Item
                className="menu-item block"
                disabled={!readyCount}
                title={readyCount ? t`A link anyone can download the zip from, without signing in` : t`No clip is rendered yet`}
                onSelect={() => copyShareLink({ kind: "export", projectId: id }, t`the zip of every rendered clip`)}
              >
                <Trans>Copy link to zip</Trans>
              </DropdownMenu.Item>
              <DropdownMenu.Item
                className="menu-item block"
                disabled={revokeLinks.isPending}
                title={t`Turn off every share link to this project's clips and zip`}
                onSelect={() => setConfirm("revokeLinks")}
              >
                <Trans>Revoke this project’s share links…</Trans>
              </DropdownMenu.Item>
              <DropdownMenu.Separator className="mx-1.5 my-1 h-px bg-line" />
              {failedClips.length > 0 && (
                <DropdownMenu.Item
                  className="menu-item block"
                  onSelect={() =>
                    void pendingToast(
                      plural(failedClips.length, { one: "Queuing # failed clip…", other: "Queuing # failed clips…" }),
                      rerenderMany.mutateAsync({ projectId: id, clipIds: failedClips.map((c) => c.id) }),
                      (r) => (invalidate(), plural(r.rerendered, { one: "Retrying # failed clip", other: "Retrying # failed clips" })),
                      t`Couldn’t retry the failed clips`,
                    )
                  }
                >
                  <Trans>
                    Retry failed clips <span className="text-ink3">({failedCount})</span>
                  </Trans>
                </DropdownMenu.Item>
              )}
              {(p.status === "failed" || p.status === "done") && (
                <DropdownMenu.Item
                  className="menu-item block"
                  disabled={retry.isPending}
                  onSelect={() => void pendingToast(t`Resuming…`, retry.mutateAsync({ id }), () => (invalidate(), t`Pipeline resumed`), t`Couldn’t restart`)}
                >
                  <Trans>Resume pipeline</Trans>
                  <div className="text-xs text-ink3">
                    <Trans>From the last stage that didn’t finish</Trans>
                  </div>
                </DropdownMenu.Item>
              )}
              <DropdownMenu.Item className="menu-item block" onSelect={() => setConfirm("rerun")}>
                <Trans>Re-run from the start…</Trans>
                <div className="text-xs text-ink3">
                  <Trans>New transcript and clips with the current settings</Trans>
                </div>
              </DropdownMenu.Item>
              {p.transcript && !active && (
                <DropdownMenu.Item className="menu-item block" onSelect={() => setConfirm("refine")}>
                  <Trans>Re-run refine…</Trans>
                  <div className="text-xs text-ink3">
                    <Trans>Names, disfluencies, scene changes</Trans>
                  </div>
                </DropdownMenu.Item>
              )}
              {p.transcript && !active && (
                <DropdownMenu.Item className="menu-item block" onSelect={() => setConfirm("repick")}>
                  <Trans>Re-pick moments…</Trans>
                  <div className="text-xs text-ink3">
                    <Trans>Replaces current clips</Trans>
                  </div>
                </DropdownMenu.Item>
              )}
              <DropdownMenu.Item className="menu-item block" onSelect={() => setBumpersOpen(true)}>
                <Trans>Intro and outro…</Trans>
                <div className="text-xs text-ink3">
                  <Trans>Default, none or a library item</Trans>
                </div>
              </DropdownMenu.Item>
              <DropdownMenu.Item className="menu-item block" onSelect={() => setTemplateOpen(true)}>
                <Trans>Layer template…</Trans>
                <div className="text-xs text-ink3">
                  <Trans>What new clips start with</Trans>
                </div>
              </DropdownMenu.Item>
              <DropdownMenu.Item className="menu-item block" onSelect={() => setFilesOpen(true)}>
                <Trans>Transcript files…</Trans>
                <div className="text-xs text-ink3">
                  <Trans>Download or import SRT / VTT</Trans>
                </div>
              </DropdownMenu.Item>
              {(p.retention.keep || retentionApplies(p.retention)) && (
                <DropdownMenu.Item
                  className="menu-item block"
                  disabled={keepProject.isPending}
                  onSelect={() =>
                    void pendingToast(
                      p.retention.keep ? t`Letting the retention policy apply…` : t`Keeping this project…`,
                      keepProject.mutateAsync({ id, keep: !p.retention.keep }),
                      () => (
                        invalidate(), p.retention.keep ? t`The retention policy applies to this project again` : t`Kept: nothing of this project is removed`
                      ),
                      t`Couldn’t change Keep`,
                    )
                  }
                >
                  {p.retention.keep ? <Trans>Stop keeping this project</Trans> : <Trans>Keep this project</Trans>}
                  <div className="text-xs text-ink3">
                    {p.retention.keep ? (
                      <Trans>Old files are removed as the retention policy says</Trans>
                    ) : (
                      <Trans>Never remove its source, clips or the project</Trans>
                    )}
                  </div>
                </DropdownMenu.Item>
              )}
              <DropdownMenu.Item
                className="menu-item block"
                onSelect={() => openReport({ projectId: p.id, projectTitle: p.title, clipId: activeClip ?? undefined })}
              >
                <Trans>Report an issue…</Trans>
                <div className="text-xs text-ink3">
                  <Trans>Send the project’s data and logs</Trans>
                </div>
              </DropdownMenu.Item>
              <DropdownMenu.Separator className="mx-1.5 my-1 h-px bg-line" />
              <DropdownMenu.Item className="menu-item-danger" onSelect={() => setConfirm("delete")}>
                <Trans>Delete project…</Trans>
              </DropdownMenu.Item>
            </DropdownMenu.Content>
          </DropdownMenu.Portal>
        </DropdownMenu.Root>
      </div>
    </div>
  );

  const fail = p.status === "failed" && p.error && !p.stopped ? summarizeError(p.error, { admin: isAdmin }) : null;
  const failLabel = STAGE_LABEL[p.stage ?? ""];
  const failStage = failLabel ? i18n._(failLabel) : t`Processing`;
  /** the link's video could not be downloaded: the way past it is the same video as a file */
  const uploadInstead = !!fail && !!p.failure?.uploadInstead;
  /** the video or its settings cannot give clips, so Retry ends the same way: the way on is a new project */
  const startOver = !!fail && !uploadInstead && p.failure?.cause === "input";
  // the same link again, to pick other settings for it; one with no speech needs another video
  const startOverPath = p.sourceType === "upload" ? newUploadPath() : p.sourceUrl && p.stage !== "transcribe" ? newProjectPath(p.sourceUrl) : NEW_PROJECT_PATH;
  const alert = p.stopped ? (
    <div role="status" className="mx-4 mt-3 flex shrink-0 flex-wrap items-start gap-3 rounded-[14px] border border-warn/50 bg-warn-soft px-4 py-3 sm:mx-5">
      <span className="mt-0.5 font-mono text-sm leading-none text-warn" aria-hidden>
        ■
      </span>
      <div className="min-w-0 flex-[1_1_280px]">
        <b className="text-[15px]">
          <Trans>Stopped</Trans>
        </b>
        <p className="mt-0.5 text-[13px] leading-snug text-ink2">
          <Trans>Change settings if you like. Resume continues where it stopped; Re-run starts over with the current settings and models.</Trans>
        </p>
      </div>
      <div className="flex shrink-0 gap-2">
        <button type="button" className="btn-ghost" onClick={() => setConfirm("rerun")}>
          <Trans>Re-run…</Trans>
        </button>
        <button
          type="button"
          className="btn-ink"
          disabled={retry.isPending}
          aria-busy={retry.isPending}
          onClick={() => orToast(retry.mutateAsync({ id }).then(invalidate), t`Couldn’t resume`)}
        >
          <Pending busy={retry.isPending}>
            <Trans>Resume</Trans>
          </Pending>
        </button>
      </div>
    </div>
  ) : fail ? (
    <div role="alert" className="mx-4 mt-3 flex shrink-0 flex-wrap items-start gap-3 rounded-[14px] border border-err/50 bg-err-soft px-4 py-3 sm:mx-5">
      <span className="mt-0.5 font-mono text-sm leading-none text-err" aria-hidden>
        ▲
      </span>
      <div className="min-w-0 flex-[1_1_280px]">
        <b className="text-[15px]">
          <Trans>{failStage} failed</Trans>
        </b>
        <p className="mt-0.5 text-[13px] leading-snug text-ink2">{fail.summary}</p>
        {fail.detail && (
          <details className="mt-1.5">
            <summary className="cursor-pointer select-none text-xs font-semibold text-ink3 hover:text-ink">
              <Trans>Technical details</Trans>
            </summary>
            <pre className="mt-1.5 max-h-28 overflow-auto whitespace-pre-wrap break-words rounded-[8px] bg-sunk/60 px-2.5 py-2 font-mono text-[11px] leading-relaxed text-ink3">
              {fail.detail}
            </pre>
          </details>
        )}
        <p className="mt-1.5 text-xs text-ink3">
          {uploadInstead ? (
            <Trans>Uploading the video file skips the download. Retry tries the link again.</Trans>
          ) : startOver ? (
            <Trans>Retry would fail the same way. Start a new project with another video or other settings.</Trans>
          ) : (
            <Trans>Earlier results are kept. Retry picks up from this step.</Trans>
          )}
        </p>
      </div>
      <div className="flex shrink-0 gap-2">
        <button
          className={uploadInstead || startOver ? "btn-ghost" : "btn-ink"}
          disabled={retry.isPending}
          onClick={() => orToast(retry.mutateAsync({ id }).then(invalidate), t`Couldn’t retry`)}
        >
          <Trans>↻ Retry</Trans>
        </button>
        {uploadInstead && (
          <Link to={newUploadPath(p.title)} className="btn-ink no-underline">
            <Trans>Upload the file</Trans>
          </Link>
        )}
        {startOver && (
          <Link to={startOverPath} className="btn-ink no-underline">
            <Trans>New project</Trans>
          </Link>
        )}
      </div>
    </div>
  ) : stalled ? (
    <div role="alert" className="mx-4 mt-3 flex shrink-0 flex-wrap items-start gap-3 rounded-[14px] border border-warn/50 bg-warn-soft px-4 py-3 sm:mx-5">
      <span className="mt-0.5 font-mono text-sm leading-none text-warn" aria-hidden>
        ◷
      </span>
      <div className="min-w-0 flex-[1_1_280px] text-[13px]">
        {typeof (stalled.payload as { message?: unknown }).message === "string" ? (
          <b>{String((stalled.payload as { message?: string }).message)}</b>
        ) : (
          <b>
            {(() => {
              const idle = (stalled.payload as { idleMinutes?: number }).idleMinutes;
              return idle !== undefined ? t`No progress for ${idle} min.` : t`No progress for a while.`;
            })()}
          </b>
        )}{" "}
        {String((stalled.payload as { hint?: string }).hint ?? t`Slow local models can do this on long videos, or the worker may have stopped.`)}
      </div>
      <button className="btn-ghost" onClick={() => setStallDismissed(stalled.id)}>
        <Trans>Keep waiting</Trans>
      </button>
      <button className="btn-ink shrink-0" onClick={() => orToast(retry.mutateAsync({ id }).then(invalidate), t`Couldn’t retry`)}>
        <Trans>↻ Restart this step</Trans>
      </button>
    </div>
  ) : null;

  const logos = overlays.length > 1;
  const burnedInText = hasCaptions
    ? logos
      ? masking
        ? t`Burned-in captions and logos are hidden in clips.`
        : t`Burned-in captions and logos are shown in clips.`
      : masking
        ? t`Burned-in captions are hidden in clips.`
        : t`Burned-in captions are shown in clips.`
    : logos
      ? masking
        ? t`Burned-in text and logos are hidden in clips.`
        : t`Burned-in text and logos are shown in clips.`
      : masking
        ? t`Burned-in text is hidden in clips.`
        : t`Burned-in text is shown in clips.`;
  // burned-in / slide text notice: beside the source on desktop, in the Activity tab on phones
  const textNotice = (overlays.length > 0 || presentation) && (
    <div className="flex flex-wrap items-center gap-x-2.5 gap-y-1.5 rounded-[10px] bg-acc-soft px-2.5 py-1.5 text-xs text-ink2">
      <span className="rounded-[4px] bg-panel px-1.5 py-px font-mono text-[10px] text-ink">{presentation ? t`SLIDES` : hasCaptions ? t`CC` : t`TXT`}</span>
      <span className={`min-w-0 flex-[1_1_160px] text-ink ${compact ? "truncate" : ""}`}>
        {presentation && p.settings.sourceText !== "always"
          ? t`Looks like a slide presentation, so on-screen text is kept and slides are shown whole.`
          : presentation && p.settings.sourceText === "always"
            ? t`Burned-in text is hidden, even though this looks like a slide presentation.`
            : burnedInText}
      </span>
      {(presentation ? overlays.length > 0 || p.settings.sourceText === "always" : true) && (
        <button
          className="text-xs font-semibold text-acc-text disabled:opacity-50"
          disabled={setSourceText.isPending}
          onClick={() =>
            orToast(
              setSourceText.mutateAsync({ id, sourceText: masking ? "keep" : presentation ? "always" : "hide" }).then(invalidate),
              t`Couldn’t change burned-in text`,
            )
          }
        >
          {masking ? t`Show it (re-renders)` : presentation ? t`Hide it anyway (re-renders)` : t`Hide it (re-renders)`}
        </button>
      )}
    </div>
  );
  const pct = (t: number) => `${dur ? (t / dur) * 100 : 0}%`;
  const source = (
    <div className={`flex shrink-0 px-4 sm:px-5 ${compact ? "items-center gap-3 py-2.5" : "flex-wrap items-center gap-4 py-3.5"}`}>
      <div
        className={`film relative shrink-0 overflow-hidden rounded-[12px] ${compact ? "aspect-video w-[44%]" : "aspect-video h-[clamp(110px,24dvh,214px)]"}`}
      >
        {p.sourceVideoUrl && (
          <video
            ref={sourceRef}
            src={p.sourceVideoUrl}
            poster={(p.sourceMeta?.["thumbnail"] as string | undefined) ?? undefined}
            preload="metadata"
            playsInline
            className="absolute inset-0 h-full w-full bg-black object-contain"
            onTimeUpdate={(e) => setSrcTime(e.currentTarget.currentTime)}
            {...playback.videoProps}
            onClick={togglePlay}
          />
        )}
        {p.sourceVideoUrl && p.sourcePreviewHeight && (
          <SourceQualityOffer height={p.sourcePreviewHeight} offer={me.data?.sourceQuality?.upgrade} projectId={p.id} variant="overlay" />
        )}
        {p.sourceVideoUrl ? (
          !playing && (
            <button
              onClick={togglePlay}
              aria-label={t`Play`}
              className="absolute start-1/2 top-1/2 grid h-12 w-12 -translate-x-1/2 -translate-y-1/2 place-items-center rounded-full bg-white/90 text-film-ink shadow-pop"
            >
              ▶
            </button>
          )
        ) : (
          <span className="absolute inset-0 grid place-items-center px-3 text-center font-mono text-[11px] text-film-text">
            {active ? (
              (progress?.message ?? (p.sourceType === "upload" ? t`preparing upload…` : t`downloading…`))
            ) : p.sourceExpiredAt && p.sourceType === "upload" ? (
              // retention removed the upload's copy too: nothing can fetch it again, a new upload starts a new project
              <Link
                to={newUploadPath(p.title)}
                className="btn-ghost text-xs no-underline"
                title={(() => {
                  const day = formatDay(p.sourceExpiredAt);
                  return t`Removed on ${day} under the retention policy. Finished clips stay while they are kept; upload the video again as a new project to make more.`;
                })()}
              >
                <Trans>Source removed · upload again</Trans>
              </Link>
            ) : p.sourceExpiredAt ? (
              <button
                type="button"
                className="btn-ghost text-xs"
                disabled={retry.isPending}
                onClick={() => orToast(retry.mutateAsync({ id }).then(invalidate), t`Couldn’t retry`)}
                title={(() => {
                  const day = formatDay(p.sourceExpiredAt);
                  return t`Removed on ${day} to free space. Fetch it again, then re-render the clips you need.`;
                })()}
              >
                <Trans>Source removed · fetch again</Trans>
              </button>
            ) : p.status === "failed" ? (
              t`Source unavailable`
            ) : (
              t`No source video`
            )}
          </span>
        )}
      </div>
      <div className={`flex min-w-0 flex-col justify-center ${compact ? "flex-1 gap-1.5" : "flex-[1_1_240px] gap-2.5"}`}>
        <div className="flex flex-wrap items-center gap-1.5">
          <button className="btn-ghost px-2.5 py-1 text-xs" onClick={() => seekSource(Math.max(0, srcTime - 5))}>
            −5s
          </button>
          <button className="btn-ghost px-2.5 py-1 text-xs" onClick={togglePlay}>
            {playing ? t`❚❚ Pause` : t`▶ Play`}
          </button>
          <button className="btn-ghost px-2.5 py-1 text-xs" onClick={() => seekSource(srcTime + 5)}>
            +5s
          </button>
          <span className="ms-auto whitespace-nowrap font-mono text-xs text-ink2">
            {formatTime(srcTime)} / {formatTime(dur)}
          </span>
          <button
            className="btn-quiet px-1.5 py-1 text-ink3"
            onClick={() => copyLink({ t: fmtSec(srcTime) })}
            title={t`Copy link to this moment`}
            aria-label={t`Copy link to this moment`}
          >
            <Link2 className="h-3.5 w-3.5" />
          </button>
        </div>
        <div
          className="relative h-[26px] cursor-pointer"
          title={t`Seek`}
          onClick={(e) => {
            const r = e.currentTarget.getBoundingClientRect();
            seekSource(((e.clientX - r.left) / r.width) * dur);
          }}
        >
          <div className="absolute inset-x-0 top-[11px] h-1 rounded-full bg-line" />
          {sortedClips.map((c) => (
            <div
              key={c.id}
              title={t`Clip ${c.index + 1}`}
              className={`absolute top-2 h-2.5 rounded-[2px] ${activeClip === c.id ? "bg-ink" : "bg-acc opacity-85"}`}
              style={{ left: pct(c.startSec), width: `max(3px, ${pct(c.endSec - c.startSec)})` }}
            />
          ))}
          <div className="absolute top-0.5 h-[22px] w-0.5 rounded-[1px] bg-ink" style={{ left: pct(srcTime) }} />
        </div>
        {!compact && textNotice}
      </div>
    </div>
  );

  const transcriptSkeleton = (
    <SkeletonRegion label={t`Loading transcript…`} className="flex min-h-0 flex-1 flex-col gap-2.5 border-t border-line px-5 py-6">
      {[92, 78, 85, 60, 88, 70, 80, 66].map((_w, i) => (
        <div key={i} className="flex gap-2.5">
          <Skeleton className="h-3.5 w-10" />
          <Skeleton className="h-3.5" />
        </div>
      ))}
    </SkeletonRegion>
  );
  const transcriptStage = stageIdx >= 2 || p.status === "done" || !!p.transcript;
  const transcribePct = Math.round((progress?.stage === "transcribe" ? progress.value : (p.stageProgress ?? 0)) * 100);
  const waitingHeading =
    p.status === "failed"
      ? t`Stopped before the transcript`
      : stageIdx <= 0
        ? (progress?.message ?? (p.sourceType === "upload" ? t`Preparing your upload…` : t`Downloading…`))
        : t`Transcribing… ${transcribePct}%`;
  const waiting = (
    <div className="flex min-h-0 flex-1 items-start justify-center border-t border-line px-5 py-10">
      <div className="flex w-full max-w-[560px] flex-col gap-3">
        <b className="text-base">{waitingHeading}</b>
        <span className="text-[13px] leading-relaxed text-ink2">
          {startOver
            ? t`This project has no transcript, because its video could not be used. The notice above says why.`
            : p.status === "failed"
              ? t`Retry from the notice above when you’re ready. The transcript will show up here after transcription finishes.`
              : t`The transcript appears here when transcription finishes. Fixes, then clips, follow. You can leave; this keeps running on the server.`}
        </span>
        {p.status !== "failed" && (
          <>
            <ProgressBar value={progress?.value ?? p.stageProgress ?? 0} />
            <div className="flex h-5 justify-between font-mono text-xs tabular-nums leading-5 text-ink3">
              <span>
                {eta?.elapsedSec !== null && eta?.elapsedSec !== undefined
                  ? (() => {
                      const elapsed = formatTime(eta.elapsedSec);
                      return t`${elapsed} elapsed`;
                    })()
                  : ""}
              </span>
              <span>
                {eta?.expectedSec !== null && eta?.expectedSec !== undefined
                  ? (() => {
                      const expected = formatTime(eta.expectedSec);
                      return eta.source === "history"
                        ? plural(eta.samples, { one: `~${expected} expected · from # project`, other: `~${expected} expected · from # projects` })
                        : t`~${expected} expected · estimate`;
                    })()
                  : stageIdx <= 0
                    ? ""
                    : t`expected time known after the source is ready`}
              </span>
            </div>
            {[92, 78, 85, 60, 88, 70].map((w, i) => (
              <div key={i} className="flex gap-2.5">
                <div className="h-3.5 w-10 rounded-full bg-sunk" />
                <div className="h-3.5 rounded-full bg-sunk" style={{ width: `${w}%` }} />
              </div>
            ))}
          </>
        )}
      </div>
    </div>
  );
  // built once: the phone and desktop layouts share one element
  const transcriptBody = transcriptStage ? (
    tq.isLoading ? (
      transcriptSkeleton
    ) : (
      <TranscriptPanel
        className="flex-1"
        projectId={p.id}
        language={transcript?.language ?? p.transcript?.language ?? null}
        segments={transcript?.segments ?? []}
        words={transcript?.rawWords ?? transcript?.words ?? []}
        flags={transcript?.flags ?? []}
        currentTime={srcTime}
        clips={sortedClips}
        onSeek={(t) => seekSource(t)}
        playback={playback}
        deletedFlags={transcript?.deletedFlags ?? []}
        activeClipId={activeClip}
        onFocusClip={focusClipFromTranscript}
        onPlayClip={(cid) => {
          const c = sortedClips.find((x) => x.id === cid);
          if (c) setPreview(c as ClipView);
        }}
      />
    )
  ) : (
    waiting
  );

  const clipsList = (
    <>
      {/* deleted (or replaced) clips are not "nothing found": say so and point at the way back */}
      {sortedClips.length === 0 && (
        <div className="flex flex-col items-center gap-2 px-6 py-10 text-center">
          <div className="flex gap-1.5">
            {[0, 1, 2].map((i) => (
              <div key={i} className="film h-[56px] w-[32px] rounded-[6px] opacity-40" />
            ))}
          </div>
          <b className="mt-1">
            {active
              ? t`Clips appear here as soon as moments are found`
              : p.status === "failed" && !p.transcript
                ? t`No clips yet`
                : deletedCount
                  ? t`No clips left`
                  : t`No clips found`}
          </b>
          <span className="text-[13px] text-ink2">
            {active
              ? t`They stream in one by one while the rest render.`
              : p.status === "failed" && !p.transcript
                ? t`Clips appear after the source is prepared and moments are found.`
                : deletedCount
                  ? plural(deletedCount, {
                      one: "# deleted or replaced clip can be restored, or select text in the transcript and make a new one.",
                      other: "# deleted or replaced clips can be restored, or select text in the transcript and make a new one.",
                    })
                  : t`Nothing in this video stood on its own. Try a different focus, or select text in the transcript and make a clip yourself.`}
          </span>
          {!active && deletedCount > 0 && (
            <Link to={`${DELETED_PATH}#clip=${p.replacedClips?.[0]?.id ?? ""}`} className="btn-ghost mt-1 no-underline">
              <Trans>Restore deleted clips</Trans>
            </Link>
          )}
          {!active && p.transcript && !deletedCount && (
            <button className="btn-ghost mt-1" onClick={() => setConfirm("repick")}>
              <Trans>Re-pick moments</Trans>
            </button>
          )}
        </div>
      )}
      <div className="flex flex-col gap-3 p-3">
        <UpgradeNotice
          partial={p.partial ?? null}
          watermark={
            me.data?.watermark?.upgrade && sortedClips.some((c) => c.watermark && c.status === "done")
              ? { text: me.data.watermark.text, upgrade: me.data.watermark.upgrade }
              : null
          }
          capacity={capacityWaiting ? { waiting: capacityWaiting, upgrade: me.data?.capacity?.upgrade ?? null } : null}
          projectId={p.id}
          onExtended={() => void invalidate()}
        />
        {showsRanges(p) && p.durationSec && (
          <ProjectRanges
            projectId={p.id}
            durationSec={p.durationSec}
            ranges={p.ranges ?? []}
            clips={sortedClips}
            maxClipSec={p.settings.maxClipSeconds}
            busy={active}
            onExtended={() => void invalidate()}
          />
        )}
        {clipGroups.map((g) => (
          <div key={g.range?.id ?? "rest"} className="flex flex-col gap-3">
            {g.range && <RangeHeading index={g.index} range={g.range} />}
            {g.range && !g.clips.length && (
              <p className="rounded-[10px] bg-sunk p-3 text-[13px] text-ink2">
                <Trans>No moment in this range stood on its own. Select text in the transcript to make a clip from it.</Trans>
              </p>
            )}
            {g.clips.map((c) => (
              <ClipCard
                key={c.id}
                clip={c as ClipView}
                projectIntroId={p.settings.introAssetId}
                projectOutroId={p.settings.outroAssetId}
                selected={sel.includes(c.id)}
                selecting={sel.length > 0}
                onToggleSelect={() => toggleSel(c.id)}
                projectId={p.id}
                progress={clipProgress[c.id]}
                active={activeClip === c.id}
                busy={rerender.isPending}
                onRerender={() => orToast(rerender.mutateAsync({ id: c.id }).then(invalidate), t`Couldn’t retry the clip`)}
                onSeek={() => {
                  seekSource(c.startSec, c.id);
                  if (compact) setMtab("transcript");
                }}
                onPlay={() => setPreview(c as ClipView)}
                onCopyLink={() => copyLink({ clip: c.id })}
              />
            ))}
          </div>
        ))}
      </div>
      {sel.length > 0 && (
        <BatchBar
          projectId={p.id}
          selected={sortedClips.filter((c) => sel.includes(c.id))}
          introId={p.settings.introAssetId}
          outroId={p.settings.outroAssetId}
          onClear={() => setSel([])}
          onChanged={invalidate}
        />
      )}
    </>
  );

  /** Sticky above the list: the count, the selection controls (fixed widths, so nothing moves as the count changes) and, in the drawer, the collapse toggle. */
  const clipsHeader = (
    <div className="flex h-12 shrink-0 items-center gap-2 border-b border-line px-4">
      {!compact && (
        <b>
          <Trans>Clips</Trans>
        </b>
      )}
      <span
        className="rounded-full bg-panel px-2 py-px font-mono text-xs"
        title={active && sortedClips.length > 0 ? t`More clips are streaming in` : undefined}
      >
        {sortedClips.length}
      </span>
      <div className="flex-1" />
      {sortedClips.length > 1 && (
        <div className="flex items-center gap-2.5 text-xs">
          <button
            className="font-semibold text-acc-text disabled:opacity-50"
            disabled={sel.length === sortedClips.length}
            onClick={() => setSel(sortedClips.map((c) => c.id))}
          >
            <Trans>Select all</Trans>
          </button>
          {/* only with a selection to clear; invisible (not removed) so Select all does not shift */}
          <button className={`font-semibold text-acc-text ${sel.length ? "" : "invisible"}`} disabled={!sel.length} onClick={() => setSel([])}>
            <Trans>Clear</Trans>
          </button>
          <span
            className={`inline-flex h-6 w-[3.25rem] items-center justify-center gap-1 rounded-full bg-acc-soft font-mono tabular-nums text-acc-text ${sel.length ? "" : "invisible"}`}
            title={t`${selCount} selected`}
            aria-label={t`${selCount} selected`}
          >
            <Check className="h-3 w-3" aria-hidden />
            {sel.length}
          </span>
        </div>
      )}
      {!compact && (
        <button className="btn-quiet px-2 py-1" onClick={() => setDrawer(false)} aria-label={t`Collapse clips`} title={t`Collapse`}>
          <PanelRightClose className="h-4 w-4" />
        </button>
      )}
    </div>
  );

  if (noticeInFlow === null) setNoticeInFlow(!!alert);
  else if (noticeInFlow && !alert) setNoticeInFlow(false);
  // overlaid under the header (the tabs, on a phone): a banner arriving mid-session must not push the source and transcript down
  const overlaidAlert = (
    <div className="relative z-20 h-0 shrink-0">
      <div className="absolute inset-x-0 top-0">{alert}</div>
    </div>
  );

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <LiveStatusPill status={stream} />
      {header}
      {!compact && overlaidAlert}
      {compact ? (
        <>
          <ScrollArea fadeEdges className="shrink-0 border-b border-line">
            <div className="flex w-max gap-1 px-3 py-2">
              {(
                [
                  ["transcript", t`Transcript`],
                  ["clips", t`Clips ${clipTotal}`],
                  ["activity", t`Activity`],
                ] as const
              ).map(([k, l]) => (
                <button
                  key={k}
                  onClick={() => {
                    setMtab(k);
                    setNoticeInFlow(!!alert);
                  }}
                  className={`rounded-full px-3 py-1.5 text-[13px] font-semibold whitespace-nowrap ${mtab === k ? "bg-ink text-bg" : "text-ink2"}`}
                >
                  {l}
                </button>
              ))}
            </div>
          </ScrollArea>
          {noticeInFlow ? alert : overlaidAlert}
          {mtab === "transcript" && (
            <div className="flex min-h-0 flex-1 flex-col">
              {source}
              {transcriptBody}
            </div>
          )}
          {mtab === "clips" && (
            <div className="flex min-h-0 flex-1 flex-col bg-sunk">
              {clipsHeader}
              <ScrollArea className="min-h-0 flex-1">{clipsList}</ScrollArea>
            </div>
          )}
          {mtab === "activity" && textNotice && <div className="shrink-0 px-4 pt-3">{textNotice}</div>}
          {mtab === "activity" && (
            <ScrollArea className="min-h-0 flex-1">
              <div className="p-4">{activityList}</div>
            </ScrollArea>
          )}
        </>
      ) : (
        <main
          className="grid min-h-0 flex-1"
          style={{ gridTemplateColumns: `minmax(0,1fr) ${drawer ? (width < 1100 ? 320 : width < 1280 ? 360 : 400) : 56}px` }}
        >
          <section className="flex min-h-0 min-w-0 flex-col">
            {source}
            {transcriptBody}
          </section>
          <aside className="flex min-h-0 flex-col border-s border-line bg-sunk">
            {drawer ? (
              <>
                {clipsHeader}
                <ScrollArea className="min-h-0 flex-1">{clipsList}</ScrollArea>
              </>
            ) : (
              <button
                className="flex flex-col items-center gap-2 py-4 text-xs font-semibold text-ink2 hover:text-ink"
                onClick={() => setDrawer(true)}
                title={t`Show clips`}
              >
                <PanelRightOpen className="h-4 w-4" />
                <span className="[writing-mode:vertical-rl]">
                  <Trans>Clips {clipTotal}</Trans>
                </span>
              </button>
            )}
          </aside>
        </main>
      )}

      <Dialog.Root open={!!preview} onOpenChange={(o) => !o && setPreview(null)}>
        <Dialog.Portal>
          <Dialog.Overlay className="fixed inset-0 z-[70] bg-black/60" />
          <Dialog.Content className="fixed start-1/2 top-1/2 z-[71] flex w-[min(380px,calc(100vw-32px))] -translate-x-1/2 -translate-y-1/2 flex-col gap-3 rounded-[18px] border border-line bg-panel p-4 shadow-pop outline-none">
            <div className="flex items-center gap-2">
              <Dialog.Title className="min-w-0 flex-1 truncate font-bold">{preview?.title}</Dialog.Title>
              <Dialog.Close className="text-ink2 hover:text-ink" aria-label={t`Close`}>
                <X className="h-4 w-4" />
              </Dialog.Close>
            </div>
            {preview?.videoUrl && (
              <video
                ref={previewRef}
                src={preview.videoUrl}
                poster={preview.thumbnailUrl ?? undefined}
                controls
                autoPlay
                playsInline
                className="aspect-[9/16] max-h-[70dvh] w-full rounded-[12px] bg-black object-contain"
              />
            )}
            <div className="flex items-center justify-between text-xs text-ink2">
              <span className="font-mono">{preview && `${formatTime(preview.startSec)}–${formatTime(preview.endSec)}`}</span>
              {preview && (
                <Link to={`/p/${p.id}/clips/${preview.id}`} className="font-semibold text-acc-text no-underline">
                  <Trans>Edit clip</Trans>
                </Link>
              )}
            </div>
          </Dialog.Content>
        </Dialog.Portal>
      </Dialog.Root>

      <ShortcutSheet open={keysOpen} onOpenChange={setKeysOpen} />
      <ConfirmDialog
        open={confirm === "revokeLinks"}
        onOpenChange={(o) => !o && setConfirm(null)}
        title={t`Revoke this project’s share links?`}
        body={t`Every share link to its clips and zip stops working now, for queued scheduler posts and people you sent them to as well. They cannot be turned back on; copying a link again makes a new one.`}
        confirm={t`Revoke links`}
        danger
        onConfirm={() => revokeLinks.mutateAsync({ projectId: id })}
      />
      <ConfirmDialog
        open={confirm === "repick"}
        onOpenChange={(o) => !o && setConfirm(null)}
        title={t`Re-pick moments?`}
        body={t`The AI picks you haven’t touched are replaced. Clips you made or edited stay, and the transcript and refine results are kept.`}
        confirm={t`Replace clips`}
        onConfirm={() =>
          reanalyze.mutateAsync({ id }).then((r) => {
            invalidate();
            if (r.kept) toast(plural(r.kept, { one: "Kept # clip you made or edited", other: "Kept # clips you made or edited" }));
          })
        }
      />
      <ConfirmDialog
        open={confirm === "rerun"}
        onOpenChange={(o) => !o && setConfirm(null)}
        title={t`Re-run from the start?`}
        body={
          active
            ? t`The work in progress stops. The video is transcribed again with the current settings and models, then refined and picked again. Fixes you made to the transcript, and a transcript you imported, are lost. Clips you made or edited stay; the AI picks you haven’t touched are replaced and can be restored.`
            : t`The video is transcribed again with the current settings and models, then refined and picked again. Fixes you made to the transcript, and a transcript you imported, are lost. Clips you made or edited stay; the AI picks you haven’t touched are replaced and can be restored.`
        }
        confirm={t`Re-run`}
        onConfirm={() =>
          rerun.mutateAsync({ id }).then((r) => {
            invalidate();
            toast(r.message);
          })
        }
      />
      <ConfirmDialog
        open={confirm === "refine"}
        onOpenChange={(o) => !o && setConfirm(null)}
        title={t`Re-run refine?`}
        body={t`Names, disfluencies and scene changes are detected again. Your accepted and rejected fixes may be replaced.`}
        confirm={t`Re-run refine`}
        onConfirm={() => refine.mutateAsync({ id }).then(invalidate)}
      />
      <ConfirmDialog
        open={confirm === "delete"}
        onOpenChange={(o) => {
          if (!o) setConfirm(null);
          setForgetDecisions(false);
        }}
        title={t`Delete this project?`}
        body={(() => {
          const hint = keepWindow.hint();
          return t`The project, its transcript and every clip are hidden. Work in progress stops. ${hint} Storage still counts until you delete it forever.`;
        })()}
        confirm={t`Delete project`}
        danger
        onConfirm={() =>
          del.mutateAsync({ id, forgetDecisions }).then((r) => {
            nav("/"); // leave first, so this page never refetches the project it just deleted
            void qc.invalidateQueries({ queryKey: trpc.projects.pathKey() });
            const title = q.data?.title ?? t`Project`;
            notifyDeleted({
              items: [{ kind: "project", id, title }],
              restorable: r.restorable,
              storedBytes: r.storedBytes,
              afterUndo: () => nav(`/p/${id}`),
            });
          })
        }
      >
        <ForgetDecisionsOption checked={forgetDecisions} onChange={setForgetDecisions} later />
      </ConfirmDialog>
      <TranscriptFileModal
        open={filesOpen}
        onOpenChange={setFilesOpen}
        projectId={p.id}
        hasTranscript={!!p.transcript}
        canImport={["done", "failed", "queued", "ingesting"].includes(p.status)}
        whyNot={(() => {
          const status = statusWord(p.status);
          return t`The project is ${status} right now. Import a transcript when it is done or failed, or right after you create it.`;
        })()}
      />
      <ProjectTemplateModal open={templateOpen} onOpenChange={setTemplateOpen} projectId={p.id} templateId={p.settings.layerTemplateId} />
      <ProjectBumpersModal
        open={bumpersOpen}
        onOpenChange={setBumpersOpen}
        projectId={p.id}
        clipCount={readyCount}
        introId={p.settings.introAssetId}
        outroId={p.settings.outroAssetId}
        introSec={p.settings.introSec}
        outroSec={p.settings.outroSec}
      />
    </div>
  );
}

/** status glyph centred in a fixed box, so it lines up with the text beside it whatever the glyph */
function ToneGlyph({ tone }: { tone: Tone }) {
  return <span className={`inline-grid h-5 w-3.5 shrink-0 place-items-center font-mono text-[11px] leading-none ${TONE_FG[tone]}`}>{TONE_GLYPH[tone]}</span>;
}
