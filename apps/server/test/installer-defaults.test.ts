/**
 * What the installers (deploy/install.sh, deploy/install.ps1) write for a new install, and what the development
 * compose file publishes. A VPS install is reachable from the internet between `compose up` and the operator's first
 * sign-up, so the defaults must hold on their own: sign-ups after the first account (the admin) wait for approval,
 * the web port listens on 127.0.0.1, the database password has no fallback, model prompts (transcript text) are not
 * logged, and the MinIO console is not on the LAN. Reads the scripts as text; no Docker needed.
 * Also: both scripts and the Unraid template offer the same hosted models, so replacing a retired one in one place and
 * not the others fails here (`scripts/check-doc-links.mjs` holds the docs to the same list).
 * node --import tsx --test test/installer-defaults.test.ts
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

const root = path.join(import.meta.dirname, "..", "..", "..");
const read = (p: string) => fs.readFileSync(path.join(root, p), "utf8");
const sh = read("deploy/install.sh");
const ps = read("deploy/install.ps1");
const between = (s: string, start: RegExp, end: RegExp) => {
  const a = s.search(start);
  assert.ok(a >= 0, `no ${start}`);
  const rest = s.slice(a);
  const b = rest.slice(1).search(end);
  return rest.slice(0, b < 0 ? undefined : b + 1);
};
/** the generated .env (bash heredocs from `umask 077` to `> .env`; the PowerShell `$lines` up to Write-Lf '.env') */
const envOf = {
  "install.sh": between(sh, /umask 077/, /\} > \.env/),
  "install.ps1": between(ps, /\$lines = @\(/, /Write-Lf '\.env'/),
};
const composeOf = {
  "install.sh": between(sh, /cat > docker-compose\.yml <<'YAML'/, /^YAML$/m),
  "install.ps1": between(ps, /\$composeYaml = @'/, /^'@$/m),
};
const active = (text: string, re: RegExp) => text.split("\n").filter((l) => re.test(l) && !/^\s*['"]?#/.test(l));

describe("installer defaults", () => {
  for (const [name, env] of Object.entries(envOf)) {
    it(`${name}: sign-ups wait for approval and model prompts are not logged`, () => {
      assert.match(env, /SIGNUP_MODE=approval/);
      assert.doesNotMatch(env, /SIGNUP_MODE=open/);
      assert.deepEqual(active(env, /LLM_TRACE=(logs|langfuse)/), [], "LLM_TRACE stays off unless the operator turns it on");
      assert.match(env, /BIND_ADDRESS=\$Bind|BIND_ADDRESS=\$BIND/);
    });
  }
  it("both installers listen on 127.0.0.1 unless told otherwise", () => {
    assert.match(sh, /BIND="\$\{REELSAW_BIND:-127\.0\.0\.1\}"/);
    assert.match(ps, /\$Bind\s+= Opt 'REELSAW_BIND' '127\.0\.0\.1'/);
  });
  for (const [name, compose] of Object.entries(composeOf)) {
    it(`${name}: the compose file binds the web port to BIND_ADDRESS and has no default database password`, () => {
      assert.match(compose, /"\$\{BIND_ADDRESS:\+\$\{BIND_ADDRESS:-\}:\}\$\{PORT:-3000\}:3000"/);
      assert.doesNotMatch(compose, /POSTGRES_PASSWORD:-/);
      assert.match(compose, /POSTGRES_PASSWORD:\?/);
    });
  }
  it("the development compose file publishes MinIO on 127.0.0.1 only", () => {
    const minio = between(read("docker-compose.yml"), /^ {2}minio:$/m, /^ {2}\w[\w-]*:$/m);
    const ports = active(minio, /^\s+- "[^"]*:900[01]"$/);
    assert.equal(ports.length, 2);
    for (const p of ports) assert.match(p, /"127\.0\.0\.1:/);
  });
});

describe("hosted models the installers offer", () => {
  const defaults = (text: string, re: RegExp) => Object.fromEntries([...text.matchAll(re)].map(([, provider = "", model = ""]) => [provider, model]));
  const shDefaults = defaults(sh, /^\s+(\w+)\)\s+KEY_VAR=\w+;\s+LLM_DEFAULT=([^\s;]+)/gm);
  const psDefaults = defaults(ps, /^\s+'(\w+)'\s+\{ \$KeyVar = '\w+';\s+\$LlmDefault = '([^']+)'/gm);
  it("install.sh and install.ps1 write the same model for each provider", () => {
    assert.deepEqual(Object.keys(shDefaults).sort(), ["anthropic", "gateway", "google", "groq", "openai"]);
    assert.deepEqual(psDefaults, shDefaults);
  });
  for (const [provider, model] of Object.entries(shDefaults)) {
    const name = model.slice(model.search(/[^:/]+$/));
    it(`${provider}: the menu line names ${name}`, () => {
      assert.ok(
        sh.split("\n").some((l) => l.includes(`"${provider}|`) && l.includes(name)),
        "install.sh",
      );
      assert.ok(
        ps.split("\n").some((l) => l.includes(`@('${provider}',`) && l.includes(name)),
        "install.ps1",
      );
    });
  }
  it("the Unraid template gives the same models for the direct providers", () => {
    const xml = read("deploy/stores/unraid/reelsaw.xml");
    for (const [provider, model] of Object.entries(shDefaults)) if (provider !== "gateway") assert.ok(xml.includes(model), model);
  });
});
