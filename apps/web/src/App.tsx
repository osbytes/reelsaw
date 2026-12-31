import { lazy, Suspense, useEffect, useRef } from "react";
import { Trans, useLingui } from "@lingui/react/macro";
import { Routes, Route, Navigate, Link, NavLink, useLocation, useNavigate, useParams, useSearchParams } from "react-router";
import * as DropdownMenu from "@radix-ui/react-dropdown-menu";
import { useQuery } from "@tanstack/react-query";
import { Moon, Sun, LogOut, LifeBuoy, Settings as SettingsIcon, ExternalLink, Sparkles, Trash2, Users, CreditCard, Server, Code2 } from "lucide-react";
import { ReportDialog } from "./components/ReportDialog";
import { DownloadOfferHost } from "./components/DownloadClipButton";
import { openReportHere } from "./lib/report";
import { useSession, signOut } from "./lib/auth";
import { isUnauthorized, useTRPC } from "./lib/trpc";
import { setTheme, useTheme } from "./lib/theme";
import { MOD, useShortcuts } from "./lib/shortcuts";
import { LoginPage, takeAfterSignIn } from "./pages/Login";
import { ResetPasswordPage } from "./pages/ResetPassword";
import { identify, initTelemetry, pageview } from "./lib/telemetry";
import { initOtel } from "./lib/otel";
import { BILLING_PATH, CHANGELOG_URL, DELETED_PARAM, DELETED_PATH, REPO_URL } from "@reelsaw/shared";
import { ProjectsPage } from "./pages/Projects";
const NewProjectPage = lazy(() => import("./pages/NewProject").then((m) => ({ default: m.NewProjectPage })));
const ProjectPage = lazy(() => import("./pages/Project").then((m) => ({ default: m.ProjectPage })));
const LibraryPage = lazy(() => import("./pages/Library").then((m) => ({ default: m.LibraryPage })));
const DeletedPage = lazy(() => import("./pages/Deleted").then((m) => ({ default: m.DeletedPage })));
const TemplatesPage = lazy(() => import("./pages/Templates").then((m) => ({ default: m.TemplatesPage })));
const TemplateEditorPage = lazy(() => import("./pages/TemplateEditor").then((m) => ({ default: m.TemplateEditorPage })));
const SettingsPage = lazy(() => import("./pages/Settings").then((m) => ({ default: m.SettingsPage })));
import { UpdateDot, UpdateMenuHint } from "./components/UpdateNotice";
import { HeaderAlerts } from "./components/HeaderAlerts";
import { PendingPage } from "./pages/Pending";
import { MustChangePasswordPage } from "./pages/MustChangePassword";
const AdminUsersPage = lazy(() => import("./pages/AdminUsers").then((m) => ({ default: m.AdminUsersPage })));
import { Segmented, Skeleton, SkeletonRegion } from "./components/ui";
import { ClipEditorSkeleton, ProjectPageSkeleton } from "./components/PageSkeletons";
import { ConsentPage } from "./pages/Consent";
import { useMe, useSystemStatus } from "./lib/account";
import { AccountLocale } from "./components/LocaleSection";
import { usePresence } from "./lib/presence";
const ClipEditorPage = lazy(() => import("./pages/ClipEditor").then((m) => ({ default: m.ClipEditorPage })));
import { ScrollArea } from "./components/scroll-area";
import { ErrorBoundary } from "./components/ErrorBoundary";
import { reloadIfNewBuild } from "./lib/stale-chunk";
import { CommandPaletteProvider, prefetchPalette, useCommandPalette } from "./components/CommandPalette";
import { UploadsProvider } from "./lib/uploads";
import { Search } from "lucide-react";
import { Toaster } from "sonner";
import { DeletedToastConfirm } from "./lib/deletedToast";

/** The "cut monogram" mark: an ExtraBold Hanken Grotesk "r" (outlined, so it never waits on the web font) sliced by a cut in the accent colour. Same drawing as public/favicon.svg. */
const MARK_R =
  "M23.69 47V24.32H30.07V30.5L29.2 30.55Q29.3 28.6 30.3 27.09Q31.3 25.57 32.82 24.71Q34.34 23.84 35.94 23.84Q37.11 23.84 38.17 24.17Q39.23 24.49 40.39 25.22L37.35 30.93Q36.87 30.61 36.06 30.38Q35.25 30.14 34.45 30.14Q33.6 30.14 32.81 30.44Q32.03 30.74 31.43 31.38Q30.83 32.01 30.48 33.01Q30.26 33.65 30.14 34.65Q30.03 35.65 30.03 37.55V47Z";

