import { keepPreviousData, useInfiniteQuery, useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useMemo, useRef, useState } from "react";
import { Link, useNavigate } from "react-router";
import * as DropdownMenu from "@radix-ui/react-dropdown-menu";
import { ChevronDown, Film, Images, Link2, Plus, Search, Upload } from "lucide-react";
import { useCommandPalette } from "../components/CommandPalette";
import { setPendingBumperFiles, useUploads } from "../lib/uploads";
import { useTRPC } from "../lib/trpc";
import { PosterBumperCards } from "../components/PosterBumperCards";
import { Pending, projectDisplayStatus, Skeleton, SkeletonRegion, StatusText } from "../components/ui";
import { pendingToast } from "../lib/pendingToast";
import { ScrollArea } from "../components/scroll-area";
import { formatTime, isProjectSortKey, listSortFirstDir, type ProjectSortKey } from "@reelsaw/shared";
import { plural, t } from "@lingui/core/macro";
import { ago } from "../lib/time";
import { useMe } from "../lib/account";
import { summarizeError } from "../lib/errors";
import { readHash, useHashParams, writeHash } from "../lib/hash";
import { useDebounced } from "../lib/useDebounced";
import { Plural, Trans, useLingui } from "@lingui/react/macro";
import { useShortcut, useShortcuts } from "../lib/shortcuts";
import { ProjectsBar } from "../components/ProjectsBar";
import { CoverageBadge, RangesCount } from "../components/RangeCoverage";
import { pageTitle, useDocumentTitle } from "../lib/title";
import { ListEmpty, showingCount } from "../components/ListPage";
import {
  FilterMenu,
  facetChips,
  type ListFacet,
  ListLoadMore,
  ListSearch,
  ListToolbar,
  type SortChoice,
  type SortOption,
  SortMenu,
} from "../components/ListToolbar";

const ACTIVE = new Set(["queued", "ingesting", "transcribing", "refining", "analyzing", "rendering"]);

/** New project plus a chevron menu for the other ways to add things. Both parts have fixed widths. */
function NewProjectMenu() {
  const nav = useNavigate();
  const openPalette = useCommandPalette();
  const { startProjects, openWithFile } = useUploads();
  const videos = useRef<HTMLInputElement>(null);
  const bumper = useRef<HTMLInputElement>(null);
  const { t } = useLingui();
  return (
    <div className="flex shrink-0">
      <Link to="/new" className="btn-primary w-[9.5rem] justify-center rounded-e-none py-2.5 text-sm no-underline">
        <Plus className="h-4 w-4" /> <Trans>New project</Trans>
      </Link>
      <DropdownMenu.Root>
        <DropdownMenu.Trigger asChild>
          <button
            type="button"
            className="btn-primary w-10 justify-center rounded-s-none border-s border-white/30 px-0 py-2.5"
            aria-label={t`More ways to add`}
            title={t`More ways to add`}
          >
            <ChevronDown className="h-4 w-4" />
          </button>
        </DropdownMenu.Trigger>
        <DropdownMenu.Portal>
          <DropdownMenu.Content side="bottom" align="end" sideOffset={6} className="menu w-[240px]">
            <DropdownMenu.Item className="menu-item" onSelect={() => videos.current?.click()}>
              <Film className="h-4 w-4" /> <Trans>Upload videos…</Trans>
            </DropdownMenu.Item>
            <DropdownMenu.Item className="menu-item" onSelect={() => openPalette()}>
              <Link2 className="h-4 w-4" /> <Trans>Paste links…</Trans>
            </DropdownMenu.Item>
            <DropdownMenu.Separator className="mx-1.5 my-1 h-px bg-line" />
            <DropdownMenu.Item className="menu-item" onSelect={() => bumper.current?.click()}>
              <Upload className="h-4 w-4" /> <Trans>Upload intro / outro…</Trans>
            </DropdownMenu.Item>
            <DropdownMenu.Item className="menu-item" onSelect={() => nav("/library")}>
              <Images className="h-4 w-4" /> <Trans>Open library</Trans>
            </DropdownMenu.Item>
          </DropdownMenu.Content>
        </DropdownMenu.Portal>
      </DropdownMenu.Root>
      <input
        ref={videos}
        type="file"
        multiple
        accept="video/*,.mkv,.mov,.mp4,.webm"
        className="hidden"
        aria-label={t`Choose videos`}
        onChange={(e) => {
          const files = [...(e.target.files ?? [])];
          e.target.value = "";
          if (files.length === 1) openWithFile(files[0]!);
          else if (files.length > 1) startProjects(files);
        }}
      />
      <input
        ref={bumper}
        type="file"
        multiple
        accept=".mp4,.mov,.webm,.png,.jpg,.jpeg,video/mp4,video/quicktime,video/webm,image/png,image/jpeg"
        className="hidden"
        aria-label={t`Choose intro or outro files`}
        onChange={(e) => {
          const files = [...(e.target.files ?? [])];
          e.target.value = "";
          if (!files.length) return;
          setPendingBumperFiles(files);
          nav("/library");
        }}
      />
    </div>
  );
}

