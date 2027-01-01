/**
 * Every MCP tool has a CLI command over the same service code, or says here why it has none (AGENTS.md: a feature ships
 * over MCP and the CLI). The type makes a new tool fail the typecheck until it is listed; the test checks that each
 * command named here is one the CLI documents. docs/CLI.md is generated from the same list.
 * Run: node --import tsx --test test/cli-surfaces.test.ts
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import type { ToolName } from "../src/mcp-tools.js";

/** The command (with its subcommand, where it has one), or `{ none: why }`. */
const CLI_OF: Record<ToolName, string | { none: string }> = {
  add_asset: "library add",
  add_font: "fonts add",
  add_transcript_correction: "correct-transcript",
  add_transcript_cut: "cut-transcript",
  apply_framing: "apply-framing",
  apply_layer_template: "templates apply",
  asset_usage: "library usage",
  billing_checkout_url: { none: "a payment page the account opens itself" },
  billing_portal_url: { none: "a payment page the account opens itself" },
  check_for_update: "version",
  check_model_retirements: "models retirements",
  check_source: "check-source",
  clear_media_links: "media-links clear",
  create_clip: "create-clip",
  create_project: "create-project",
  create_webhook: { none: "gap: the CLI lists, tests and turns endpoints on or off, and does not add one" },
  delete_asset: "library delete",
  delete_clip: "delete-clip",
  delete_clips: "delete-clips",
  delete_layer_template: "templates delete",
  delete_project: "delete-project",
  delete_projects: "delete-projects",
  delete_webhook: { none: "gap: see create_webhook" },
  dismiss_failures: "dismiss-failures",
  export_decisions: "decisions export",
  export_project: "export",
  extend_project: "extend-project",
  forget_decisions: "decisions forget",
  get_billing: "billing",
  get_clip: "clip",
  get_clip_captions: "captions",
  get_email_preferences: "email-prefs",
  get_failure: "failure",
  get_instance_settings: "settings",
  get_locale_preferences: "locale-prefs",
  get_media_links: "media-links create",
  get_project: "status",
  get_project_defaults: "project-defaults",
  get_project_events: "events",
  get_project_transcript_file: "transcript-file",
  get_queue: "queue",
  get_transcript: "transcript-file",
  import_transcript: "import-transcript",
  list_decisions: "decisions",
  list_deleted: "deleted",
  list_failures: "queue",
  list_fonts: "fonts",
  list_languages: "languages",
  list_layer_templates: "templates list",
  list_media_links: "media-links",
  list_models: "models",
  list_projects: { none: "gap: `stuck` lists unfinished projects only" },
  list_releases: "releases",
  list_signup_rules: "signup-rules",
  list_transcript_flags: "flags",
  list_upgrade_work: "upgrade-work",
  list_users: "users",
  list_webhook_deliveries: "webhooks deliveries",
  list_webhooks: "webhooks",
  list_workers: "workers",
  manage_signup_rules: "signup-rules",
  manage_users: "users-bulk",
  post_clip: "social post",
  purge_asset: "library purge",
  purge_clip: "purge-clip",
  purge_layer_template: "templates purge",
  purge_project: "purge-project",
  reanalyze_project: "reanalyze",
  refine_project: "refine",
  remove_fonts: "fonts rm",
  report_issue: "report",
  rerender_clip: "rerender",
  rerender_clips: "rerender",
  rerender_projects: "rerender-projects",
  resend_webhook_delivery: "webhooks resend",
  restore_asset: "library restore",
  restore_clip: "restore-clip",
  restore_layer_template: "templates restore",
  restore_project: "restore",
  retry_failures: "retry-failures",
  retry_project: "retry",
  retry_projects: "retry-projects",
  review_transcript_flags: "review-flags",
  revoke_media_link: "media-links revoke",
  rotate_webhook_secret: { none: "gap: see create_webhook" },
  save_layer_template: "templates save",
  search_assets: "library search",
  search_clips: { none: "gap: clips are found through their project (`status`)" },
  set_clip_bumpers: "clip-bumpers",
  set_default_bumper: "library default",
  set_email_preferences: "email-prefs",
  set_instance_settings: "settings",
  set_learning: "decisions learning",
  set_locale_preferences: "locale-prefs",
  set_project_bumpers: "project-bumpers",
  set_project_defaults: "project-defaults",
  set_project_source_text: "source-text",
  set_user_queue_priority: "limits",
  set_user_resources: "limits",
  start_upgrade_work: "start-upgrade-work",
  test_model: "test-model",
  test_webhook: "webhooks test",
  update_asset: "library update",
  update_clip: "update-clip",
  update_layer_template: "templates set",
  update_project: "update-project",
  update_project_style: "update-style",
  update_webhook: "webhooks enable",
  wait_for_project: { none: "a wait for agents that cannot watch a page; `status` shows where a project is" },
};

const cli = readFileSync(new URL("../src/cli.ts", import.meta.url), "utf8");
const header = cli.slice(cli.indexOf("\n * Commands"), cli.indexOf("\n */"));
/** Each command's lines in the header, joined: its usage and description. */
const documented = new Map<string, string>();
for (const entry of header.split(/\n \* {3}(?=\S)/).slice(1)) {
  const name = entry.split(/\s/, 1)[0] ?? "";
  documented.set(name, `${documented.get(name) ?? ""} ${entry}`);
}

describe("MCP tools on the CLI", () => {
  it("names a documented command for every tool", () => {
    const missing = Object.entries(CLI_OF).flatMap(([tool, c]) => {
      if (typeof c !== "string") return [];
      const [name = "", sub] = c.split(" ");
      const entry = documented.get(name);
      const ok = entry !== undefined && (!sub || new RegExp(`(?<![\\w-])${sub}(?![\\w-])`).test(entry));
      return ok ? [] : [`${tool}: no \`reelsaw ${c}\` in the header of src/cli.ts`];
    });
    assert.deepEqual(missing, []);
  });
  it("says why a tool has no command", () => {
    for (const [tool, c] of Object.entries(CLI_OF)) if (typeof c !== "string") assert.ok(c.none.length > 20, `${tool}: say why`);
  });
});

describe("command flags", () => {
  it("are not read past bumperArgs, which refuses any flag it does not know", () => {
    // apply-framing documented --at, --keep-overrides and --no-rerender and failed on each with "unknown option"
    const bodies = cli
      .slice(cli.indexOf("const commands: Record<"))
      .split(/\n {2}async (?=["\w])/)
      .slice(1);
    const strict = bodies.map((b) => b.slice(0, b.indexOf("\n  },"))).filter((b) => /bumper(?:Api|Args)\(/.test(b));
    assert.ok(strict.length >= 4, "the commands that use bumperArgs were not found");
    for (const b of strict)
      assert.doesNotMatch(b, /\bflag\("|args\.includes\("--/, `${b.slice(0, b.indexOf("("))}: use ownerApi for a command with its own flags`);
  });
});