export function LogoMark({ className = "h-[26px] w-[26px]" }: { className?: string }) {
  return (
    <svg viewBox="0 0 64 64" className={`shrink-0 ${className}`} aria-hidden>
      <rect width="64" height="64" rx="16" className="fill-acc" />
      <path d={MARK_R} className="fill-acc-ink" />
      <line x1="14" y1="40" x2="50" y2="26" strokeWidth="4" className="stroke-acc" />
    </svg>
  );
}

export function Logo() {
  const { t } = useLingui();
  return (
    // the wordmark is an image of the name, so the link's name is "Reelsaw" and matches what it shows (WCAG 2.5.3)
    <Link to="/" className="flex items-center gap-2.5 text-ink no-underline">
      <span className="sr-only sm:hidden">{t`Reelsaw`}</span>
      <LogoMark />
      <span className="hidden text-[15px] font-extrabold tracking-tight sm:inline" role="img" aria-label={t`Reelsaw`}>
        {"reel"}
        <span className="mx-px font-medium text-acc-text">/</span>
        {"saw"}
      </span>
    </Link>
  );
}

export function ThemeToggle({ className = "" }: { className?: string }) {
  const [theme, toggle] = useTheme();
  const { t } = useLingui();
  return (
    <button
      className={`btn-ghost h-[34px] w-[34px] px-0 ${className}`}
      onClick={toggle}
      title={theme === "dark" ? t`Light theme` : t`Dark theme`}
      aria-label={t`Toggle theme`}
    >
      {theme === "dark" ? <Sun className="h-4 w-4" /> : <Moon className="h-4 w-4" />}
    </button>
  );
}

/**
 * Account menu, grouped: you (settings, billing, deleted), the instance (admins), the theme, help, sign out.
 * The bar keeps only nav, search and this menu, so theme and Report live here at every width (Report is also `!`).
 */