const PAGE = 24;

/** The Filter menu's one facet: what a project is doing. `processing` is any working status (the server's alias). */
const stateOptions = () => [
  { value: "", label: t`Any` },
  { value: "processing", label: t`Processing` },
  { value: "done", label: t`Ready` },
  { value: "failed", label: t`Failed` },
];
type State = "" | "processing" | "done" | "failed";
const asState = (v: string | null): State => (v === "processing" || v === "done" || v === "failed" ? v : "");
const sortOptions = (): SortOption<ProjectSortKey>[] => [
  { value: "created", label: t`Date added`, firstDir: "desc", asc: t`Oldest first`, desc: t`Newest first` },
  { value: "title", label: t`Title`, firstDir: "asc", asc: t`A to Z`, desc: t`Z to A` },
  { value: "duration", label: t`Video length`, firstDir: "desc", asc: t`Shortest first`, desc: t`Longest first` },
  { value: "updated", label: t`Last changed`, firstDir: "desc", asc: t`Oldest first`, desc: t`Newest first` },
];
const readSort = (h: URLSearchParams): SortChoice<ProjectSortKey> => {
  const key = h.get("sort");
  if (!isProjectSortKey(key)) return null;
  const d = h.get("dir");
  const dir = d === "asc" || d === "desc" ? d : listSortFirstDir(key);
  // last change, newest first, is the default order: null, so the query and the hash carry nothing for it
  return key === "updated" && dir === "desc" ? null : { key, dir };
};

/** The account's project count from the last visit (this browser only): sizes the loading skeleton. */
const lastProjectCount = {
  read(): number | null {
    try {
      const v = Number(localStorage.getItem("reelsaw.projectCount"));
      return Number.isFinite(v) && localStorage.getItem("reelsaw.projectCount") !== null ? v : null;
    } catch {
      return null;
    }
  },
  write(n: number) {
    try {
      localStorage.setItem("reelsaw.projectCount", String(n));
    } catch {
      // private window or blocked storage: the skeleton falls back to a full row
    }
  },
};

/** A placeholder card with the real card's boxes, so a page arriving is a content swap, not a layout change. */
function CardSkeleton({ i }: { i: number }) {
  return (
    <div className="flex flex-col overflow-hidden rounded-[16px] border border-line bg-panel">
      <Skeleton className="aspect-video rounded-none" />
      <div className="flex flex-col gap-1.5 p-3.5">
        <div className="flex min-h-[2.75em] flex-col gap-1 text-[15px] leading-snug">
          <Skeleton className={`h-[1.1rem] ${["w-4/5", "w-2/3", "w-full"][i % 3]}`} />
          {i % 3 === 2 && <Skeleton className="h-[1.1rem] w-1/2" />}
        </div>
        <Skeleton className="h-4 w-20" />
        <Skeleton className={`h-3.5 ${["w-3/5", "w-1/2", "w-2/3"][i % 3]}`} />
      </div>
    </div>
  );
}

