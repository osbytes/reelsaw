// Where the app's pieces live. From source (`pnpm --filter @reelsaw/desktop start`) they are the workspace's build
// outputs; a packaged app would carry the same layout under process.resourcesPath (not built yet: see README.md).
import { app } from "electron";
import { existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url)); // apps/desktop/dist
const repo = path.resolve(here, "../../..");

export const paths = {
  /** apps/server: its dist-bundle, node_modules, drizzle migrations and models; the server runs with this as cwd */
  serverDir: path.join(repo, "apps/server"),
  serverEntry: path.join(repo, "apps/server/dist-bundle/main.js"),
  webDist: path.join(repo, "apps/web/dist"),
  /** ffmpeg, ffprobe and yt-dlp put here win over the ones on PATH (what an installer would ship) */
  toolsDir: path.join(repo, "apps/desktop/tools", `${process.platform}-${process.arch}`),
  static: path.join(here, "static"),
  preload: path.join(here, "preload.cjs"),
  /** per-user state: settings, the database cluster, projects and logs */
  userData: () => app.getPath("userData"),
};

export function missingBuildOutputs(): string[] {
  return [
    [paths.serverEntry, "pnpm --filter @reelsaw/server build && pnpm --filter @reelsaw/server bundle"],
    [path.join(paths.webDist, "index.html"), "pnpm --filter @reelsaw/web build"],
    [path.join(paths.serverDir, "models/yunet-2026may.onnx"), "pnpm models:download"],
  ]
    .filter(([file]) => !existsSync(file as string))
    .map(([file, fix]) => `${file} is missing (${fix})`);
}

/** A tool's path from toolsDir when it is there, else its bare name for PATH */
export function tool(name: "ffmpeg" | "ffprobe" | "yt-dlp"): string {
  const file = path.join(paths.toolsDir, process.platform === "win32" ? `${name}.exe` : name);
  return existsSync(file) ? file : name;
}