function Avatar() {
  const { data } = useSession();
  const me = useMe();
  const navigate = useNavigate();
  const [theme] = useTheme();
  const { t } = useLingui();
  const u = data?.user;
  if (!u) return null;
  const isAdmin = me.data?.role === "admin";
  const initials = (u.name || u.email)
    .split(/[\s@.]+/)
    .filter(Boolean)
    .slice(0, 2)
    .map((s) => s[0]!.toUpperCase())
    .join("");
  const sep = <DropdownMenu.Separator className="my-1.5 h-px bg-line" />;
  return (
    <DropdownMenu.Root>
      <DropdownMenu.Trigger asChild>
        <button
          className="relative grid h-[30px] w-[30px] shrink-0 place-items-center rounded-full bg-acc-soft text-xs font-bold text-acc-text"
          title={u.email}
          aria-label={t`Account`}
        >
          {initials}
          <UpdateDot />
        </button>
      </DropdownMenu.Trigger>
      <DropdownMenu.Portal>
        <DropdownMenu.Content align="end" sideOffset={8} className="menu w-64">
          <DropdownMenu.Label className="flex items-center gap-2.5 px-2.5 py-2">
            <span className="grid h-8 w-8 shrink-0 place-items-center rounded-full bg-acc-soft text-xs font-bold text-acc-text">{initials}</span>
            <span className="min-w-0">
              <span className="block truncate text-[13px] font-semibold text-ink">{u.name || u.email}</span>
              <span className="block truncate text-xs text-ink3">
                {u.email}
                {isAdmin ? (
                  <>
                    {" · "}
                    <Trans>admin</Trans>
                  </>
                ) : (
                  ""
                )}
              </span>
            </span>
          </DropdownMenu.Label>
          {sep}
          <DropdownMenu.Item className="menu-item" onSelect={() => navigate("/settings")}>
            <SettingsIcon className="h-4 w-4" /> <Trans>Settings</Trans>
          </DropdownMenu.Item>
          {me.data?.ee?.billing && (
            <DropdownMenu.Item className="menu-item" onSelect={() => navigate(BILLING_PATH)}>
              <CreditCard className="h-4 w-4" /> <Trans>Plan and billing</Trans>
            </DropdownMenu.Item>
          )}
          <DropdownMenu.Item className="menu-item" onSelect={() => navigate(DELETED_PATH)}>
            <Trash2 className="h-4 w-4" /> <Trans>Deleted</Trans>
          </DropdownMenu.Item>
          {isAdmin && (
            <>
              {sep}
              <DropdownMenu.Label className="px-2.5 pt-1 pb-0.5 text-[11px] font-semibold tracking-wide text-ink3 uppercase">
                <Trans>Instance</Trans>
              </DropdownMenu.Label>
              <DropdownMenu.Item className="menu-item" onSelect={() => navigate("/settings/system")}>
                <Server className="h-4 w-4" /> <Trans>System</Trans>
                <UpdateMenuHint />
              </DropdownMenu.Item>
              <DropdownMenu.Item className="menu-item" onSelect={() => navigate("/admin/users")}>
                <Users className="h-4 w-4" /> <Trans>Users</Trans>
                <PendingUsersHint />
              </DropdownMenu.Item>
            </>
          )}
          {sep}
          <div className="flex items-center justify-between gap-2 px-2.5 py-1">
            <span className="text-[13px] text-ink2">
              <Trans>Theme</Trans>
            </span>
            <Segmented
              size="sm"
              ariaLabel={t`Theme`}
              value={theme}
              onChange={setTheme}
              options={[
                { value: "light", label: <Sun className="h-3.5 w-3.5" aria-label={t`Light`} />, title: t`Light theme` },
                { value: "dark", label: <Moon className="h-3.5 w-3.5" aria-label={t`Dark`} />, title: t`Dark theme` },
              ]}
            />
          </div>
          {sep}
          <DropdownMenu.Item className="menu-item" onSelect={openReportHere}>
            <LifeBuoy className="h-4 w-4" /> <Trans>Report an issue…</Trans>
            <span className="menu-hint">
              <span className="kbd">!</span>
            </span>
          </DropdownMenu.Item>
          <DropdownMenu.Item className="menu-item" asChild>
            <a href={CHANGELOG_URL} target="_blank" rel="noreferrer">
              <Sparkles className="h-4 w-4" /> <Trans>What&apos;s new</Trans>
              <ExternalLink className="menu-hint h-3.5 w-auto" aria-hidden />
            </a>
          </DropdownMenu.Item>
          <DropdownMenu.Item className="menu-item" asChild>
            <a href={REPO_URL} target="_blank" rel="noreferrer">
              <Code2 className="h-4 w-4" /> <Trans>Source on GitHub</Trans>
              <ExternalLink className="menu-hint h-3.5 w-auto" aria-hidden />
            </a>
          </DropdownMenu.Item>
          {sep}
          <DropdownMenu.Item className="menu-item" onSelect={() => signOut().then(() => window.location.assign("/login"))}>
            <LogOut className="h-4 w-4" /> <Trans>Sign out</Trans>
          </DropdownMenu.Item>
        </DropdownMenu.Content>
      </DropdownMenu.Portal>
    </DropdownMenu.Root>
  );
}

/** Accounts waiting for approval (admins); the Users nav badge and the menu share this one query. */
function usePendingUsers() {
  const me = useMe();
  const trpc = useTRPC();
  return useQuery({ ...trpc.admin.users.pendingCount.queryOptions(), enabled: me.data?.role === "admin", refetchInterval: 30_000 }).data ?? 0;
}

function PendingUsersHint() {
  const n = usePendingUsers();
  const { t } = useLingui();
  return n ? (
    <span className="ms-auto rounded-full bg-warn-soft px-1.5 py-0.5 font-mono text-[11px] text-ink" title={t`Waiting for approval`}>
      {n}
    </span>
  ) : null;
}

/** Admins only: link to user management, with the number waiting for approval. Below sm it is in the account menu instead. */
function UsersLink({ nav }: { nav: (a: { isActive: boolean }) => string }) {
  const me = useMe();
  const pending = usePendingUsers();
  const { t } = useLingui();
  if (me.data?.role !== "admin") return null;
  return (
    <NavLink to="/admin/users" className={(a) => `${nav(a)} hidden sm:inline-block`}>
      <Trans>Users</Trans>
      {pending ? (
        <span className="ms-1.5 rounded-full bg-warn-soft px-1.5 py-0.5 font-mono text-[11px] text-ink" title={t`Waiting for approval`}>
          {pending}
        </span>
      ) : null}
    </NavLink>
  );
}

