/**
 * Turbo replays a cached `test:unit` when none of its inputs changed (turbo.json, docs/CI.md). Its inputs are this
 * package plus the files outside it that the tests read. A test that reads a new file outside apps/server and
 * packages/shared must add it to `@reelsaw/server#test:unit` inputs, or a change to that file would replay a stale
 * pass. This finds every repo-relative path a test names in a string and checks that the inputs cover it.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";

const root = path.resolve(import.meta.dirname, "../../..");
const testDir = path.join(root, "apps/server/test");
const turbo = JSON.parse(fs.readFileSync(path.join(root, "turbo.json"), "utf8")) as {
  tasks: Record<string, { inputs?: string[] }>;
};
const inputs = turbo.tasks["@reelsaw/server#test:unit"]?.inputs ?? [];
const globs = (neg: boolean) => inputs.filter((g) => g.startsWith("!") === neg && g.includes("$TURBO_ROOT$/")).map((g) => g.replace(/^!?\$TURBO_ROOT\$\//, ""));
const include = globs(false);
const exclude = globs(true);

// a path counts when the file itself, or any file under it when it names a directory, is an input
const covered = (rel: string) => {
  const probes = [rel, `${rel}/x.ts`];
  return probes.some((p) => include.some((g) => path.matchesGlob(p, g)) && !exclude.some((g) => path.matchesGlob(p, g)));
};

/** Repo-relative paths named in quoted strings: "website/…", "deploy/…", or "../../../x" from a test file. */
function namedPaths(file: string): string[] {
  const src = fs.readFileSync(file, "utf8");
  const out = new Set<string>();
  for (const m of src.matchAll(
    /["']((?:\.\.\/)+[^"'\s${}]+|(?:apps|packages|website|deploy|docs|eval|catalog|integrations|scripts)\/[^"'\s${}]+|Dockerfile)["']/g,
  )) {
    const s = m[1] ?? "";
    const rel = s.startsWith("..") ? path.relative(root, path.resolve(path.dirname(file), s)).replaceAll("\\", "/") : s;
    if (rel.startsWith("..") || rel === "" || rel.startsWith("apps/server/") || rel.startsWith("packages/shared/")) continue;
    // a relative import into apps/server or a module specifier is not a repo file read
    if (!fs.existsSync(path.join(root, rel)) && !fs.existsSync(path.join(root, rel.replace(/\.js$/, ".ts")))) continue;
    out.add(rel.replace(/\.js$/, fs.existsSync(path.join(root, rel)) ? ".js" : ".ts"));
  }
  return [...out];
}

describe("turbo test:unit inputs", () => {
  it("cover every file outside the package that a test reads", () => {
    const missing: string[] = [];
    for (const f of fs.readdirSync(testDir).filter((f) => f.endsWith(".ts"))) {
      for (const rel of namedPaths(path.join(testDir, f))) if (!covered(rel)) missing.push(`${f}: ${rel}`);
    }
    assert.deepEqual(missing, [], "add these to @reelsaw/server#test:unit inputs in turbo.json");
  });

  it("finds the root files the tests are known to read", () => {
    const named = fs.readdirSync(testDir).flatMap((f) => (f.endsWith(".ts") ? namedPaths(path.join(testDir, f)) : []));
    for (const rel of ["deploy/install.sh", "website/content/pricing.ts", "apps/web/src/App.tsx"]) assert.ok(named.includes(rel), rel);
  });
});