export function ProjectsPage() {
  const { t } = useLingui();
  useDocumentTitle(pageTitle(t`Projects`));
  const trpc = useTRPC();
  const qc = useQueryClient();
  const isAdmin = useMe().data?.role === "admin";
  // search, filter and sort run on the server and live in the hash (#q=…&state=failed&sort=title&dir=asc)
  const [search, setSearch] = useState(() => readHash().get("q") ?? "");
  const [state, setState] = useState<State>(() => asState(readHash().get("state")));
  const [sort, setSort] = useState<SortChoice<ProjectSortKey>>(() => readSort(readHash()));
  const hashKey = useHashParams().toString();
  useEffect(() => {
    const h = new URLSearchParams(hashKey);
    setSearch(h.get("q") ?? "");
    setState(asState(h.get("state")));
    setSort(readSort(h));
  }, [hashKey]);
  const term = useDebounced(search.trim(), 200);
  useEffect(() => writeHash({ q: term || null, state: state || null, sort: sort?.key ?? null, dir: sort?.dir ?? null }), [term, state, sort]);
  const filtered = !!(term || state);
  const q = useInfiniteQuery(
    trpc.projects.list.infiniteQueryOptions(
      { limit: PAGE, q: term || undefined, status: state || undefined, ...(sort ? { sort: sort.key, dir: sort.dir } : {}) },
      { getNextPageParam: (last) => last.nextCursor ?? undefined, placeholderData: keepPreviousData },
    ),
  );
  // header numbers cover all projects, not the loaded pages; fetched once, refreshed when something finishes
  const stats = useQuery({ ...trpc.projects.stats.queryOptions(), placeholderData: keepPreviousData });
  const loaded = useMemo(() => q.data?.pages.flatMap((pg) => pg.items) ?? [], [q.data]);
  const total = q.data?.pages[0]?.total ?? 0;

  // Running projects stay live without polling the list: the list is fetched once per page (and again when
  // uploads / creation invalidate it), and `projects.active` (id, status, stage, progress of projects that are
  // processing, nothing else) is polled every 3 s only while something runs. Its values are merged over the
  // cards below; when a project drops out of it (finished or failed) the list and stats are refetched once.
  const anyRunning = (stats.data?.running ?? 0) > 0 || loaded.some((p) => ACTIVE.has(p.status));
  const active = useQuery({ ...trpc.projects.active.queryOptions(), enabled: anyRunning, refetchInterval: 3000 });
  const activeById = useMemo(() => new Map((active.data ?? []).map((a) => [a.id, a])), [active.data]);
  const prevActive = useRef<Set<string>>(new Set());
  useEffect(() => {
    if (!active.data) return;
    const now = new Set(active.data.map((a) => a.id));
    const settled = [...prevActive.current].some((id) => !now.has(id));
    prevActive.current = now;
    if (settled) {
      void qc.invalidateQueries({ queryKey: trpc.projects.list.infiniteQueryKey() });
      void qc.invalidateQueries({ queryKey: trpc.projects.stats.queryKey() });
    }
  }, [active.data, qc, trpc]);

  const projects = useMemo(
    () =>
      loaded.map((p) => {
        const a = activeById.get(p.id);
        return a ? { ...p, status: a.status, stage: a.stage, stageProgress: a.stageProgress } : p;
      }),
    [loaded, activeById],
  );
  const running = active.data ? active.data.length : (stats.data?.running ?? 0);
  // the account has no projects (the first-project card), or none match the search and filter
  const noneYet = !q.isPending && !q.isPlaceholderData && !projects.length && !q.error;
  const isEmpty = noneYet && !filtered;
  const noMatch = noneYet && filtered;
  const facets: ListFacet[] = [{ id: "state", label: t`Status`, value: state, options: stateOptions(), onChange: (v) => setState(asState(v)) }];
  const activeFilters = facetChips(facets);
  const word = (n: number) => (term ? plural(n, { one: "match", other: "matches" }) : plural(n, { one: "project", other: "projects" }));
  const noun = (n: number) => (term ? plural(n, { one: "# match", other: "# matches" }) : plural(n, { one: "# project", other: "# projects" }));
  // as many skeleton cards as the account had last time (up to a row's worth), so the grid does not collapse on load
  const skeletonCards = Math.min(6, Math.max(1, stats.data?.total ?? lastProjectCount.read() ?? 6));
  useEffect(() => {
    if (stats.data) lastProjectCount.write(stats.data.total);
  }, [stats.data]);
  const remaining = Math.max(0, total - loaded.length);

  // multi-select for the selection bar, like the clips list: kept in the hash (#sel=id1,id2) so it survives a reload and
  // can be shared. Ids not loaded (yet), or hidden by the search or status filter, stay selected but are not acted on;
  // ones gone from the fully loaded, unfiltered list drop out (a filtered list is not every project, so it prunes nothing).
  const [sel, setSel] = useState<string[]>(() => (readHash().get("sel") ?? "").split(",").filter(Boolean));
  const listLoaded = !!q.data;
  useEffect(() => {
    if (!listLoaded || filtered || q.hasNextPage || q.isPlaceholderData) return;
    const live = new Set(loaded.map((p) => p.id));
    setSel((cur) => (cur.every((x) => live.has(x)) ? cur : cur.filter((x) => live.has(x))));
  }, [listLoaded, filtered, loaded, q.hasNextPage, q.isPlaceholderData]);
  useEffect(() => {
    if (listLoaded) writeHash({ sel: sel.join(",") || null });
  }, [sel, listLoaded]);
  const selecting = sel.length > 0;
  const selected = useMemo(() => projects.filter((p) => sel.includes(p.id)), [projects, sel]);
  const toggle = (id: string) => setSel((cur) => (cur.includes(id) ? cur.filter((x) => x !== id) : [...cur, id]));
  useShortcuts(t`Projects`, [[t`Clear the selection`, "Esc"]]);
  useShortcut("escape", () => setSel([]), { enabled: selecting, preventDefault: false });
  const stop = useMutation(trpc.projects.stop.mutationOptions());
  const refreshAll = () => {
    void qc.invalidateQueries({ queryKey: trpc.projects.pathKey() });
  };

  return (
    <ScrollArea className="min-h-0 flex-1">
      <main className="mx-auto flex max-w-[1180px] flex-col gap-6 px-4 py-7 sm:px-6">
        <div className="flex flex-wrap items-end gap-4">
          <div className="min-w-0 flex-1">
            <h1 className="text-[28px] font-bold tracking-tight">
              <Trans>Projects</Trans>
            </h1>
            {/* height reserved so the grid doesn't jump when the list arrives */}
            {stats.isPending ? (
              <div className="mt-1 flex h-5 items-center">
                <Skeleton className="h-3.5 w-52" />
              </div>
            ) : stats.data && stats.data.total > 0 ? (
              <p className="mt-1 min-h-5 text-sm text-ink2">
                <Plural value={stats.data.total} one="# project" other="# projects" />
                {running ? (
                  <>
                    {" · "}
                    <Plural value={running} one="# processing" other="# processing" />
                  </>
                ) : (
                  ""
                )}{" "}
                · <Plural value={stats.data.clipsDone} one="# clip ready" other="# clips ready" />
              </p>
            ) : (
              <p className="mt-1 min-h-5" />
            )}
          </div>
          {/* an empty list's one call to action is the card below (docs/UI.md) */}
          {!isEmpty && <NewProjectMenu />}
        </div>

        {!isEmpty && (
          <ListToolbar
            label={t`Search and filter projects`}
            search={<ListSearch value={search} onChange={setSearch} placeholder={t`Search project titles`} label={t`Search projects`} />}
            controls={
              <>
                <FilterMenu facets={facets} />
                <SortMenu options={sortOptions()} value={sort} onChange={setSort} defaultKey="updated" />
              </>
            }
            count={q.isPending ? <Skeleton className="h-3 w-24" /> : noun(total)}
            filters={activeFilters}
          />
        )}

        {q.error && <p className="text-err">{q.error.message}</p>}

        {noMatch && (
          <ListEmpty icon={Search} title={term ? t`No projects match “${term}”` : t`No projects match`}>
            <Trans>Try other words, or another status.</Trans>
          </ListEmpty>
        )}

        {isEmpty && (
          <div className="mx-auto mt-6 flex max-w-md flex-col items-center gap-3 rounded-[18px] border border-dashed border-line2 bg-panel px-8 py-12 text-center">
            <span className="film h-[72px] w-[42px] rounded-[8px]" />
            <h2 className="text-xl font-bold">
              <Trans>Turn your first long video into clips</Trans>
            </h2>
            <p className="text-sm leading-relaxed text-ink2">
              <Trans>Paste a YouTube link or upload a file. We’ll transcribe it, find the strongest moments and frame them for 9:16.</Trans>
            </p>
            <Link to="/new" className="btn-primary mt-2 py-2.5 text-sm no-underline">
              <Plus className="h-4 w-4" /> <Trans>New project</Trans>
            </Link>
          </div>
        )}

        {q.isPending && !q.error && (
          <SkeletonRegion label={t`Loading projects…`} className="grid grid-cols-[repeat(auto-fill,minmax(min(100%,280px),1fr))] gap-4">
            {Array.from({ length: skeletonCards }, (_, i) => (
              <CardSkeleton key={i} i={i} />
            ))}
          </SkeletonRegion>
        )}

        <div className="grid grid-cols-[repeat(auto-fill,minmax(min(100%,280px),1fr))] gap-4">
          {projects.map((p) => {
            const active = ACTIVE.has(p.status);
            const ready = p.clipsDone;
            const added = ago(p.createdAt);
            const detail =
              p.status === "failed"
                ? summarizeError(p.error ?? t`Something went wrong`, { admin: isAdmin }).summary
                : p.clipCount
                  ? plural(p.clipCount, { one: `# clip · ${ready} ready · ${added}`, other: `# clips · ${ready} ready · ${added}` })
                  : t`Added ${added}`;
            const checked = sel.includes(p.id);
            return (
              <div key={p.id} className="group relative">
                {/* over the thumbnail's corner, not in the flow: the card looks the same with or without selection */}
                <label
                  className={`absolute start-2.5 top-2.5 z-20 grid h-7 w-7 cursor-pointer place-items-center rounded-[8px] bg-black/45 backdrop-blur-sm focus-within:opacity-100 group-hover:opacity-100 pointer-coarse:opacity-100 ${selecting ? "opacity-100" : "opacity-0"}`}
                >
                  <input
                    type="checkbox"
                    checked={checked}
                    onChange={() => toggle(p.id)}
                    aria-label={t`Select ${p.title}`}
                    className="h-4 w-4 cursor-pointer accent-[var(--acc)]"
                  />
                </label>
                {/* over the thumbnail's other corner, outside the link like the checkbox: stop a project that is working */}
                {active && (
                  <button
                    type="button"
                    className="absolute end-2.5 top-2.5 z-20 inline-flex min-w-[4.5rem] items-center justify-center gap-1 rounded-[8px] bg-black/60 px-2 py-1 text-xs font-semibold text-white backdrop-blur-sm hover:bg-black/80 disabled:opacity-70"
                    disabled={stop.isPending && stop.variables?.id === p.id}
                    aria-busy={stop.isPending && stop.variables?.id === p.id}
                    title={t`Stop processing, then change settings and resume or re-run`}
                    onClick={() => void pendingToast(t`Stopping…`, stop.mutateAsync({ id: p.id }), (r) => (refreshAll(), r.message), t`Couldn’t stop`)}
                  >
                    <Pending busy={stop.isPending && stop.variables?.id === p.id}>
                      <Trans>■ Stop</Trans>
                    </Pending>
                  </button>
                )}
                <Link
                  to={`/p/${p.id}`}
                  // while something is selected a plain click adds or removes the card (a modified click still opens it)
                  onClick={(e) => {
                    if (!selecting || e.metaKey || e.ctrlKey || e.shiftKey || e.button !== 0) return;
                    e.preventDefault();
                    toggle(p.id);
                  }}
                  className={`flex flex-col overflow-hidden rounded-[16px] border bg-panel text-ink no-underline transition hover:shadow-pop ${checked ? "border-acc ring-1 ring-acc" : "border-line hover:border-line2"}`}
                >
                  <div className="film relative aspect-video">
                    {(p.sourceThumbnailUrl ?? (p.clipThumbs.length ? null : p.thumbnailUrl)) && (
                      <img
                        src={(p.sourceThumbnailUrl ?? p.thumbnailUrl)!}
                        alt=""
                        referrerPolicy="no-referrer"
                        className="absolute inset-0 h-full w-full object-cover"
                      />
                    )}
                    {p.clipThumbs.length > 0 && (
                      // the first few clips as a little fanned stack of 9:16 cards over the source thumbnail
                      <div className="absolute bottom-2 start-2 flex h-[62%] items-end">
                        {p.clipThumbs.map((src, i) => (
                          <img
                            key={src}
                            src={src}
                            alt=""
                            loading="lazy"
                            className="h-full rounded-[6px] object-cover shadow-[0_4px_12px_rgba(0,0,0,.45)] ring-2 ring-white/90 transition-transform duration-200 group-hover:translate-y-[-2px]"
                            style={{
                              aspectRatio: "9 / 16",
                              marginLeft: i ? "-14%" : 0,
                              zIndex: 10 - i,
                              transform: `rotate(${(i - (p.clipThumbs.length - 1) / 2) * 4}deg)`,
                            }}
                          />
                        ))}
                        {p.clipsDone > p.clipThumbs.length && (
                          <span className="z-10 mb-1 ms-1.5 rounded-full bg-black/70 px-1.5 py-0.5 font-mono text-[10px] text-white">
                            +{p.clipsDone - p.clipThumbs.length}
                          </span>
                        )}
                      </div>
                    )}
                    {/* intro (left) and outro (right) assets, fanned like the clips */}
                    <PosterBumperCards bumpers={p.bumpers} />
                    {p.coverage ? (
                      <CoverageBadge c={p.coverage} strip={!active} />
                    ) : p.durationSec ? (
                      <span className="absolute bottom-2 end-2 rounded-[6px] bg-black/65 px-1.5 py-0.5 font-mono text-[11px] text-white">
                        {formatTime(p.durationSec)}
                      </span>
                    ) : null}
                    {active && (
                      <div className="absolute inset-x-0 bottom-0 h-[3px] bg-black/30">
                        <div className="h-full bg-acc transition-all" style={{ width: `${Math.round((p.stageProgress ?? 0) * 100)}%` }} />
                      </div>
                    )}
                  </div>
                  <div className="flex flex-col gap-1.5 p-3.5">
                    {/* always two lines tall so every card in the row ends at the same height, whatever the title length */}
                    <h3 className="line-clamp-2 min-h-[2.75em] text-[15px] font-semibold leading-snug">{p.title}</h3>
                    <StatusText status={projectDisplayStatus(p)} />
                    <div className="truncate text-xs text-ink3">
                      <RangesCount c={p.coverage} />
                      {detail}
                    </div>
                  </div>
                </Link>
              </div>
            );
          })}
          {q.isFetchingNextPage && Array.from({ length: Math.min(remaining, PAGE) }, (_, i) => <CardSkeleton key={`next-${i}`} i={i} />)}
        </div>

        {selected.length > 0 && (
          <ProjectsBar
            selected={selected}
            total={projects.length}
            onSelectAll={() => setSel((cur) => [...new Set([...cur, ...projects.map((p) => p.id)])])}
            onClear={() => setSel([])}
            onChanged={refreshAll}
          />
        )}

        {/* fixed-height footer: the button, or the count once everything is loaded, never moves the page */}
        {projects.length > 0 && (
          <div className="flex h-[5.5rem] flex-col items-center justify-center gap-1 text-xs text-ink3">
            <ListLoadMore
              hasMore={!!q.hasNextPage}
              loading={q.isFetchingNextPage}
              busy={(q.isFetching && !q.isFetchingNextPage) || q.isPlaceholderData}
              onMore={() => void q.fetchNextPage()}
              left={Math.min(PAGE, remaining)}
            />
            <span className="tabular-nums">{showingCount(projects.length, total, word)}</span>
          </div>
        )}
      </main>
    </ScrollArea>
  );
}
