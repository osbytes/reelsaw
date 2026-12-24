#!/usr/bin/env node
// Fail when a tracked markdown file links to a repo file that does not exist, or to a heading
// anchor (`page.md#some-heading`, `#some-heading`) that the target page does not have, and when
// the README outgrows its budget, and when an eval command in the docs names a bench profile
// (`--profiles a,b`) that eval/bench/models.json does not define (the runner refuses it), and when a
// hosted model the installer writes is not the one the docs give as the example (a retired model gets
// replaced in one place and not the other). Docs are split into pages under docs/ and pages move; a link
// to a heading that was renamed or moved away breaks silently on GitHub, and a README that keeps
// absorbing reference material stops being readable (it was 1,100 lines once). Reference text
// belongs on a docs/ page; the README links to it.
// External links (http, mailto) are not checked: that needs the network and flakes.
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, statSync } from "node:fs";
import path from "node:path";

const README_MAX_LINES = 200;
const SKIP = /(^|\/)(CHANGELOG\.md|node_modules\/)|^\.changeset\/|^apps\/[^/]+\/src\/locales\//;

const files = execFileSync("git", ["ls-files", "*.md"], { encoding: "utf8" })
  .split("\n")
  .filter((f) => f && !SKIP.test(f) && existsSync(f));

/** Text outside fenced code blocks and inline code, so examples are not read as links. */
const prose = (text) => text.replace(/^```[\s\S]*?^```/gm, "").replace(/`[^`\n]*`/g, "");

/** A heading's text without inline HTML tags, removed until none is left (a removal can join a new one). */
function withoutTags(text) {
  let prev;
  let out = text;
  do {
    prev = out;
    out = out.replace(/<[^<>]*>/g, "");
  } while (out !== prev);
  return out;
}

// GitHub's heading anchors: lower case, punctuation dropped, spaces to hyphens, repeats get -1, -2.
const anchorCache = new Map();
function anchors(file) {
  if (anchorCache.has(file)) return anchorCache.get(file);
  const seen = new Map();
  const set = new Set();
  for (const [, heading] of prose(readFileSync(file, "utf8")).matchAll(/^#{1,6}\s+(.+?)\s*#*\s*$/gm)) {
    const base = withoutTags(heading)
      .replace(/\[([^\]]*)\]\([^)]*\)/g, "$1")
      .toLowerCase()
      .replace(/[^\p{L}\p{N}\s_-]/gu, "")
      .replace(/\s/g, "-");
    const n = seen.get(base) ?? 0;
    seen.set(base, n + 1);
    set.add(n ? `${base}-${n}` : base);
  }
  for (const [, id] of readFileSync(file, "utf8").matchAll(/<a\s+(?:name|id)="([^"]+)"/g)) set.add(id);
  anchorCache.set(file, set);
  return set;
}

const bad = [];
for (const file of files) {
  const text = prose(readFileSync(file, "utf8"));
  const targets = [
    ...[...text.matchAll(/\]\(([^)\s]+)(?:\s+"[^"]*")?\)/g)].map((m) => m[1]),
    ...[...text.matchAll(/\s(?:href|src|srcset|poster)="([^"]+)"/g)].map((m) => m[1]),
  ];
  for (const target of targets) {
    if (/^[a-z][a-z0-9+.-]*:/i.test(target)) continue; // http:, mailto:, …
    const [rel, anchor] = target.split("#");
    const resolved = rel ? path.posix.normalize(path.posix.join(path.posix.dirname(file), decodeURI(rel))) : file;
    if (resolved.startsWith("..") || !existsSync(resolved)) {
      bad.push(`${file}: ${target} (no such file)`);
      continue;
    }
    if (anchor && resolved.endsWith(".md") && statSync(resolved).isFile() && !anchors(resolved).has(anchor.toLowerCase()))
      bad.push(`${file}: ${target} (no heading with that anchor in ${resolved})`);
  }
}

// commands live in code blocks, so this reads the raw text, not prose()
const profiles = Object.keys(JSON.parse(readFileSync("eval/bench/models.json", "utf8")).profiles);
for (const file of files) {
  for (const [, list] of readFileSync(file, "utf8").matchAll(/--profiles[ =]([A-Za-z0-9_,.-]+)/g))
    for (const name of list.split(","))
      if (name && !profiles.includes(name)) bad.push(`${file}: --profiles ${name} (eval/bench/models.json defines no such profile)`);
}

const installerModels = [...readFileSync("deploy/install.sh", "utf8").matchAll(/LLM_DEFAULT=([a-z]+:[^\s;]+)/g)].map((m) => m[1]);
if (!installerModels.length) bad.push("deploy/install.sh: no LLM_DEFAULT=provider:model found; update this check with the script");
for (const file of ["docs/MODELS.md", "docs/CONFIG.md"])
  for (const model of installerModels)
    if (!readFileSync(file, "utf8").includes(`\`${model}\``)) bad.push(`${file}: does not name ${model}, which deploy/install.sh writes`);

const readmeLines = readFileSync("README.md", "utf8").split("\n").length;
if (readmeLines > README_MAX_LINES)
  bad.push(`README.md: ${readmeLines} lines, over the ${README_MAX_LINES}-line budget; move the detail to a docs/ page and link it`);

if (bad.length) {
  console.error(`markdown links:\n  ${bad.join("\n  ")}`);
  process.exit(1);
}
console.log(`doc links ok (${files.length} files; README ${readmeLines}/${README_MAX_LINES} lines)`);
