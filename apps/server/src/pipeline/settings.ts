/**
 * Settings for a new project: built-in defaults, then the user's saved defaults, then what the
 * form (or an agent) sent. One function so the web form, MCP and re-analyze agree.
 */
import { and, eq, isNull } from "drizzle-orm";
import { msg } from "@lingui/core/runtime-macro";
import { AppError } from "../i18n.js";
import {
  projectSettingsSchema,
  defaultProjectSettings,
  userProjectDefaultsSchema,
  type ClearableSetting,
  withSpokenLanguage,
  type ProjectSettings,
  type UserProjectDefaults,
} from "@reelsaw/shared";
import { schema, type Db } from "../db/index.js";
import { assetVisibleTo } from "../library/visible.js";

export async function userDefaults(db: Db, userId: string): Promise<UserProjectDefaults> {
  const row = await db.query.userSettings.findFirst({ where: eq(schema.userSettings.userId, userId), columns: { projectDefaults: true } });
  const parsed = userProjectDefaultsSchema.safeParse(row?.projectDefaults ?? {});
  return parsed.success ? parsed.data : {};
}

export async function resolveProjectSettings(
  db: Db,
  userId: string,
  input: Partial<ProjectSettings> | undefined,
  clear: readonly ClearableSetting[] = [],
): Promise<ProjectSettings> {
  const mine = await userDefaults(db, userId);
  // undefined values in the input must not shadow a saved default; `clear` is how a caller says "unset, although my
  // default has one" (New project's "Detect automatically", an emptied focus)
  const given = Object.fromEntries(Object.entries(input ?? {}).filter(([, v]) => v !== undefined));
  const merged = withSpokenLanguage({ ...defaultProjectSettings, ...mine, ...given });
  for (const k of clear) if (!(k in given)) delete merged[k];
  // intro/outro ids ride along from the defaults or the caller: keep only the user's own, live assets
  for (const k of ["introAssetId", "outroAssetId"] as const) {
    const id = merged[k];
    if (!id) {
      // an explicit null means "none, although my default has one"; seconds only travel with an asset
      delete merged[k === "introAssetId" ? "introSec" : "outroSec"];
      continue;
    }
    const row = await db.query.assets.findFirst({
      where: and(eq(schema.assets.id, id), assetVisibleTo(userId), isNull(schema.assets.deletedAt)),
      columns: { id: true },
    });
    if (row) continue;
    // an id the caller named that is not theirs is an error; a stale saved default is just dropped, with its seconds
    if (given[k] === id)
      throw new AppError(
        "NOT_FOUND",
        k === "introAssetId"
          ? msg({ id: "bumper.intro_not_in_library", message: "That intro is not in your library" })
          : msg({ id: "bumper.outro_not_in_library", message: "That outro is not in your library" }),
      );
    delete merged[k];
    delete merged[k === "introAssetId" ? "introSec" : "outroSec"];
  }
  // a new project's clips are all new: auto-post (from the caller or the defaults) covers them from now
  if (merged.autoPost) merged.autoPost = { ...merged.autoPost, since: new Date().toISOString() };
  return projectSettingsSchema.parse(merged);
}