function SearchButton() {
  const open = useCommandPalette();
  const mod = /Mac|iPhone|iPad/.test(navigator.platform) ? "⌘" : "Ctrl ";
  return (
    <button
      onClick={() => open()}
      onPointerEnter={prefetchPalette}
      onFocus={prefetchPalette}
      className="flex h-[34px] min-w-[38px] shrink-[9999] items-center gap-2 overflow-hidden rounded-[10px] border border-line bg-sunk px-2.5 text-[13px] text-ink3 hover:text-ink sm:w-[240px]"
      // the name is the visible text (WCAG 2.5.3; on phones, where it is hidden, an sr-only one); the shortcut is
      // announced through aria-keyshortcuts
      aria-keyshortcuts={mod === "⌘" ? "Meta+K" : "Control+K"}
    >
      <Search className="h-4 w-4 shrink-0" aria-hidden />
      <span className="sr-only sm:hidden">
        <Trans>Search</Trans>
      </span>
      <span className="hidden min-w-0 flex-1 truncate text-start text-ink2 sm:inline">
        <Trans>Search or paste a link…</Trans>
      </span>
      <span className="kbd hidden shrink-0 text-ink2 opacity-100 sm:inline-grid" aria-hidden>
        {mod}K
      </span>
    </button>
  );
}

export function TopBar() {
  const nav = ({ isActive }: { isActive: boolean }) =>
    `rounded-[9px] px-2.5 py-[7px] whitespace-nowrap no-underline sm:px-3 ${isActive ? "bg-sunk font-semibold text-ink" : "text-ink2 hover:text-ink"}`;
  const loc = useLocation();
  const links = useRef<HTMLElement>(null);
  const inProjects = loc.pathname === "/" || loc.pathname.startsWith("/p/") || loc.pathname === "/new";
  const section = inProjects ? "/" : `/${loc.pathname.split("/")[1]}`;
  // bring the page's own link into view when the strip is scrolled
  useEffect(() => {
    const link = [...(links.current?.querySelectorAll("a") ?? [])].find((a) => a.pathname === section || a.pathname.startsWith(`${section}/`));
    link?.scrollIntoView({ block: "nearest", inline: "nearest" });
  }, [section]);
  return (
    <header className="flex h-14 shrink-0 items-center gap-2 border-b border-line bg-panel px-3 sm:gap-5 sm:px-5">
      <Logo />
      {/* short of room (an alert chip, a long language), search shrinks to its icon and then the links scroll
          sideways, so the account menu stays on screen */}
      <ScrollArea fadeEdges className="-mx-1 min-w-0">
        <nav ref={links} className="flex w-max gap-0.5 p-1 sm:gap-1">
          <NavLink to="/" className={() => nav({ isActive: inProjects })}>
            <Trans>Projects</Trans>
          </NavLink>
          <NavLink to="/library" className={nav}>
            <Trans>Library</Trans>
          </NavLink>
          <NavLink to="/templates" className={nav}>
            <Trans>Templates</Trans>
          </NavLink>
          <UsersLink nav={nav} />
        </nav>
      </ScrollArea>
      <div className="flex-1" />
      <AccountLocale />
      <HeaderAlerts />
      <SearchButton />
      <Avatar />
    </header>
  );
}

/** Pages own their scrolling (ScrollArea) so the workspace can split into independent panes.
 *  h-dvh tracks the visible viewport, so a bottom bar stays on screen while the mobile URL bar is showing. */
function Shell({ children, fallback = <PageFallback /> }: { children: React.ReactNode; fallback?: React.ReactNode }) {
  return (
    <div className="flex h-dvh flex-col overflow-hidden">
      <TopBar />
      <div className="flex min-h-0 flex-1 flex-col">
        <ErrorBoundary>
          <Suspense fallback={fallback}>{children}</Suspense>
        </ErrorBoundary>
      </div>
    </div>
  );
}

/**
 * What shows while a page's code loads (the bar stays; only the content area is a skeleton). A page with its own
 * skeleton passes it to Protected as `fallback`, so loading shows one skeleton, not this one and then that.
 */
function PageFallback() {
  const { t } = useLingui();
  return (
    <SkeletonRegion label={t`Loading…`} className="mx-auto flex w-full max-w-[1180px] flex-col gap-6 px-4 py-7 sm:px-6">
      <Skeleton className="h-8 w-48" />
      <Skeleton className="h-40 w-full rounded-[16px]" />
    </SkeletonRegion>
  );
}

