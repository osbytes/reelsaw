# MCP: drive Reelsaw from an agent

Connect Claude, Cursor or a script, authenticate, download clips, automate with webhooks, and the full tool list.

## Connect

Reelsaw is an MCP server (Model Context Protocol, Streamable HTTP) at `/api/mcp`. It speaks the
2026-07-28 protocol and every 2025 revision (2024-10-07 through 2025-11-25), so newer and older
clients both connect; `reelsaw mcp` (stdio) does the same. With
`MCP_OAUTH=true` (on at app.reelsaw.com), a client needs only the address: you sign in and approve
it in the browser, and **Settings → API keys and MCP** shows the command and connector address.

```bash
claude mcp add --transport http reelsaw https://your-host/api/mcp   # then /mcp in Claude Code to sign in
```

In claude.ai or Claude Desktop, add a custom connector with the same address.

## Downloading clips from an agent

A connector's sign-in stays with the client: the agent's own
shell never holds it, and the file routes (`/media/…`, `export.zip`) take API keys and the app's
session only. So an agent signed in through a connector downloads with share links:
`export_project` returns one for the zip by default (`share: false` asks for the keyed link), and
`get_media_links` gives one per clip. If the download still fails with **403**, that answer comes
from the client's sandbox, not Reelsaw (which answers 401 or 404): allow the Reelsaw host (for
example `app.reelsaw.com`) in the client's network allowlist; in Claude, that is Settings →
Capabilities → domain allowlist for code execution.

## API keys

Scripts, and clients that cannot sign in, use an API key. Create one in **Settings → API keys and
MCP** (shown once) and point the client at it:

```bash
claude mcp add --transport http reelsaw https://your-host/api/mcp --header "Authorization: Bearer rs_…"
```

```json
{ "mcpServers": { "reelsaw": { "type": "http", "url": "https://your-host/api/mcp", "headers": { "Authorization": "Bearer rs_…" } } } }
```

### Key permissions

A key acts as you, with one exception: the instance-administration tools
(every tool marked *Admins only* in the table below, such as `get_instance_settings`,
`set_instance_settings`, `list_users`, `manage_users`, `set_user_resources`, and instance-wide
`report_issue`) need a key
created with **Allow instance administration (admin tools over MCP)**, a checkbox admins see in
Settings. Keys are created without it by default, and a key that lacks it is refused with "This
key cannot change instance settings". Keys created before permissions existed were given the administration grant when the
database upgraded, so they keep working; it shows on the key in Settings, where you can revoke it
or replace the key. A key with no permission record is never an administrator.
Connectors that sign in through OAuth (`MCP_OAUTH=true`) never get the admin tools, whoever
signs in.

## Over stdio and from the MCP registry

