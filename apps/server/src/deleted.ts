/**
 * The Deleted page: restorable projects, clips of live projects, library items and templates, with when
 * each auto-removes and whether the owner can purge now. tRPC `deleted.list` / `restore` / `purge`,
 * MCP `list_deleted` (restore/purge loop the per-kind tools) and `reelsaw deleted <email>` all call these.
 */
import { z } from "zod";
import { eachItem, uniqueBy } from "./lib/each.js";
import { and, desc, eq, gt, inArray, isNotNull, isNull, sql } from "drizzle-orm";
import type { DeletedKind } from "@reelsaw/shared";
import { schema } from "./db/index.js";
import type { Services } from "./services.js";
import { bumperUsageCounts, purgeOwnedAsset, restoreOwnedAsset } from "./library/service.js";
import { listLayerTemplates, purgeLayerTemplate, restoreLayerTemplate, TEMPLATE_RESTORE_DAYS } from "./library/templates.js";
import { ASSET_RESTORE_DAYS } from "./storage/sweep.js";
import { purgeOwnedClip, purgeOwnedProject, restoreClip, restoreProject, type Actor } from "./projects/service.js";
import { addDays } from "date-fns";

const LIST_CAP = 200;

export const deletedItemRefSchema = z.object({
  kind: z.enum(["project", "clip", "asset", "template"]).describe("What it is: project, clip, asset (library item) or template (layer template)"),
  id: z.string().min(1).max(100).describe("Its id (as list_deleted shows it)"),
});

function until(from: Date, days: number): string | null {
  return days > 0 ? addDays(from, days).toISOString() : null;
}

async function counted(n: Promise<Array<{ n: number }>>): Promise<number> {
  return (await n)[0]?.n ?? 0;
}

const refKey = (it: { kind: DeletedKind; id: string }) => `${it.kind}:${it.id}`;

export type DeletedItem = {
  kind: DeletedKind;
  id: string;
  title: string;
  deletedAt: string;
  purgeAt: string | null;
  storedBytes: number;
  canPurge: boolean;
  projectId?: string;
  projectTitle?: string;
  status?: string;
  assetKind?: string;
  usedBy?: number;
  usedByClips?: number;
  usedByTemplates?: number;
  layerCount?: number;
  /** projects: deleted with "forget what Reelsaw learned from it", so its decisions go when it is purged */
  forgetDecisions?: boolean;
};

/**
 * The caller's restorable deletes, newest first, capped at 200 (`truncated` when more exist).
 * `keepDays` is DELETED_RETENTION_DAYS (projects and clips); library items and templates use 30 days.
 */
