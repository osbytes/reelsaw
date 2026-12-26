/**
 * MCP server (Model Context Protocol): lets an agent (Claude Code, Claude Desktop, Cursor, …)
 * drive Reelsaw over `POST /api/mcp` with an API key. Tools are thin wrappers over the tRPC
 * procedures, called through `appRouter.createCaller`, so ownership checks, validation and the
 * unit-of-work rules are the same as for the web app. One stateless server per request: there is
 * no session to keep, the database holds all state. Clients on the 2026-07-28 protocol (a
 * per-request envelope, no `initialize`) and on the 2025 revisions (2024-10-07 … 2025-11-25,
 * served statelessly, so GET/DELETE answer 405) are both served by the SDK's `createMcpHandler`.
 */
import { McpServer, createMcpHandler } from "@modelcontextprotocol/server";
import type { Context as HonoContext } from "hono";
import { TRPCError } from "@trpc/server";
import { QuotaError, trackQuotaRefusal } from "./quota.js";
import { and, inArray } from "drizzle-orm";
import { defaultStyle, resolveFraming, resolveStyle, sameFixes } from "@reelsaw/shared";
import { msg, plural } from "@lingui/core/runtime-macro";
import { exportPlan } from "./export.js";
import { readClip } from "./clips/service.js";
import type { Services } from "./services.js";
import type { AuthUser, Requester } from "./auth.js";
import { appRouter } from "./trpc/router.js";
import type { Context } from "./trpc/context.js";
import { schema } from "./db/index.js";
import { resolveRequestId, type AppEnv } from "./request-log.js";
import { assetMap, clipBumpersCall, effectiveBumpers, projectBumpersCall } from "./library/service.js";
import { assetVisibleTo } from "./library/visible.js";
import type { TranscriptFlag } from "@reelsaw/shared";
import { INSTRUCTIONS, TOOLS, argSummary, fail, text } from "./mcp-tools.js";
import { AppError, scopeAccount, t as tr } from "./i18n.js";

import { listReleasesResult } from "./releases.js";
import { framingOfClip, restorableFor } from "./projects/service.js";
import { fetchSubtitleText } from "./transcript-files.js";
import { reportCapabilities } from "./report/capabilities.js";
import { touchLastActive } from "./presence.js";
import { linkSummary } from "./media-links/service.js";

/** The product token of a User-Agent, lower-cased and bounded: a name for analytics, never the full header. */
export function mcpClientName(ua: string | null): string {
  return /^[A-Za-z][\w.-]{0,39}/.exec(ua ?? "")?.[0]?.toLowerCase() ?? "unknown";
}

function mmss(s: number) {
  const m = Math.floor(s / 60);
  return `${m}:${String(Math.floor(s - m * 60)).padStart(2, "0")}`;
}

/** The way past a link whose video could not be fetched (`failure.uploadInstead`): the same video as a file. */
function uploadInsteadHint(): string {
  return tr(msg`The link's video could not be downloaded. Get the video file, POST it to /api/upload, then create_project with the uploadId it returns.`);
}

/** What to do about a failed project, when it is known; the reason itself is in `error`. */
function failureHint(failure: { cause: string; uploadInstead: boolean } | null): { hint?: string } {
  if (failure?.uploadInstead) return { hint: uploadInsteadHint() };
  if (failure?.cause === "input")
    return {
      hint: tr(
        msg`retry_project would fail the same way: this video, with these settings, cannot give clips. Use create_project with another video or other settings.`,
      ),
    };
  return {};
}

/** The follow-up for a settings change that re-renders: `skipped` clips were still preparing or rendering and finish with the old settings. */
function rerenderHint(rerendered: number, skipped: number): string {
  const base = rerendered
    ? tr(msg`Re-rendering ${plural({ rerendered }, { one: "# clip", other: "# clips" })}; follow with wait_for_project.`)
    : tr(msg`No finished clips to re-render; the next render uses it.`);
  return skipped
    ? `${base} ${tr(
        msg`${plural(
          { skipped },
          {
            one: "# clip were still preparing or rendering and finish with the old setting; call rerender_clips for them once they are done.",
            other: "# clips were still preparing or rendering and finish with the old setting; call rerender_clips for them once they are done.",
          },
        )}`,
      )}`.trim()
    : base;
}