/** What shows while the session and account load: a bar and a few content blocks, no "Loading…" text. */
function AppSkeleton() {
  const { t } = useLingui();
  return (
    <SkeletonRegion label={t`Loading…`} className="flex h-dvh flex-col overflow-hidden">
      <div className="flex h-14 shrink-0 items-center gap-3 border-b border-line px-4 sm:px-6">
        <Skeleton className="h-6 w-28" />
        <Skeleton className="ms-auto h-8 w-8 rounded-full" />
      </div>
      <div className="mx-auto flex w-full max-w-[1180px] flex-col gap-6 px-4 py-7 sm:px-6">
        <Skeleton className="h-8 w-48" />
        <div className="grid grid-cols-[repeat(auto-fill,minmax(min(100%,280px),1fr))] gap-4">
          {[0, 1, 2].map((i) => (
            <Skeleton key={i} className="aspect-video rounded-[16px]" />
          ))}
        </div>
      </div>
    </SkeletonRegion>
  );
}

/** The account could not load (server down, or something else on its address): say so and offer a retry, nothing else. */
function AccountLoadFailed({ message, onRetry }: { message: string; onRetry: () => void }) {
  return (
    <div className="flex min-h-dvh items-start justify-center px-5 py-16">
      <div role="alert" className="flex w-full max-w-[460px] flex-col items-center gap-3 text-center">
        <span className="font-mono text-2xl leading-8 text-ink3" aria-hidden>
          ▲
        </span>
        <b className="text-lg">
          <Trans>Couldn’t load your account</Trans>
        </b>
        <p className="text-[13px] leading-relaxed text-ink2">{message}</p>
        <button className="btn-primary mt-1 py-2" type="button" onClick={onRetry}>
          <Trans>Try again</Trans>
        </button>
      </div>
    </div>
  );
}

function Protected({ children, bare, admin, fallback }: { children: React.ReactNode; bare?: boolean; admin?: boolean; fallback?: React.ReactNode }) {
  const { data, isPending } = useSession();
  const me = useMe(!!data);
  // a visible tab in use marks the account present, so what finishes now is not mailed as "while you were away"
  usePresence(!!data && !!me.data && !me.data.blocked);
  if (isPending || (data && me.isPending)) return <AppSkeleton />;
  // A failed account load stops here. Falling through to the shell remounts useMe() below it, the refetch flips `me`
  // back to pending, the skeleton unmounts the shell, the refetch fails: a request loop dozens of times a second.
  // UNAUTHORIZED is the session ending: the query cache's onError refetches the session and the redirect follows.
  if (data && me.isError)
    return isUnauthorized(me.error) ? <AppSkeleton /> : <AccountLoadFailed message={me.error.message} onRetry={() => void me.refetch()} />;
  if (!data) {
    const error = new URLSearchParams(window.location.search).get("error");
    return <Navigate to={error ? `/login${window.location.search}` : "/login"} replace />;
  }
  // waiting for approval or suspended: one page, nothing else (the server refuses everything anyway)
  if (me.data?.blocked) return <PendingPage />;
  // operator set a temporary password: they must pick theirs before the shell (not a dismissible dialog)
  if (me.data?.mustChangePassword) return <MustChangePasswordPage />;
  if (admin && me.data?.role !== "admin") return <Navigate to="/" replace />;
  // a plan picked on the website before sign-up (Login.tsx); an email verification link lands here, not on the login page
  const after = takeAfterSignIn();
  if (after && after !== window.location.pathname + window.location.search) return <Navigate to={after} replace />;
  // the editor hides the global bar so the timeline gets the room
  if (bare)
    return (
      <div className="flex h-dvh flex-col overflow-hidden">
        <ErrorBoundary>
          <Suspense fallback={fallback ?? <ClipEditorSkeleton />}>{children}</Suspense>
        </ErrorBoundary>
      </div>
    );
  return <Shell fallback={fallback}>{children}</Shell>;
}

/** The one toast host (sonner), themed with the app tokens so light and dark follow lib/theme.ts. Narrow screens get sonner's full-width bottom layout. */
function AppToaster() {
  const [theme] = useTheme();
  return (
    <Toaster
      theme={theme}
      position="bottom-right"
      richColors={false}
      offset={16}
      mobileOffset={12}
      toastOptions={{
        classNames: {
          toast: "!rounded-[14px] !border !border-line !bg-panel !text-ink !shadow-pop !text-[13px] !font-semibold",
          title: "!text-ink",
          description: "!text-ink2",
          error: "!border-err",
        },
      }}
    />
  );
}