export async function listDeleted(svc: Services, userId: string) {
  const db = svc.database.db;
  const keepDays = svc.settings.get().DELETED_RETENTION_DAYS;
  const assetCutoff = new Date(Date.now() - ASSET_RESTORE_DAYS * 86_400_000);
  const P = schema.projects;
  const C = schema.clips;
  const A = schema.assets;

  const [projectRows, projectTotal, clipRows, clipTotal, assetRows, assetTotal, templates] = await Promise.all([
    db
      .select({
        id: P.id,
        title: P.title,
        status: P.status,
        deletedAt: P.deletedAt,
        forgetDecisions: P.forgetDecisionsOnPurge,
        storedBytes: sql<number>`coalesce(${P.sourceBytes}, 0) + coalesce((select sum(c.output_bytes) from clips c where c.project_id = ${P.id} and c.output_key is not null), 0)`,
      })
      .from(P)
      .where(and(eq(P.userId, userId), isNotNull(P.deletedAt)))
      .orderBy(desc(P.deletedAt), desc(P.id))
      .limit(LIST_CAP),
    counted(
      db
        .select({ n: sql<number>`count(*)::int` })
        .from(P)
        .where(and(eq(P.userId, userId), isNotNull(P.deletedAt))),
    ),
    db
      .select({
        id: C.id,
        title: C.title,
        projectId: C.projectId,
        projectTitle: P.title,
        deletedAt: C.deletedAt,
        storedBytes: sql<number>`case when ${C.outputKey} is not null then coalesce(${C.outputBytes}, 0) else 0 end`,
      })
      .from(C)
      .innerJoin(P, eq(P.id, C.projectId))
      .where(and(eq(P.userId, userId), isNull(P.deletedAt), isNotNull(C.deletedAt)))
      .orderBy(desc(C.deletedAt), desc(C.id))
      .limit(LIST_CAP),
    counted(
      db
        .select({ n: sql<number>`count(*)::int` })
        .from(C)
        .innerJoin(P, eq(P.id, C.projectId))
        .where(and(eq(P.userId, userId), isNull(P.deletedAt), isNotNull(C.deletedAt))),
    ),
    db
      .select({
        id: A.id,
        name: A.name,
        kind: A.kind,
        sizeBytes: A.sizeBytes,
        deletedAt: A.deletedAt,
      })
      .from(A)
      .where(and(eq(A.userId, userId), isNotNull(A.deletedAt), gt(A.deletedAt, assetCutoff)))
      .orderBy(desc(A.deletedAt), desc(A.id))
      .limit(LIST_CAP),
    counted(
      db
        .select({ n: sql<number>`count(*)::int` })
        .from(A)
        .where(and(eq(A.userId, userId), isNotNull(A.deletedAt), gt(A.deletedAt, assetCutoff))),
    ),
    listLayerTemplates(db, userId),
  ]);

  const assetIds = assetRows.map((r) => r.id);
  const referenced = new Set<string>();
  if (assetIds.length) {
    const refs = await db.select({ id: schema.assetRefs.assetId }).from(schema.assetRefs).where(inArray(schema.assetRefs.assetId, assetIds));
    for (const r of refs) referenced.add(r.id);
  }
  const usage: Awaited<ReturnType<typeof bumperUsageCounts>> = assetIds.length ? await bumperUsageCounts(db, userId) : new Map();

  const items: DeletedItem[] = [
    ...projectRows.map((r) => ({
      kind: "project" as const,
      id: r.id,
      title: r.title,
      status: r.status,
      deletedAt: r.deletedAt!.toISOString(),
      purgeAt: until(r.deletedAt!, keepDays),
      storedBytes: Number(r.storedBytes) || 0,
      canPurge: true,
      forgetDecisions: r.forgetDecisions,
    })),
    ...clipRows.map((r) => ({
      kind: "clip" as const,
      id: r.id,
      title: r.title,
      projectId: r.projectId,
      projectTitle: r.projectTitle,
      deletedAt: r.deletedAt!.toISOString(),
      purgeAt: until(r.deletedAt!, keepDays),
      storedBytes: Number(r.storedBytes) || 0,
      canPurge: true,
    })),
    ...assetRows.map((r) => {
      const u = usage.get(r.id);
      const named = referenced.has(r.id) || (u?.templates ?? 0) > 0;
      return {
        kind: "asset" as const,
        id: r.id,
        title: r.name,
        assetKind: r.kind,
        deletedAt: r.deletedAt!.toISOString(),
        purgeAt: until(r.deletedAt!, ASSET_RESTORE_DAYS),
        storedBytes: r.sizeBytes,
        usedBy: u?.projects ?? 0,
        usedByClips: u?.clips ?? 0,
        usedByTemplates: u?.templates ?? 0,
        canPurge: !named,
      };
    }),
    ...templates.deleted.map((t) => ({
      kind: "template" as const,
      id: t.id,
      title: t.name,
      layerCount: t.layerCount,
      deletedAt: t.deletedAt!,
      purgeAt: until(new Date(t.deletedAt!), TEMPLATE_RESTORE_DAYS),
      storedBytes: 0,
      canPurge: true,
    })),
  ];
  items.sort((a, b) => (a.deletedAt < b.deletedAt ? 1 : a.deletedAt > b.deletedAt ? -1 : a.id < b.id ? 1 : a.id > b.id ? -1 : 0));
  const total = projectTotal + clipTotal + assetTotal + templates.deleted.length;
  const page = items.slice(0, LIST_CAP);
  return {
    keepDays,
    libraryDays: ASSET_RESTORE_DAYS,
    templateDays: TEMPLATE_RESTORE_DAYS,
    items: page,
    total,
    truncated: total > page.length,
  };
}

