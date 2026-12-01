#!/usr/bin/env node
// Fail when a curl that downloads a file (`-o <path>`) has no `--retry`. GitHub release and LFS
// downloads fail now and then with a 5xx or an odd status, and one such failure fails a whole CI
// run or image build. `--retry 3 --retry-all-errors` rides it out; the pinned sha256 still
// guards what lands. Probes (`-o /dev/null`) and POSTs (`-d`, `--data*`, `-X POST`) are skipped:
// a probe has its own loop and a POST may not be safe to repeat.
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";

const SCANNED = /(^|\/)Dockerfile[^/]*$|^\.github\/workflows\/[^/]+\.ya?ml$|\.sh$/;
const files = execFileSync("git", ["ls-files"], { encoding: "utf8" })
  .split("\n")
  .filter((f) => SCANNED.test(f));

const bad = [];
for (const file of files) {
  const lines = readFileSync(file, "utf8").split("\n");
  for (let i = 0; i < lines.length; i++) {
    if (/^\s*#/.test(lines[i]) || !/\bcurl\s/.test(lines[i])) continue;
    // The whole command: this line plus its backslash continuations.
    let cmd = lines[i];
    for (let j = i; /\\\s*$/.test(lines[j]) && j + 1 < lines.length; j++) cmd += ` ${lines[j + 1]}`;
    cmd = cmd.slice(cmd.search(/\bcurl\s/)).split(/\s(?:\||&&|;)\s/)[0];
    const output = cmd.match(/\s-o\s+("[^"]*"|'[^']*'|\S+)/);
    if (!output || /\/dev\/null/.test(output[1])) continue;
    if (/\s(-d|--data[\w-]*|-X\s+POST)\s/.test(cmd)) continue;
    if (!/\s--retry\s/.test(cmd)) bad.push(`${file}:${i + 1}`);
  }
}
if (bad.length) {
  console.error(`curl downloads without --retry (add \`--retry 3 --retry-all-errors\`):\n  ${bad.join("\n  ")}`);
  process.exit(1);
}
console.log("curl retries ok");
