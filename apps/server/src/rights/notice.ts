/**
 * The clip-rights notice of a project (`clipRightsNotice`, @reelsaw/shared) with the owner's dismissal: one place for
 * projects.get, get_project and update_project. A dismissal is kept per account per channel (rights_dismissals), so
 * "this is my channel" hides the notice on every project from it; a source with no channel is keyed by the project.
 */
import { clipRightsNotice, rightsReportSchema, type ClipRightsDismissReason, type ClipRightsNotice } from "@reelsaw/shared";
import { and, eq } from "drizzle-orm";
import { schema, type Db } from "../db/index.js";

/** What a dismissal of this project's notice is kept under. */
function dismissKey(p: { id: string; sourceMeta: Record<string, unknown> | null }): string {
  const report = rightsReportSchema.safeParse(p.sourceMeta?.["rights"]);
  return (report.success && report.data.channelRef) || `project:${p.id}`;
}

async function dismissalOf(db: Db, userId: string, key: string): Promise<ClipRightsDismissReason | null> {
  const [row] = await db
    .select({ reason: schema.rightsDismissals.reason })
    .from(schema.rightsDismissals)
    .where(and(eq(schema.rightsDismissals.userId, userId), eq(schema.rightsDismissals.ref, key)));
  return row?.reason ?? null;
}

/** The notice to show for a project, with the owner's dismissal; null when there is nothing clear to say. */
export async function projectClipRights(
  db: Db,
  p: { id: string; userId: string; sourceMeta: Record<string, unknown> | null },
): Promise<ClipRightsNotice | null> {
  const report = p.sourceMeta?.["rights"];
  if (!clipRightsNotice(report)) return null;
  return clipRightsNotice(report, await dismissalOf(db, p.userId, dismissKey(p)));
}

/** Set (a reason) or clear (null) the owner's dismissal for the project's channel; whether it changed. */
export async function setClipRightsDismissal(
  db: Db,
  p: { id: string; userId: string; sourceMeta: Record<string, unknown> | null },
  reason: ClipRightsDismissReason | null,
): Promise<boolean> {
  const key = dismissKey(p);
  if ((await dismissalOf(db, p.userId, key)) === reason) return false;
  if (reason === null) {
    await db.delete(schema.rightsDismissals).where(and(eq(schema.rightsDismissals.userId, p.userId), eq(schema.rightsDismissals.ref, key)));
    return true;
  }
  await db
    .insert(schema.rightsDismissals)
    .values({ userId: p.userId, ref: key, reason })
    .onConflictDoUpdate({ target: [schema.rightsDismissals.userId, schema.rightsDismissals.ref], set: { reason, createdAt: new Date() } });
  return true;
}