Clients that launch a command instead of calling a URL with a header (Claude Desktop without
`MCP_OAUTH`, Cursor's stdio entries) use `reelsaw mcp`: the same tools over stdio, forwarded to a
running instance. It needs no database or models, only `REELSAW_URL` (default: the app in the same
container) and `REELSAW_API_KEY`:

```json
{ "mcpServers": { "reelsaw": { "command": "docker", "args": ["exec", "-i", "-e", "REELSAW_API_KEY=rs_…", "reelsaw-app-1", "reelsaw", "mcp"] } } }
```

Reelsaw is listed on the [MCP registry](https://registry.modelcontextprotocol.io) as
`io.github.osbytes/reelsaw` (`server.json`, published on every release), so registry-aware clients
can install the bridge from the image without a running container to exec into:

```json
{ "mcpServers": { "reelsaw": { "command": "docker", "args": ["run", "-i", "--rm", "-e", "REELSAW_URL=https://your-host", "-e", "REELSAW_API_KEY=rs_…", "ghcr.io/osbytes/reelsaw", "reelsaw", "mcp"] } } }
```

## Automation: n8n, Make, Zapier and webhooks

Automation tools can call the same endpoint without an MCP client: it is stateless and answers plain
JSON, so a `tools/call` POST is one HTTP request. [docs/n8n](n8n/README.md) has ready-made n8n
workflows that clip every new upload on a YouTube channel and, on the signed `project.done` webhook,
queue each clip in Buffer (or upload it to YouTube Shorts), with a polling variant for an n8n that
cannot receive webhooks, [docs/make](make/README.md) builds the same pipeline from Make's own modules
(MCP Client and Custom webhook), and [integrations/zapier](../integrations/zapier/README.md)
is the source of a Zapier app built on the same tools (instant triggers through `create_webhook`). To be told when clips are ready instead of
waiting, add a webhook (`create_webhook`, or Settings → Webhooks) and verify each delivery with any
Standard Webhooks library:

```js
import { Webhook } from "standardwebhooks";
const event = new Webhook(process.env.REELSAW_WEBHOOK_SECRET).verify(rawBody, request.headers); // throws if forged or stale
if (event.type === "project.done") for (const clip of event.data.clips) console.log(clip.title, clip.shareUrl);
```

## Tools

The tools (generated from `apps/server/src/mcp-tools.ts`; each tool's full description and input
schema say what it returns, whether it runs in the background and which neighbour to use instead):

<!-- generated:mcp-tools -->
| Tool | What it does |
| --- | --- |
| `list_projects` | Your projects, most recently updated first (the Projects page). |
| `get_project` | One of your projects: status, settings, effective intro/outro, transcript summary, and every clip (id, title, hook, bounds, score, status, download links); replacedClips lists deleted or replaced clips for restore_clip; partial (non-null): only the video's start was processed (extend_project clips more); retention: when old files go (null = kept). |
| `check_source` | Before create_project: would this video be accepted now? |
| `create_project` | Start clipping a video from a URL (anything yt-dlp fetches) or a file you uploaded: POST /api/upload with the file as the body, header x-filename and your API key as Authorization: Bearer, then pass the uploadId it returns. |
| `update_project` | Rename a project, keep it from retention and/or change its saved settings (focus, instructions, clip length, maxClips, caption style, framing, pauses, refineEntities, refineDisfluency, disfluencyLlm, refineScenes); only the fields you pass change. |
| `wait_for_project` | Block until the project is done or failed, or timeoutSeconds pass. |
| `get_transcript` | The project's transcript as timed lines "[m:ss] text", optionally only a time range. |
| `get_clip_captions` | The captions of a clip's last render as an SRT or WebVTT file: the same lines and times as the video (intro included), even when the style has captions off. |
| `get_project_transcript_file` | The project transcript as an SRT or WebVTT subtitle file, one cue per transcript segment, in source-video seconds. |
| `import_transcript` | Use an SRT or WebVTT file as the project's transcript instead of transcribing: right after create_project (only the video is fetched) or on a done or failed project (it then re-cleans the transcript and picks clips again; accepted and rejected fixes, cuts and corrections on the old transcript are lost for good). |
| `search_clips` | Find your clips and projects by words in their title, hook or caption (every word must match; case-insensitive, typo-tolerant; best first). |
| `get_project_events` | The project's pipeline history, newest first (the same events the Activity panel shows; live progress ticks are not stored): stage starts and completions, clip renders, retries, failures with reasons. |
| `get_clip` | One clip in full: text, bounds, scores, emphasis, layers, render diagnostics, links, and what the next render will use with where each comes from: style { own, effective, from: clip\|project\|default }, framing { own, effective: { mode, adjust, sections }, from }, bumpers { own, effective } (intro/outro), punchIns { on, scale, lastRender } (key-word zooms), teaser (cold open), teaserSuggestion, posts (where post_clip posted it). |
| `update_clip` | Edit one clip (3 s-10 min): only the fields you pass change; style, layoutSections and layers replace the whole value (null = project's / none). |
| `create_clip` | Add a clip from a time range of the source (needs a transcript). |
| `delete_clip` | Delete one clip of a live project; a render in progress stops. |
| `delete_clips` | Delete several clips of one live project in one step (the selection bar's Delete); renders in progress stop. |
| `rerender_clip` | Queue one clip for rendering again (after rerender: false edits, a failure, or an intro/outro change). |
| `rerender_clips` | Queue several clips of one project for rendering again in one step (after edits or failures). |
| `get_media_links` | Links anyone can download without an Authorization header, for a scheduler (Buffer, Metricool), Instagram's video_url, Zapier/Make or a person. |
| `list_media_links` | Your share links, newest first. |
| `revoke_media_link` | Turn share links off now: one (linkId), a clip's (clipId), a project's (projectId) or all of yours (all: true). |
| `clear_media_links` | Delete your revoked and expired share links from the list (they are deleted anyway some days after they stopped). |
| `list_webhooks` | Your webhook endpoints. |
| `create_webhook` | Subscribe a URL to events: project.created, project.done (with every clip, share links and the zip), project.failed, clip.done (also re-renders), clip.failed. |
| `update_webhook` | Change a webhook's url, events or description, or turn it on or off (enabled). |
| `delete_webhook` | Remove a webhook (unsubscribe); nothing more is sent to it and its delivery log goes with it. |
| `rotate_webhook_secret` | A new signing secret for a webhook. |
| `test_webhook` | Send a webhook.test delivery now and wait for the answer. |
| `list_webhook_deliveries` | The delivery log, newest first. |
| `resend_webhook_delivery` | Send a delivery again (a new series of attempts, same webhook-id and body, signed afresh). |
| `post_clip` | Post rendered clips to the user's connected YouTube, TikTok, Instagram, Facebook, X, LinkedIn or Threads accounts, now or at a time; manage those accounts. |
| `export_project` | A download link for a zip of the project's rendered clips with YouTube/TikTok metadata; a share link that needs no sign-in by default for connectors signed in through OAuth. |
| `report_issue` | A download link for an issue-report zip (the same file Report an issue in the app saves; admins may include instance-wide diagnostics). |
| `extend_project` | Process more of a video. |
| `list_upgrade_work` | After a plan change: your other projects it could improve. |
| `start_upgrade_work` | Start the picked projects from list_upgrade_work: finish clips the rest of each video as far as the minutes go (like extend_project), rerender renders each project's watermarked clips again without the watermark. |
| `retry_project` | Resume a failed or stopped project where it stopped (finished clips, transcript and source kept). |
| `retry_projects` | Resume several failed or stopped projects, each as retry_project does. |
| `rerender_projects` | Re-render every finished or failed clip of several projects, e.g. after a change to your default intro/outro. |
| `refine_project` | Re-run refine steps on the existing transcript: entities (name spelling), disfluency (filler and repeat cuts), scenes (shot cuts); all three when steps is omitted. |
| `reanalyze_project` | Pick clips again from the transcript, optionally with new settings. |
| `search_assets` | Find assets. |
| `add_asset` | Add from exactly one source: a public url or an uploadId (video, image, GIF, SVG or sound) becomes one of your library uploads; a search_assets catalog / provider hit (provider + externalId) materializes one instance-shared copy (checksum verified, license recorded; not listed in your library). |
| `update_asset` | Rename one of your own library items, replace its tags, or change how long a still image shows (deleted items too; shared catalog and provider items cannot be changed). |
| `delete_asset` | Delete one of your uploads: it leaves the library and your defaults and goes to Deleted. |
| `restore_asset` | Bring one of your deleted library items back (the id from delete_asset or list_deleted); restoring an item that is not deleted changes nothing. |
| `asset_usage` | Where a library item is used: as intro, outro, overlay or music on projects and clips (replaced clips left out), and in layer templates. |
| `set_default_bumper` | Make a library item your default intro or outro for projects you create from now on (assetId null clears it). |
| `set_project_bumpers` | Set one project's intro and/or outro: "default" (your current default), "none", or a library asset id; a slot left out is untouched, and introSec/outroSec are saved with the project. |
| `set_clip_bumpers` | Override the intro and/or outro of up to 200 clips of one project: "inherit" (follow the project), "none", or a library asset id; a slot left out is untouched. |
| `list_layer_templates` | Your layer templates (layers that fit any clip length, plus an optional intro / outro), newest change first; q, sort, dir as on the Templates page. |
| `save_layer_template` | Create a template from exactly one of clipId (that clip's layers: spanning = fill, touching the start = head, touching the end = tail, else anchored to the nearer edge; plus the intro and outro the clip renders with) or layers (each with a timing, see list_layer_templates; [] with bumpers = an intro / outro only template). |
| `update_layer_template` | Rename a layer template, replace its layers (the whole list, each with a timing) and/or replace its intro / outro (bumpers; null = it sets neither); a field left out is untouched. |
| `delete_layer_template` | Delete a template (it goes to Deleted) and drop it from your project defaults; clips that already got its layers keep them. |
| `restore_layer_template` | Bring back a deleted layer template (the id from list_layer_templates deleted or list_deleted). |
| `apply_framing` | Make one clip's framing the whole project's, for a recording whose layout never changes (a slide deck with a webcam tile, a fixed camera): the clip's section at `at` (else its first framed section) gives the mode and its nudge / subject / crop, which become the project's reframe and reframeAdjust; every clip's own sections are cleared (unless keepOverrides) and the finished clips re-render. |
| `apply_layer_template` | Write a template onto clips of one project (up to 200 clipIds, or all): its layers fitted to each clip's length, and the intro / outro it sets as each clip's own. |
| `delete_project` | Delete one of your projects and all its clips; work in progress stops. |
| `delete_projects` | Delete several of your projects in one step (the Projects page selection bar's Delete); work in progress stops. |
| `purge_project` | Permanently remove a deleted project and its files so the storage is freed (find it with list_deleted or list_projects deleted: true). |
| `restore_project` | Bring back a deleted project with its clips and files (find it with list_deleted or list_projects deleted: true); restoring a project that is not deleted changes nothing. |
| `restore_clip` | Bring back a deleted clip or one a re-analyze replaced (list_deleted or get_project → replacedClips); it keeps its number unless a live clip took it meanwhile, else it goes to the end of the project's clips. |
| `list_deleted` | Restorable deletes (the Deleted page): one newest-first list of projects, clips of live projects, library items and templates. |
| `purge_clip` | Permanently remove a deleted clip of a live project and its rendered file so the storage is freed (find it with list_deleted). |
| `purge_asset` | Permanently remove an already-deleted library upload and its files so the storage is freed (find it with list_deleted). |
| `purge_layer_template` | Permanently remove an already-deleted layer template (find it with list_deleted). |
| `check_for_update` | Admins only: is a newer Reelsaw published? |
| `list_releases` | Published Reelsaw versions from GitHub (reelsaw.com/releases): tag, date, a short summary and the change notes. |
| `get_instance_settings` | Admins only: the instance settings in force (sign-up mode, email verification, captcha, legal links, quotas, upload limits, retention, stall watchdog, update check, health details) and where each comes from. |
| `test_model` | Admins only: check that a model id works on this instance with one real call (same as Test under Settings → Models). |
| `check_model_retirements` | Admins only: the models in use and when their providers stop serving them, from the providers' own model lists (OpenAI, Anthropic, the AI Gateway, OpenRouter). |
| `list_models` | Admins only: the models each provider offers for language or transcription (the Settings → Models picker), a page per provider, the models in use first. |
| `list_workers` | Admins only: every Reelsaw process that has checked in (API, worker, combined app): CPU, memory, disk (free/total MB, -1 = unmeasurable); *Leased* = claimed by jobs in flight on its host, GPU, render slots, queues it listens on, and its jobs. |
| `get_failure` | Admins only: one failed project or clip (title, owner email, stage, full recorded reason, when). |
| `get_queue` | Admins only: how much work is queued and how fast it is picked up. |
| `list_failures` | Admins only: failed projects and clips across the instance (owner email, stage, cause, reason, when); retryable = Retry can help (platform causes only). |
| `retry_failures` | Admins only: retry matching failed projects and clips through the same lifecycle as retry_project / rerender_clip (never a raw queue poke). |
| `dismiss_failures` | Admins only: clear failures nobody will retry (a bad link, no audio) from list_failures. |
| `list_users` | Admins only: accounts, pending first then newest, with status, role, emailVerified, abuse flags, plan, last active and all-time usage. |
| `manage_users` | Admins only: approve, hold, suspend, reinstate or delete many accounts, by ids or every match of filter (as list_users). |
| `set_user_queue_priority` | Admins only: move one account's jobs ahead of (or behind) others. |
| `set_user_resources` | Admins only, hosted plans: the most cores and memory one account's jobs hold at once across every machine, replacing the plan's (Free 2 cores / 2400 MB up to Pro 8 / 9600). |
| `list_signup_rules` | Admins only: the sign-up rules in front of SIGNUP_MODE, oldest first (at most 500). |
| `manage_signup_rules` | Admins only: add and remove sign-up rules in one call (ids from list_signup_rules). |
| `list_fonts` | The fonts captions, hooks and text layers can use: built in, or uploaded by an admin. |
| `list_languages` | The spoken languages the transcription model in force takes: a code from here is settings.language (create_project, update_project, set_project_defaults; unset = detected). |
| `add_font` | Admins only: turn an upload (POST /api/upload with the file; .ttf, .otf, .woff, .woff2, up to 30 MB) into a font every account can pick. |
| `remove_fonts` | Admins only: remove uploaded fonts for good (ids from list_fonts; built-in fonts cannot be removed). |
| `set_instance_settings` | Admins only: change instance settings without a restart; every process applies them within seconds and the change is audited. |
| `get_email_preferences` | Which optional emails you get, by topic. |
| `set_email_preferences` | Turn topics of optional email on or off; omitted topics stay as they are. |
| `get_locale_preferences` | The language your emails, notices, errors and tool results are written in, and the time zone their dates are read in. |
| `set_locale_preferences` | Choose the language (a code from the shipped locales, or null to follow the browser) and IANA time zone (e.g. Europe/Berlin, or null) for your emails, notices, errors and tool results; omitted fields stay as they are. |
| `get_billing` | Hosted instances: your plan, subscription and billing period, the limits in force and where each comes from, this period's usage, the watermark, the plans on offer, and with a cancellation scheduled what Free will be once the plan ends: its limits, where you would be over them and what that refuses. |
| `billing_checkout_url` | Hosted instances: a Stripe Checkout URL for a plan (or, when the account already pays, the Billing Portal page that confirms the plan change). |
| `list_transcript_flags` | The fixes Reelsaw made or suggests in a project's transcript: misheard names, fillers and repetitions to cut, and your own cuts and corrections. |
| `review_transcript_flags` | Accept or reject suggested transcript fixes (ids from list_transcript_flags), optionally with your own replacement text for an accepted name fix. |
| `add_transcript_correction` | Make captions show "text" instead of the words spoken between startSec and endSec (a misheard name, say); the span must cover whole words. |
| `add_transcript_cut` | Remove the words spoken between startSec and endSec from the transcript, so captions and the rendered video skip them; the span must cover whole words. |
| `get_project_defaults` | The settings every new project starts with (Settings, Project defaults): language, vocabulary, instructions, focus, clip lengths, pauses, caption look and refine steps. |
| `set_project_defaults` | Replace the settings every new project starts with; existing projects keep theirs. |
| `set_project_source_text` | Hide or keep text burned into the source video (captions, logos) for the whole project: hide covers it, keep leaves it, always shows it. |
| `update_project_style` | Change the caption/hook look and fades of a whole project (font from list_fonts, colors, size, position, words per line, fadeIn/fadeOut, bumperTransition, punchIn zooms). |
| `list_decisions` | Your decision log: what you accepted, rejected, cut, corrected, edited, deleted or restored, newest first, kept after a project is deleted so Reelsaw learns from it. |
| `export_decisions` | A page of your decision log in export form, oldest first, for evals. |
| `forget_decisions` | Delete entries from your decision log so Reelsaw stops learning from them: one project's (projectId, live or already deleted forever) or, without projectId, all of them. |
| `set_learning` | Whether Reelsaw records your decisions (accepts, rejects, cuts, clip edits) to learn from (Settings → Learning, on by default). |
| `billing_portal_url` | Hosted instances: a Stripe Billing Portal URL to see invoices, change the card or cancel at period end. |
<!-- /generated -->

`get_project` / `get_clip` show each clip's effective intro/outro and where it comes from.
They call the same tRPC procedures as the web app, so ownership checks and
validation are identical (`apps/server/src/mcp.ts`; the catalogue both transports advertise is
`apps/server/src/mcp-tools.ts`). The same key also authenticates tRPC
(`/api/trpc/*`), uploads and media downloads, so an agent can fetch the rendered clips. Keys are
hashed at rest (`@better-auth/api-key`); revoke them from Settings.
