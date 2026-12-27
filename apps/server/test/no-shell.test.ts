/**
 * ffmpeg, ffprobe, yt-dlp and every other program are started with an argument array and never through a shell, so a
 * title, link or file name cannot become a command (docs/THREAT-MODEL.md #13). A source scan: `exec` and `execSync`
 * always use a shell and are not imported, no call sets the `shell` option, and no shell is started by name.
 * node --import tsx --test test/no-shell.test.ts
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

const root = path.join(import.meta.dirname, "..", "..", "..");
const SCANNED = ["apps/server/src", "apps/desktop/src"];
const STARTS_PROGRAMS = /["'](?:node:)?child_process["']/;

/** What starts a shell in this source, one entry per find; a file that starts no program has none. */
function shells(source: string): string[] {
  if (!STARTS_PROGRAMS.test(source)) return [];
  const found: string[] = [];
  for (const [, names = ""] of source.matchAll(/import\s+(?:type\s+)?\{([^}]*)\}\s*from\s*["'](?:node:)?child_process["']/g))
    for (const name of names.split(",").map((n) => n.trim().split(/\s+/)[0])) if (name === "exec" || name === "execSync") found.push(`imports ${name}`);
  // a namespace, default or dynamic import would hide which function is called
  if (/import\s+(?:\*\s+as\s+)?\w+\s+from\s*["'](?:node:)?child_process["']|(?:import|require)\(\s*["'](?:node:)?child_process["']\s*\)/.test(source))
    found.push("imports all of child_process: name the functions instead");
  for (const [m] of source.matchAll(/\bshell\s*:\s*(?!false\b)[^,\s}]+/g)) found.push(m);
  for (const [m] of source.matchAll(/\b(?:spawn|spawnSync|execFile|execFileSync)\(\s*["'](?:\/bin\/)?(?:sh|bash|cmd|cmd\.exe|powershell|pwsh)["']/g))
    found.push(m);
  return found;
}

describe("programs are started without a shell", () => {
  it("in the server and the desktop app", () => {
    const files = SCANNED.flatMap((dir) =>
      fs
        .readdirSync(path.join(root, dir), { recursive: true, encoding: "utf8" })
        .filter((f) => f.endsWith(".ts"))
        .map((f) => path.join(dir, f)),
    );
    const starts = files.filter((f) => STARTS_PROGRAMS.test(fs.readFileSync(path.join(root, f), "utf8")));
    assert.ok(starts.length >= 10, `the scan reads the files that start programs (found ${starts.length})`);
    const bad = files.flatMap((f) => shells(fs.readFileSync(path.join(root, f), "utf8")).map((what) => `${f}: ${what}`));
    assert.deepEqual(bad, [], "pass the arguments as an array to spawn or execFile");
  });

  it("the scan finds each way to start one", () => {
    const SPAWN = `import { spawn } from "node:child_process";`;
    for (const source of [
      `import { exec } from "node:child_process";`,
      `import { spawn, execSync as run } from "child_process";`,
      `import * as cp from "node:child_process";`,
      `const cp = await import("node:child_process");`,
      `${SPAWN} spawn(bin, args, { shell: true });`,
      `${SPAWN} spawn(bin, args, { shell: process.platform === "win32" });`,
      `${SPAWN} spawn("sh", ["-c", line]);`,
    ])
      assert.notDeepEqual(shells(source), [], source);
    assert.deepEqual(shells(`import { type ChildProcess, spawn, execFile } from "node:child_process"; spawn(bin, args, { shell: false });`), []);
  });
});