/** Sentry / PostHog / OTEL in the browser when the server hands out keys (lib/telemetry.ts, lib/otel.ts). */
function TelemetryBridge() {
  const status = useSystemStatus();
  const { data: session } = useSession();
  const me = useMe(!!session);
  const loc = useLocation();
  const t = status.data?.telemetry;
  const otel = status.data?.otel;
  useEffect(() => {
    if (t) void initTelemetry(t);
  }, [t]);
  useEffect(() => {
    if (otel) void initOtel(otel);
  }, [otel]);
  useEffect(() => {
    if (!session) identify(null);
    else if (me.data) identify({ id: me.data.id, role: me.data.role });
  }, [session, me.data]);
  useEffect(() => {
    pageview(loc.pathname);
  }, [loc.pathname]);
  return null;
}

/** A fresh page per project: ⌘K from one project to another must not carry dialogs, run logs or timers across. */
function KeyedProjectPage() {
  const { id } = useParams();
  return <ProjectPage key={id} />;
}

/** After a deploy, the first route change loads the new build instead of asking for chunks that are gone. */
function NewBuildOnNavigate() {
  const loc = useLocation();
  useEffect(() => {
    reloadIfNewBuild();
  }, [loc.pathname]);
  return null;
}

/** `/?deleted=1` used to scroll to the Projects footer; that list now lives at /deleted. */
function HomePage() {
  const [search] = useSearchParams();
  if (search.get(DELETED_PARAM) === "1") return <Navigate to={DELETED_PATH} replace />;
  return <ProjectsPage />;
}

export function App() {
  const { t } = useLingui();
  useShortcuts(t`Everywhere`, [
    [t`Search, jump or run an action`, `${MOD}K`],
    [t`Report an issue`, "!"],
    [t`Show this list`, "?"],
  ]);
  return (
    <>
      <TelemetryBridge />
      <NewBuildOnNavigate />
      <UploadsProvider>
        <CommandPaletteProvider>
          <Routes>
            <Route path="/login" element={<LoginPage />} />
            <Route path="/signup" element={<LoginPage signup />} />
            <Route path="/reset-password" element={<ResetPasswordPage />} />
            <Route path="/consent" element={<ConsentPage />} />
            <Route
              path="/"
              element={
                <Protected>
                  <HomePage />
                </Protected>
              }
            />
            <Route
              path={DELETED_PATH}
              element={
                <Protected>
                  <DeletedPage />
                </Protected>
              }
            />
            <Route
              path="/new"
              element={
                <Protected>
                  <NewProjectPage />
                </Protected>
              }
            />
            <Route
              path="/library"
              element={
                <Protected>
                  <LibraryPage />
                </Protected>
              }
            />
            <Route
              path="/templates"
              element={
                <Protected>
                  <TemplatesPage />
                </Protected>
              }
            />
            <Route
              path="/templates/:id"
              element={
                <Protected bare>
                  <TemplateEditorPage />
                </Protected>
              }
            />
            <Route
              path="/settings"
              element={
                <Protected>
                  <SettingsPage />
                </Protected>
              }
            />
            <Route
              path={BILLING_PATH}
              element={
                <Protected>
                  <SettingsPage />
                </Protected>
              }
            />
            <Route
              path="/settings/system"
              element={
                <Protected admin>
                  <SettingsPage />
                </Protected>
              }
            />
            <Route
              path="/admin/users"
              element={
                <Protected admin>
                  <AdminUsersPage />
                </Protected>
              }
            />
            <Route
              path="/p/:id"
              element={
                <Protected fallback={<ProjectPageSkeleton compact={window.innerWidth < 900} width={window.innerWidth} />}>
                  <KeyedProjectPage />
                </Protected>
              }
            />
            <Route
              path="/p/:id/clips/:clipId"
              element={
                <Protected bare>
                  <ClipEditorPage />
                </Protected>
              }
            />
            <Route path="*" element={<Navigate to="/" replace />} />
          </Routes>
          <ReportDialog />
          <DownloadOfferHost />
          <AppToaster />
          <DeletedToastConfirm />
        </CommandPaletteProvider>
      </UploadsProvider>
    </>
  );
}