async function restoreOne(svc: Services, actor: Actor & { id: string }, item: { kind: DeletedKind; id: string }) {
  if (item.kind === "project") return restoreProject(svc, actor, item.id);
  if (item.kind === "clip") return restoreClip(svc, actor, item.id);
  if (item.kind === "asset") return restoreOwnedAsset(svc, actor.id, item.id);
  return restoreLayerTemplate(svc, actor.id, item.id);
}

async function purgeOne(svc: Services, actor: Actor & { id: string }, item: { kind: DeletedKind; id: string }, o: { forgetDecisions?: boolean }) {
  if (item.kind === "project") return purgeOwnedProject(svc, actor, item.id, o);
  if (item.kind === "clip") return purgeOwnedClip(svc, actor, item.id);
  if (item.kind === "asset") return purgeOwnedAsset(svc, actor.id, item.id);
  return purgeLayerTemplate(svc, actor.id, item.id);
}

function restoredDetail(r: unknown): { status?: string; needsRerender?: boolean } {
  if (!r || typeof r !== "object") return {};
  return {
    ...("status" in r && typeof r.status === "string" ? { status: r.status } : {}),
    ...("needsRerender" in r && typeof r.needsRerender === "boolean" ? { needsRerender: r.needsRerender } : {}),
  };
}

function storedOf(r: unknown): number {
  if (r && typeof r === "object" && "storedBytes" in r && typeof r.storedBytes === "number") return r.storedBytes;
  return 0;
}

/**
 * Restore several Deleted rows (the selection bar). Each kind uses its existing service (own transaction);
 * one failure does not roll the others back. tRPC `deleted.restore`, MCP `restore_deleted`.
 */
export async function restoreDeleted(svc: Services, actor: Actor & { id: string }, items: Array<{ kind: DeletedKind; id: string }>) {
  const out = await eachItem(svc, { module: "deleted", action: "restore", empty: "Pick at least one item" }, uniqueBy(items, refKey), (it) =>
    restoreOne(svc, actor, it),
  );
  // a restored project's status (it comes back failed if it was processing) and whether a restored clip needs a render
  const results = out.map((r) => ({ kind: r.item.kind, id: r.item.id, ok: r.ok, ...(r.ok ? restoredDetail(r.value) : { error: r.error }) }));
  const restored = results.filter((r) => r.ok).length;
  return { ok: true as const, restored, failed: results.length - restored, results };
}

/**
 * Remove several already-deleted rows for good (the selection bar). Each kind uses its existing service;
 * a referenced library item is refused and the rest continue. tRPC `deleted.purge`, MCP `purge_deleted`.
 */
export async function purgeDeleted(
  svc: Services,
  actor: Actor & { id: string },
  items: Array<{ kind: DeletedKind; id: string }>,
  o: { forgetDecisions?: boolean } = {},
) {
  const out = await eachItem(svc, { module: "deleted", action: "purge", empty: "Pick at least one item" }, uniqueBy(items, refKey), (it) =>
    purgeOne(svc, actor, it, o),
  );
  const results = out.map((r) =>
    r.ok
      ? { kind: r.item.kind, id: r.item.id, ok: true, storedBytes: storedOf(r.value) }
      : { kind: r.item.kind, id: r.item.id, ok: false, storedBytes: 0, error: r.error },
  );
  const purged = results.filter((r) => r.ok).length;
  const storedBytes = results.reduce((n, r) => n + r.storedBytes, 0);
  return { ok: true as const, purged, failed: results.length - purged, storedBytes, results };
}