export function createMcpServer(
  svc: Services,
  user: AuthUser,
  access: Pick<Requester, "via" | "canAdminister">,
  req: Request,
  requestId = resolveRequestId(req.headers.get("x-request-id")),
): McpServer {
  const log = svc.log.child({ module: "mcp", userId: user.id, requestId });
  const ctx: Context = {
    svc,
    who: { user, via: access.via, canAdminister: access.canAdminister, session: null, blocked: null },
    req,
    requestId,
    log,
    surface: "mcp",
  };
  const api = appRouter.createCaller(ctx);
  const db = svc.database.db;
  const abs = (p: string | null) => (p ? new URL(p, svc.config.APP_URL).toString() : null);
  const server = new McpServer({ name: "reelsaw", version: svc.config.REELSAW_VERSION }, { instructions: INSTRUCTIONS });
  // the client's product name from its User-Agent ("claude-code/2.1 …" → "claude-code"); stateless requests carry no clientInfo
  const client = mcpClientName(req.headers.get("user-agent"));
  // every tool call is logged the same way: one info line (tool, ms, outcome), the argument ids at debug
  const register = server.registerTool.bind(server) as unknown as (name: string, config: unknown, cb: (...a: unknown[]) => unknown) => unknown;
  (server as unknown as { registerTool: typeof register }).registerTool = (name, config, cb) =>
    register(name, config, async (...a: unknown[]) => {
      const tlog = log.child({ tool: name });
      tlog.debug({ args: argSummary(a[0]) }, "mcp tool call");
      const res = (await cb(...a)) as { isError?: boolean; content?: Array<{ text?: string }> };
      const code = res?.isError ? /^([A-Z_]{4,}):/.exec(res.content?.[0]?.text ?? "")?.[1] : undefined;
      tlog[res?.isError ? "warn" : "info"]({ ok: !res?.isError, ...(res?.isError ? { code: code ?? "ERROR" } : {}) }, "mcp tool");
      // which tools agents use and which fail, by client; never the arguments or the result
      svc.telemetry.capture("mcp.tool_called", user.id, {
        tool: name,
        ok: !res?.isError,
        ...(res?.isError ? { code: code ?? "ERROR" } : {}),
        client,
        auth: access.via,
      });
      return res;
    });

  /** Run a tool body; tRPC errors become tool errors the model can read instead of protocol failures. */
  const run = async (fn: () => Promise<unknown>) => {
    try {
      return text(await fn());
    } catch (err) {
      if (err instanceof QuotaError) {
        trackQuotaRefusal(svc.telemetry, user.id, err, "mcp");
        return fail(`${err.code}: ${err.message}${err.quota ? `\n${JSON.stringify({ quota: err.quota })}` : ""}`);
      }
      if (err instanceof TRPCError) return fail(`${err.code}: ${err.message}`);
      log.error({ err }, "mcp tool failed");
      return fail(err instanceof Error ? err.message : String(err));
    }
  };

  const projectSummary = (p: Awaited<ReturnType<typeof api.projects.list>>["items"][number]) => ({
    id: p.id,
    title: p.title,
    status: p.status,
    stage: p.stage,
    stageProgress: p.stageProgress,
    stageDetail: p.stageDetail,
    error: p.error,
    failure: p.failure,
    sourceUrl: p.sourceUrl,
    durationSec: p.durationSec,
    clips: `${p.clipsDone}/${p.clipCount} rendered`,
    // only part of the video is processed: how much, and how many ranges were chosen (get_project has them)
    ...(p.coverage ? { processed: { seconds: Math.round(p.coverage.sec), ranges: p.coverage.ranges } } : {}),
    createdAt: p.createdAt,
    ...(p.deletedAt ? { deletedAt: p.deletedAt, storedBytes: p.storedBytes, purgeAt: p.purgeAt } : {}),
    url: abs(`/p/${p.id}`),
  });
  const clipSummary = (c: Omit<Awaited<ReturnType<typeof api.projects.get>>["clips"][number], "ref"> & { ref?: string | null }) => ({
    id: c.id,
    index: c.index,
    title: c.title,
    hook: c.hook,
    startSec: c.startSec,
    endSec: c.endSec,
    durationSec: Number((c.endSec - c.startSec).toFixed(1)),
    score: c.score,
    status: c.status,
    error: c.error,
    layout: c.layout,
    // the project range it came from and your ref for it (create_project ranges); null without ranges
    rangeId: c.rangeId,
    ref: c.ref ?? null,
    videoUrl: abs(c.videoUrl),
    thumbnailUrl: abs(c.thumbnailUrl),
  });

  const flagView = (f: TranscriptFlag) => ({
    id: f.id,
    kind: f.kind,
    subkind: f.subkind ?? null,
    status: f.status,
    start: f.start,
    end: f.end,
    heard: f.heard,
    suggested: f.suggested,
    replacement: f.replacement ?? null,
    confidence: f.confidence,
  });

  /** Names and lengths of the assets these ids name (own uploads, removed ones still in use, or instance-shared rows). */
  const assetsByIds = async (ids: Array<string | null | undefined>) => {
    const want = [...new Set(ids.filter((id): id is string => !!id))];
    if (!want.length) return assetMap([]);
    const rows = await db
      .select({ id: schema.assets.id, name: schema.assets.name, kind: schema.assets.kind, durationSec: schema.assets.durationSec })
      .from(schema.assets)
      .where(and(inArray(schema.assets.id, want), assetVisibleTo(user.id)));
    return assetMap(rows);
  };

  server.registerTool("list_projects", TOOLS.list_projects, (input) =>
    run(async () => {
      const page = await api.projects.list(input);
      return { projects: page.items.map(projectSummary), total: page.total, nextCursor: page.nextCursor };
    }),
  );

  server.registerTool("get_project", TOOLS.get_project, ({ id }) =>
    run(async () => {
      const p = await api.projects.get({ id });
      const { clips, transcript, ...rest } = p;
      const assets = await assetsByIds([p.settings.introAssetId, p.settings.outroAssetId, ...clips.flatMap((c) => [c.bumpers?.intro, c.bumpers?.outro])]);
      return {
        ...rest,
        bumpers: effectiveBumpers(p.settings, {}, assets),
        url: abs(`/p/${p.id}`),
        sourceVideoUrl: abs(p.sourceVideoUrl),
        exportZipUrl: abs(`/api/projects/${p.id}/export.zip`),
        transcript,
        clips: clips.map((c) => ({ ...clipSummary(c), bumpers: effectiveBumpers(p.settings, c, assets) })),
        ...failureHint(p.failure),
      };
    }),
  );

  server.registerTool("check_source", TOOLS.check_source, ({ sourceUrl, durationSec, ranges }) =>
    run(() => api.projects.checkSource({ sourceUrl, durationSec, ranges })),
  );

  server.registerTool(
    "create_project",
    TOOLS.create_project,
    ({ sourceUrl, uploadId, title, metadata, settings, introAssetId, outroAssetId, introSec, outroSec, clear, ranges, rangesFrom }) =>
      run(async () => {
        // the bumper fields are project settings: omitted = snapshot your defaults, null = none, id = that asset (must be yours and not removed, else NOT_FOUND)
        const merged = {
          ...settings,
          ...(introAssetId !== undefined ? { introAssetId } : {}),
          ...(outroAssetId !== undefined ? { outroAssetId } : {}),
          ...(introSec !== undefined ? { introSec } : {}),
          ...(outroSec !== undefined ? { outroSec } : {}),
        };
        return {
          ...(await api.projects.create({
            sourceUrl,
            uploadId,
            title,
            metadata,
            settings: Object.keys(merged).length ? merged : undefined,
            clear,
            ranges,
            rangesFrom,
          })),
          next: "wait_for_project",
        };
      }),
  );

  server.registerTool("update_project", TOOLS.update_project, ({ id, title, settings, clear, metadata, keep }) =>
    run(() => api.projects.update({ id, title, settings, clear, metadata, keep })),
  );

  server.registerTool("wait_for_project", TOOLS.wait_for_project, ({ id, timeoutSeconds }, mcpCtx) =>
    run(async () => {
      const deadline = Date.now() + timeoutSeconds * 1000;
      for (;;) {
        const p = await api.projects.get({ id });
        const finished = p.status === "done" || p.status === "failed";
        const timedOut = Date.now() >= deadline;
        if (finished || timedOut || mcpCtx.mcpReq.signal.aborted) {
          return {
            id: p.id,
            status: p.status,
            stage: p.stage,
            stageProgress: p.stageProgress,
            stageDetail: p.stageDetail,
            error: p.error,
            failure: p.failure,
            clips: p.clips.map((c) => ({ id: c.id, title: c.title, status: c.status })),
            ...(finished ? {} : { hint: tr(msg`Still running. Call wait_for_project again.`) }),
            ...failureHint(p.failure),
          };
        }
        await new Promise((r) => setTimeout(r, 2000));
      }
    }),
  );

  server.registerTool("get_transcript", TOOLS.get_transcript, ({ id, fromSec, toSec, maxChars }) =>
    run(async () => {
      const p = await api.projects.get({ id });
      const t = await api.transcripts.get({ projectId: id });
      if (!t) return `No transcript yet (project status: ${p.status}).`;
      const segs = t.segments.filter((s) => (fromSec === undefined || s.end >= fromSec) && (toSec === undefined || s.start <= toSec));
      let out = `# ${p.title} (${t.language ?? "?"}, ${p.durationSec ? mmss(p.durationSec) : "?"})\n`;
      let truncated = false;
      for (const s of segs) {
        const line = `[${mmss(s.start)}] ${s.text}\n`;
        if (out.length + line.length > maxChars) {
          truncated = true;
          out += `\n… truncated at ${mmss(s.start)}; call again with fromSec=${Math.floor(s.start)}.`;
          break;
        }
        out += line;
      }
      return truncated || segs.length ? out : out + "(empty)";
    }),
  );

  server.registerTool("get_clip_captions", TOOLS.get_clip_captions, ({ id, format, words }) =>
    run(async () => (await api.clips.captions({ id, format, words })).text),
  );

  server.registerTool("get_project_transcript_file", TOOLS.get_project_transcript_file, ({ id, format, words }) =>
    run(async () => (await api.projects.transcriptFile({ id, format, words })).text),
  );

  server.registerTool("import_transcript", TOOLS.import_transcript, ({ id, text: body, uploadId, url, format, language }) =>
    run(async () => {
      if ([body, uploadId, url].filter((v) => v !== undefined).length !== 1)
        throw new AppError("BAD_REQUEST", msg({ id: "mcp.import_transcript.one_source", message: "Give exactly one of text, uploadId or url" }));
      // a link is fetched here (public addresses only) and passed on as text, so the procedure has one input path
      return api.projects.importTranscript({ id, text: url ? await fetchSubtitleText(url) : body, uploadId, format, language });
    }),
  );

  server.registerTool("search_clips", TOOLS.search_clips, ({ q, limit }) =>
    run(async () => {
      const r = await api.search({ q, limit });
      return {
        projects: r.projects.map((p) => ({
          id: p.id,
          title: p.title,
          status: p.status,
          clips: `${p.clipsDone}/${p.clipCount} rendered`,
          updatedAt: p.updatedAt,
          url: abs(`/p/${p.id}`),
        })),
        clips: r.clips.map((c) => ({
          id: c.id,
          projectId: c.projectId,
          project: c.projectTitle,
          title: c.title,
          hook: c.hook,
          caption: c.caption,
          status: c.status,
          startSec: c.startSec,
          endSec: c.endSec,
          videoUrl: abs(c.videoUrl),
          editorUrl: abs(`/p/${c.projectId}/clips/${c.id}`),
        })),
        ...(r.truncated ? { truncated: true, hint: tr(msg`More matched than shown; use a more specific query.`) } : {}),
      };
    }),
  );

  server.registerTool("get_project_events", TOOLS.get_project_events, ({ id, limit }) =>
    run(async () => {
      // the same read as the Activity panel (projects.eventsPage): no progress ticks, newest first here
      const page = await api.projects.eventsPage({ id, limit });
      return page.events.reverse().map((e) => ({ at: e.createdAt, type: e.type, ...e.payload }));
    }),
  );

  server.registerTool("get_clip", TOOLS.get_clip, ({ id }) =>
    run(async () => {
      // owner-scoped lookup first: someone else's clip is "not found", exactly like a missing one
      const found = await readClip(db, { id: user.id, admin: false }, id);
      const p = await api.projects.get({ id: found.projectId });
      const clip = p.clips.find((x) => x.id === id);
      if (!clip)
        throw new AppError(
          "NOT_FOUND",
          msg({
            id: "mcp.get_clip.gone",
            message: msg`This clip was deleted or replaced by a re-analyze. restore_clip brings it back (possible ${{ window: restorableFor(svc) }} after that).`,
          }),
        );
      const ownStyle = clip.style && Object.keys(clip.style).length ? clip.style : null;
      const effectiveStyle = resolveStyle(p.settings, clip.style);
      const projectStyle = resolveStyle(p.settings);
      const framing = resolveFraming(clip, p.settings);
      return {
        ...clip,
        bumpers: {
          own: clip.bumpers,
          effective: effectiveBumpers(
            p.settings,
            clip,
            await assetsByIds([p.settings.introAssetId, p.settings.outroAssetId, clip.bumpers?.intro, clip.bumpers?.outro]),
          ),
        },
        // what the next render uses, and whether the clip, the project or the built-in default decides it
        style: {
          own: ownStyle,
          effective: effectiveStyle,
          from: ownStyle ? "clip" : JSON.stringify(projectStyle) !== JSON.stringify(defaultStyle) ? "project" : "default",
        },
        // punch-in zooms: whether the next render zooms and how far (style), and the zooms the last render burned in
        punchIns: {
          on: effectiveStyle.punchIn,
          scale: effectiveStyle.punchInScale,
          lastRender: clip.diagnostics?.punchIns ?? [],
        },
        framing: {
          own: { layoutOverride: clip.layoutOverride, layoutSections: clip.layoutSections },
          effective: { mode: framing.mode, adjust: framing.adjust ?? null, sections: framing.sections },
          from: framing.from,
        },
        videoUrl: abs(clip.videoUrl),
        thumbnailUrl: abs(clip.thumbnailUrl),
        editorUrl: abs(`/p/${p.id}/clips/${clip.id}`),
        // where it was posted (post_clip), newest first
        posts: (await api.social.clipPosts({ clipIds: [clip.id] })).map((x) => ({
          id: x.id,
          platform: x.platform,
          account: x.account,
          status: x.status,
          scheduledAt: x.scheduledAt,
          url: x.url,
          error: x.error,
          uncertain: x.uncertain,
        })),
      };
    }),
  );

  server.registerTool("update_clip", TOOLS.update_clip, (input) =>
    run(async () => {
      const { changed, needsRerender, rerendered, ...clip } = await api.clips.update(input);
      const hint = !changed.length
        ? "Nothing changed."
        : !needsRerender
          ? "Saved. Nothing burned into the video changed, so no re-render was needed."
          : rerendered
            ? "Saved. Re-rendering in the background (about a minute); poll get_clip until status is done."
            : "Saved, but the video still shows the old version. rerender_clip applies it.";
      return { ...clipSummary(clip), changed, needsRerender, rerendered, hint };
    }),
  );

  server.registerTool("create_clip", TOOLS.create_clip, (input) =>
    run(async () => {
      const { queued, ...clip } = await api.clips.create(input);
      return {
        ...clipSummary(clip),
        queued,
        hint: tr(msg`Created. It gets its title and renders in the background (about a minute); poll get_clip until status is done.`),
      };
    }),
  );

  server.registerTool("delete_clip", TOOLS.delete_clip, ({ id }) =>
    run(async () => {
      const r = await api.clips.delete({ id });
      return { ...r, renderQueued: false };
    }),
  );

  server.registerTool("delete_clips", TOOLS.delete_clips, (input) =>
    run(async () => {
      const r = await api.clips.deleteMany(input);
      return { ...r, renderQueued: false };
    }),
  );

  server.registerTool("rerender_clip", TOOLS.rerender_clip, ({ id }) =>
    run(async () => {
      const r = await api.clips.rerender({ id });
      return {
        ...r,
        hint:
          r.step === "prepare"
            ? tr(msg`This clip never got its AI title, so it is prepared first and renders after. Poll get_clip.`)
            : tr(msg`Queued. The new video replaces the old when done; poll get_clip.`),
      };
    }),
  );

  server.registerTool("rerender_clips", TOOLS.rerender_clips, (input) =>
    run(async () => {
      const r = await api.clips.rerenderMany(input);
      return {
        ...r,
        ...(r.skipped
          ? {
              hint: tr(
                msg`${plural(
                  { skipped: r.skipped },
                  {
                    one: "# clip were skipped because they are still rendering or were never prepared (rerender_clip handles those one at a time).",
                    other: "# clips were skipped because they are still rendering or were never prepared (rerender_clip handles those one at a time).",
                  },
                )}`,
              ),
            }
          : {}),
      };
    }),
  );

  server.registerTool("get_media_links", TOOLS.get_media_links, ({ projectId, clipIds, kinds, export: zip, ttlDays, label }) =>
    run(async () => {
      const project = await api.projects.get({ id: projectId });
      const want = clipIds?.length ? new Set(clipIds) : null;
      const picked = project.clips.filter((c) => !want || want.has(c.id));
      const unknown = clipIds?.filter((x) => !project.clips.some((c) => c.id === x)) ?? [];
      if (unknown.length)
        throw new AppError(
          "NOT_FOUND",
          msg({ id: "mcp.clips.not_of_project", message: msg`Not clips of this project: ${{ ids: unknown.join(", ") }}. get_project lists its clips.` }),
        );
      const clips = [];
      for (const c of picked) {
        if (c.status !== "done") {
          if (want) clips.push({ clipId: c.id, title: c.title, notReady: `Not rendered (${c.status}); wait for it, then ask again.` });
          continue;
        }
        const links: Record<string, { linkId: string; url: string; expiresAt: Date | null }> = {};
        for (const kind of kinds?.length ? kinds : (["clip"] as const)) {
          try {
            const l = await api.mediaLinks.get({ kind, clipId: c.id, ttlDays, label });
            links[kind] = { linkId: l.id, url: l.url, expiresAt: l.expiresAt };
          } catch (err) {
            if (!(err instanceof TRPCError) || err.code !== "CONFLICT") throw err;
          }
        }
        clips.push({ clipId: c.id, title: c.title, links });
      }
      const exportLink = zip ? await api.mediaLinks.get({ kind: "export", projectId, clipIds, ttlDays, label }) : null;
      return {
        clips,
        ...(exportLink ? { export: { linkId: exportLink.id, url: exportLink.url, expiresAt: exportLink.expiresAt } } : {}),
        hint: tr(msg`Anyone with a link can download the file until it expires; revoke_media_link turns it off.`),
      };
    }),
  );

  server.registerTool("list_media_links", TOOLS.list_media_links, (input) =>
    run(async () => {
      const page = await api.mediaLinks.list(input);
      return { items: page.items.map((v) => linkSummary(v, true)), nextCursor: page.nextCursor, total: page.total };
    }),
  );

  server.registerTool("revoke_media_link", TOOLS.revoke_media_link, ({ linkId, clipId, projectId, all }) =>
    run(async () => {
      const given = [linkId, clipId, projectId, all].filter((v) => v !== undefined).length;
      if (given !== 1)
        throw new AppError(
          "BAD_REQUEST",
          msg({ id: "mcp.revoke_media_link.one_target", message: "Give exactly one of linkId, clipId, projectId or all: true" }),
        );
      return api.mediaLinks.revoke(linkId ? { linkId } : clipId ? { clipId } : projectId ? { projectId } : { all: true });
    }),
  );

  server.registerTool("clear_media_links", TOOLS.clear_media_links, () => run(() => api.mediaLinks.clear()));

  server.registerTool("post_clip", TOOLS.post_clip, (input) =>
    run(async () => {
      const need = <T>(v: T | undefined, field: string): T => {
        if (v === undefined)
          throw new AppError("BAD_REQUEST", msg({ id: "mcp.post_clip.missing", message: msg`${{ field }} is needed for action ${{ action: input.action }}.` }));
        return v;
      };
      switch (input.action) {
        case "accounts": {
          const o = await api.social.overview();
          return {
            platforms: o.platforms.map((p) => ({
              platform: p.platform,
              label: p.label,
              available: p.available,
              privacy: p.privacy,
              maxDurationSec: p.maxDurationSec,
            })),
            accounts: o.accounts,
            ...(o.platforms.some((p) => p.available)
              ? {}
              : { hint: tr(msg`No platform is set up on this server yet; the admin adds developer apps (docs/SOCIAL.md).`) }),
          };
        }
        case "connect": {
          const r = await api.social.connect({ platform: need(input.platform, "platform"), returnTo: "/settings#social" });
          return {
            ...r,
            hint: tr(
              msg`Ask the user to open this URL in the browser where they are signed in to Reelsaw (it works for 15 minutes), then call post_clip action accounts.`,
            ),
          };
        }
        case "disconnect":
          return api.social.disconnect({ accountId: need(input.accountId, "accountId") });
        case "post": {
          const r = await api.social.post({
            clipId: need(input.clipId, "clipId"),
            accountIds: need(input.accountIds, "accountIds"),
            privacy: input.privacy ?? "public",
            ...(input.title !== undefined ? { title: input.title } : {}),
            ...(input.description !== undefined ? { description: input.description } : {}),
            ...(input.hashtags !== undefined ? { hashtags: input.hashtags } : {}),
            ...(input.at ? { at: new Date(input.at) } : {}),
          });
          return { ...r, hint: tr(msg`Posting runs in the background; post_clip action posts with the clipId shows each post's status and link.`) };
        }
        case "posts":
          return api.social.posts({ clipId: input.clipId, projectId: input.projectId, cursor: input.cursor, limit: 50 });
        case "cancel":
          return api.social.cancel({ postId: need(input.postId, "postId") });
        case "retry":
          return api.social.retry({ postId: need(input.postId, "postId") });
      }
    }),
  );

  const endpointSummary = (e: Awaited<ReturnType<typeof api.webhooks.list>>[number]) => {
    const { url: _full, ...rest } = e;
    return { ...rest, url: e.urlMasked };
  };
  server.registerTool("list_webhooks", TOOLS.list_webhooks, () => run(async () => (await api.webhooks.list()).map(endpointSummary)));
  server.registerTool("create_webhook", TOOLS.create_webhook, (input) =>
    run(async () => {
      const r = await api.webhooks.create(input);
      return {
        endpoint: endpointSummary(r.endpoint),
        secret: r.secret,
        hint: tr(msg`Keep the secret: it is not shown again. test_webhook sends a test delivery.`),
      };
    }),
  );
  server.registerTool("update_webhook", TOOLS.update_webhook, (input) =>
    run(async () => {
      const r = await api.webhooks.update(input);
      return { ...r, endpoint: endpointSummary(r.endpoint) };
    }),
  );
  server.registerTool("delete_webhook", TOOLS.delete_webhook, ({ id }) => run(() => api.webhooks.delete({ id })));
  server.registerTool("rotate_webhook_secret", TOOLS.rotate_webhook_secret, ({ id }) => run(() => api.webhooks.rotateSecret({ id })));
  server.registerTool("test_webhook", TOOLS.test_webhook, ({ id }) => run(() => api.webhooks.test({ id })));
  server.registerTool("list_webhook_deliveries", TOOLS.list_webhook_deliveries, (input) =>
    run(async () => {
      const page = await api.webhooks.deliveries(input);
      // the bodies are in the app's log view; the list stays small
      return { ...page, items: page.items.map(({ body: _b, lastResponse: _r, ...d }) => d) };
    }),
  );
  server.registerTool("resend_webhook_delivery", TOOLS.resend_webhook_delivery, ({ deliveryId }) => run(() => api.webhooks.resend({ deliveryId })));

  server.registerTool("export_project", TOOLS.export_project, ({ id, clipIds, share }) =>
    run(async () => {
      // the same preconditions as the zip route and `reelsaw export`
      const plan = await exportPlan(svc, { id: user.id, admin: false }, id, clipIds ?? []);
      const ids = [...new Set(clipIds ?? [])];
      const summary = { clips: plan.rendered, notRendered: plan.notRendered };
      // the zip route takes cookies and API keys, not OAuth tokens (and an agent's shell never holds the client's token):
      // an OAuth caller gets a share link unless it asked otherwise
      if (share ?? access.via === "oauth") {
        const l = await api.mediaLinks.get({ kind: "export", projectId: plan.project.id, clipIds: ids.length ? ids : undefined });
        return {
          url: l.url,
          shared: true,
          linkId: l.id,
          expiresAt: l.expiresAt,
          ...summary,
          hint: tr(msg`Anyone with the link can download the zip until it expires; revoke_media_link turns it off.`),
        };
      }
      return { url: abs(`/api/projects/${plan.project.id}/export.zip${ids.length ? `?clips=${ids.join(",")}` : ""}`), shared: false, ...summary };
    }),
  );

  server.registerTool("report_issue", TOOLS.report_issue, ({ description, projectId, clipIds, instance, logs, system, previews, allClips, source }) =>
    run(async () => {
      const caps = reportCapabilities(svc, { user, canAdminister: access.canAdminister });
      if (!caps.zip)
        throw new AppError(
          "FORBIDDEN",
          msg({ id: "mcp.report_issue.no_zip", message: "Send feedback from the app instead of downloading a report on this instance." }),
        );
      if (instance && !caps.instance)
        throw new AppError("FORBIDDEN", msg({ id: "mcp.report_issue.admins_only", message: "Instance-wide diagnostics are for admins." }));
      if (projectId) await api.projects.get({ id: projectId });
      const q = new URLSearchParams({ description });
      if (instance) q.set("instance", "1");
      if (logs === false) q.set("logs", "0");
      if (system === false) q.set("system", "0");
      if (previews === false) q.set("previews", "0");
      if (allClips) q.set("allClips", "1");
      if (source) q.set("source", "1");
      if (clipIds?.length) q.set("clipIds", clipIds.join(","));
      const path = projectId ? `/api/projects/${projectId}/report` : `/api/report`;
      return { url: abs(`${path}?${q}`), filename: "reelsaw-report.zip" };
    }),
  );

  server.registerTool("retry_project", TOOLS.retry_project, ({ id, action }) =>
    run(() => (action === "stop" ? api.projects.stop({ id }) : api.projects.retry({ id }))),
  );

  server.registerTool("reanalyze_project", TOOLS.reanalyze_project, ({ id, settings, from }) =>
    run(() => (from === "source" ? api.projects.rerun({ id, settings }) : api.projects.reanalyze({ id, settings }))),
  );
  server.registerTool("extend_project", TOOLS.extend_project, ({ id, ranges }) => run(() => api.projects.extend({ id, ranges })));
  server.registerTool("list_upgrade_work", TOOLS.list_upgrade_work, () => run(() => api.projects.upgradeWork()));
  server.registerTool("start_upgrade_work", TOOLS.start_upgrade_work, ({ rerender, finish }) => run(() => api.projects.startUpgradeWork({ rerender, finish })));

  server.registerTool("refine_project", TOOLS.refine_project, ({ id, steps, vocabulary }) => run(() => api.projects.refine({ id, steps, vocabulary })));

  // ── intro / outro library ────────────────────────────────────────────────

  server.registerTool("search_assets", TOOLS.search_assets, (input) => run(() => api.library.search(input)));
  server.registerTool("add_asset", TOOLS.add_asset, (input) => run(async () => ({ ...(await api.library.add(input)), isDefault: input.setDefault ?? null })));
  server.registerTool("update_asset", TOOLS.update_asset, ({ assetId, ...patch }) => run(() => api.library.update({ id: assetId, ...patch })));
  server.registerTool("delete_asset", TOOLS.delete_asset, ({ assetId }) => run(() => api.library.delete({ id: assetId })));
  server.registerTool("restore_asset", TOOLS.restore_asset, ({ assetId }) => run(() => api.library.restore({ id: assetId })));
  server.registerTool("purge_asset", TOOLS.purge_asset, ({ assetId }) => run(() => api.library.purge({ id: assetId })));
  server.registerTool("asset_usage", TOOLS.asset_usage, ({ assetId }) => run(() => api.library.usage({ id: assetId })));

  // ── layer templates ──────────────────────────────────────────────────────
  server.registerTool("list_layer_templates", TOOLS.list_layer_templates, (input) => run(() => api.layerTemplates.list(input)));
  server.registerTool("save_layer_template", TOOLS.save_layer_template, ({ name, clipId, layers, bumpers }) => {
    if ((clipId === undefined) === (layers === undefined))
      return Promise.resolve(
        fail(
          tr(
            msg({
              id: "mcp.save_layer_template.one_source",
              message:
                "Pass exactly one of clipId (save that clip's layers, intro and outro) or layers (the template's layers with timings; [] for an intro / outro only template).",
            }),
          ),
        ),
      );
    if (clipId !== undefined && bumpers !== undefined)
      return Promise.resolve(
        fail(
          tr(
            msg({
              id: "mcp.save_layer_template.bumpers_with_layers",
              message: "bumpers goes with layers; with clipId the clip's own intro and outro are saved (update_layer_template changes them after).",
            }),
          ),
        ),
      );
    return run(() => (clipId !== undefined ? api.layerTemplates.fromClip({ clipId, name }) : api.layerTemplates.create({ name, layers: layers!, bumpers })));
  });
  server.registerTool("update_layer_template", TOOLS.update_layer_template, ({ templateId, ...patch }) =>
    run(() => api.layerTemplates.update({ id: templateId, ...patch })),
  );
  server.registerTool("delete_layer_template", TOOLS.delete_layer_template, ({ templateId }) => run(() => api.layerTemplates.delete({ id: templateId })));
  server.registerTool("restore_layer_template", TOOLS.restore_layer_template, ({ templateId }) => run(() => api.layerTemplates.restore({ id: templateId })));
  server.registerTool("apply_layer_template", TOOLS.apply_layer_template, (input) => run(() => api.layerTemplates.applyToClips(input)));
  server.registerTool("apply_framing", TOOLS.apply_framing, ({ clipId, at, keepOverrides, rerender }) =>
    run(async () => {
      // owner-scoped read of the clip's framing; the project procedure then checks ownership again
      const c = await readClip(db, { id: user.id, admin: false }, clipId);
      return api.projects.applyFraming({ id: c.projectId, ...framingOfClip(c, at), keepOverrides, rerender });
    }),
  );

  server.registerTool("set_default_bumper", TOOLS.set_default_bumper, ({ slot, assetId }) => run(() => api.library.setDefault({ slot, assetId })));

  server.registerTool("set_project_bumpers", TOOLS.set_project_bumpers, (input) => run(() => api.projects.setBumpers(projectBumpersCall(input))));

  server.registerTool("set_clip_bumpers", TOOLS.set_clip_bumpers, (input) => run(() => api.clips.setBumpersMany(clipBumpersCall(input))));

  server.registerTool("check_for_update", TOOLS.check_for_update, ({ refresh }) => run(() => (refresh ? api.admin.updates.check() : api.admin.updates.get())));

  server.registerTool("list_releases", TOOLS.list_releases, (input) => run(() => api.releases.get().then((s) => listReleasesResult(s, input))));

  server.registerTool("get_instance_settings", TOOLS.get_instance_settings, () => run(() => api.admin.settings.get()));

  server.registerTool("test_model", TOOLS.test_model, (input) => run(() => api.admin.models.test(input)));

  server.registerTool("list_models", TOOLS.list_models, (input) => run(() => api.admin.models.catalog(input)));

  server.registerTool("check_model_retirements", TOOLS.check_model_retirements, ({ refresh }) => run(() => api.admin.models.lifecycle({ refresh })));

  server.registerTool("list_workers", TOOLS.list_workers, () => run(() => api.admin.workers.list()));

  server.registerTool("get_failure", TOOLS.get_failure, (input) => run(() => api.admin.failures.get(input)));

  server.registerTool("get_queue", TOOLS.get_queue, () => run(() => api.admin.queue.summary()));

  server.registerTool("list_failures", TOOLS.list_failures, (input) => run(() => api.admin.failures.list(input ?? {})));

  server.registerTool("retry_failures", TOOLS.retry_failures, (input) => run(() => api.admin.failures.retry(input ?? {})));
  server.registerTool("dismiss_failures", TOOLS.dismiss_failures, (input) => run(() => api.admin.failures.dismiss(input ?? {})));

  // groupBy: the same filter in sections (accounts-list.ts userGroups); a section is paged with list_users and its filter
  server.registerTool("list_users", TOOLS.list_users, ({ groupBy, cursor, ...input }) =>
    run(() => (groupBy ? api.admin.users.groups({ ...input, by: groupBy }) : api.admin.users.list({ ...input, cursor }))),
  );

  server.registerTool("manage_users", TOOLS.manage_users, (input) => run(() => api.admin.users.bulk(input)));

  server.registerTool("set_user_queue_priority", TOOLS.set_user_queue_priority, ({ userId, priority }) =>
    run(() => api.admin.users.setQueuePriority({ id: userId, priority })),
  );

  server.registerTool("set_user_resources", TOOLS.set_user_resources, ({ userId, resources }) =>
    run(() => api.admin.users.setResources({ id: userId, resources })),
  );

  server.registerTool("list_signup_rules", TOOLS.list_signup_rules, (input) => run(() => api.admin.signupRules.list(input)));

  server.registerTool("manage_signup_rules", TOOLS.manage_signup_rules, (input) => run(() => api.admin.signupRules.change(input)));

  server.registerTool("list_fonts", TOOLS.list_fonts, () => run(() => api.fonts.list()));

  server.registerTool("list_languages", TOOLS.list_languages, () => run(() => api.languages.list()));

  server.registerTool("add_font", TOOLS.add_font, (input) => run(() => api.admin.fonts.add(input)));

  server.registerTool("remove_fonts", TOOLS.remove_fonts, (input) => run(() => api.admin.fonts.remove(input)));

  server.registerTool("set_instance_settings", TOOLS.set_instance_settings, (input) => run(() => api.admin.settings.set(input)));

  server.registerTool("get_billing", TOOLS.get_billing, () => run(() => api.billing.get()));

  server.registerTool("billing_checkout_url", TOOLS.billing_checkout_url, ({ plan, interval, fromProjectId }) =>
    run(() => api.billing.checkout({ plan, interval, fromProjectId })),
  );

  server.registerTool("delete_project", TOOLS.delete_project, ({ id, forgetDecisions }) => run(() => api.projects.delete({ id, forgetDecisions })));

  server.registerTool("delete_projects", TOOLS.delete_projects, (input) => run(() => api.projects.deleteMany(input)));

  server.registerTool("retry_projects", TOOLS.retry_projects, (input) => run(() => api.projects.retryMany(input)));

  server.registerTool("rerender_projects", TOOLS.rerender_projects, (input) => run(() => api.projects.rerenderMany(input)));

  server.registerTool("purge_project", TOOLS.purge_project, ({ id, forgetDecisions }) => run(() => api.projects.purge({ id, forgetDecisions })));

  server.registerTool("list_decisions", TOOLS.list_decisions, (input) =>
    run(async () => {
      const [summary, page] = await Promise.all([api.decisions.summary(), api.decisions.list(input)]);
      return { summary, ...page };
    }),
  );

  server.registerTool("export_decisions", TOOLS.export_decisions, (input) => run(() => api.decisions.export(input)));

  server.registerTool("forget_decisions", TOOLS.forget_decisions, ({ projectId }) => run(() => api.decisions.forget({ projectId })));

  server.registerTool("set_learning", TOOLS.set_learning, ({ enabled }) =>
    run(async () => ({
      ...(await api.decisions.setLearning({ enabled })),
      hint: enabled
        ? tr(msg`Your decisions are recorded from now on.`)
        : tr(msg`New decisions are no longer recorded; what is kept stays until forget_decisions.`),
    })),
  );

  server.registerTool("restore_project", TOOLS.restore_project, ({ id }) => run(() => api.projects.restore({ id })));

  server.registerTool("restore_clip", TOOLS.restore_clip, ({ id }) => run(() => api.clips.restore({ id })));

  server.registerTool("list_deleted", TOOLS.list_deleted, () => run(() => api.deleted.list()));

  server.registerTool("purge_clip", TOOLS.purge_clip, ({ id }) => run(() => api.clips.purge({ id })));

  server.registerTool("purge_layer_template", TOOLS.purge_layer_template, ({ templateId }) => run(() => api.layerTemplates.purge({ id: templateId })));

  server.registerTool("list_transcript_flags", TOOLS.list_transcript_flags, ({ id, status, limit }) =>
    run(async () => {
      const t = await api.transcripts.get({ projectId: id });
      if (!t) return { total: 0, flags: [], hint: tr(msg`No transcript yet.`) };
      const rows = t.flags.filter((f) => !status || f.status === status);
      return {
        total: rows.length,
        flags: rows.slice(0, limit).map(flagView),
        ...(rows.length > limit ? { hint: tr(msg`Showing the first ${{ limit }} of ${{ total: rows.length }}; pass status to narrow the list.`) } : {}),
      };
    }),
  );

  server.registerTool("review_transcript_flags", TOOLS.review_transcript_flags, ({ id, decisions, rerender }) =>
    run(async () => {
      const before = decisions.some((d) => d.allLikeThis) ? await api.transcripts.get({ projectId: id }) : null;
      const done = await api.transcripts.review({
        projectId: id,
        decisions: decisions.map((d) => ({ id: d.flagId, status: d.status, replacement: d.replacement, allLikeThis: d.allLikeThis })),
        rerender,
      });
      const t = await api.transcripts.get({ projectId: id });
      const asked = new Set(decisions.map((d) => d.flagId));
      // the fixes allLikeThis rejected alongside are reported too
      const prior = before?.flags ?? [];
      for (const d of decisions) {
        const f = d.allLikeThis && d.status === "rejected" ? prior.find((x) => x.id === d.flagId) : undefined;
        if (f) for (const same of sameFixes(prior, f)) asked.add(same.id);
      }
      // a rejected manual fix is deleted, so it is no longer among the live flags
      const flags = (t?.flags ?? []).filter((f) => asked.has(f.id)).map(flagView);
      const needsRerender = !rerender && done.changed > 0;
      const changed = done.changed;
      const rerendered = done.rerendered;
      const hint = !changed
        ? tr(msg`Nothing changed: those fixes already had that decision.`)
        : rerender
          ? tr(
              msg`${plural({ changed }, { one: "# fix", other: "# fixes" })} changed the transcript; ${plural({ rerendered }, { one: "# clip", other: "# clips" })} re-rendering.`,
            )
          : tr(
              msg`${plural({ changed }, { one: "# fix", other: "# fixes" })} changed the transcript; re-render the clips with rerender_clips to show it in the captions.`,
            );
      return { changed: done.changed, rerendered: done.rerendered, needsRerender, flags, hint };
    }),
  );

  server.registerTool("add_transcript_correction", TOOLS.add_transcript_correction, ({ id, startSec, endSec, text, rerender }) =>
    run(async () => {
      const done = await api.transcripts.addCorrection({ projectId: id, start: startSec, end: endSec, text, rerender });
      return {
        ...done,
        hint: rerender
          ? tr(msg`Captions now say "${{ text }}" for that span; ${plural({ rerendered: done.rerendered }, { one: "# clip", other: "# clips" })} re-rendering.`)
          : tr(msg`Captions now say "${{ text }}" for that span; re-render the clips with rerender_clips to show it.`),
      };
    }),
  );

  server.registerTool("add_transcript_cut", TOOLS.add_transcript_cut, ({ id, startSec, endSec, rerender }) =>
    run(async () => {
      const done = await api.transcripts.addCut({ projectId: id, start: startSec, end: endSec, rerender });
      return {
        ...done,
        hint: rerender
          ? tr(msg`Those words are cut from the transcript; ${plural({ rerendered: done.rerendered }, { one: "# clip", other: "# clips" })} re-rendering.`)
          : tr(msg`Those words are cut from the transcript; re-render the clips with rerender_clips to show it.`),
      };
    }),
  );

  server.registerTool("get_project_defaults", TOOLS.get_project_defaults, () =>
    run(async () => {
      const me = await api.me.get();
      return { projectDefaults: me.projectDefaults };
    }),
  );

  server.registerTool("set_project_defaults", TOOLS.set_project_defaults, ({ defaults }) =>
    run(async () => ({
      ...(await api.me.updateProjectDefaults(defaults)),
      hint: tr(msg`New projects start with these settings; existing projects are unchanged.`),
    })),
  );

  server.registerTool("set_project_source_text", TOOLS.set_project_source_text, ({ id, sourceText }) =>
    run(async () => {
      const r = await api.projects.setSourceText({ id, sourceText });
      return {
        changed: ["sourceText"],
        needsRerender: r.skipped > 0,
        rerendered: r.rerendered,
        skipped: r.skipped,
        hint: rerenderHint(r.rerendered, r.skipped),
      };
    }),
  );

  server.registerTool("update_project_style", TOOLS.update_project_style, ({ id, style, keepOverrides, rerender }) =>
    run(async () => {
      const r = await api.projects.updateStyle({ id, style, keepOverrides, rerender });
      return {
        changed: Object.keys(style),
        needsRerender: !rerender || r.skipped > 0,
        rerendered: r.rerendered,
        skipped: r.skipped,
        hint: rerender ? rerenderHint(r.rerendered, r.skipped) : tr(msg`Saved; call rerender_clips to apply it to finished clips.`),
      };
    }),
  );

  server.registerTool("billing_portal_url", TOOLS.billing_portal_url, () => run(() => api.billing.portal()));

  server.registerTool("get_email_preferences", TOOLS.get_email_preferences, () => run(() => api.me.emailPreferences()));
  server.registerTool("get_locale_preferences", TOOLS.get_locale_preferences, () => run(() => api.me.localePrefs()));
  server.registerTool("set_locale_preferences", TOOLS.set_locale_preferences, (input) => run(() => api.me.updateLocalePrefs(input)));
  server.registerTool("set_email_preferences", TOOLS.set_email_preferences, (input) => run(() => api.me.updateEmailPreferences(input)));

  return server;
}

/** Hono handler for `/api/mcp`: one server and transport per request, no session state. */
export async function handleMcp(c: HonoContext, svc: Services, user: AuthUser, access: Pick<Requester, "via" | "canAdminister">): Promise<Response> {
  touchLastActive(svc.database.db, svc.log, user.id);
  // result sentences and errors in the account's language (an agent sends no locale header)
  scopeAccount(user);
  const requestId = (c as HonoContext<AppEnv>).get("requestId");
  return serveMcpRequest(
    c.req.raw,
    () => createMcpServer(svc, user, access, c.req.raw, requestId),
    (err) => svc.log.debug({ module: "mcp", requestId, err }, "mcp request refused or failed"),
  );
}

/**
 * One MCP HTTP request, in whichever protocol era it speaks: 2026-07-28 (per-request envelope) or a 2025 revision
 * (served statelessly). Either way each exchange gets a fresh server from `factory`.
 */
export function serveMcpRequest(request: Request, factory: () => McpServer, onerror?: (err: Error) => void): Promise<Response> {
  return createMcpHandler(factory, onerror ? { onerror } : {}).fetch(request);
}
