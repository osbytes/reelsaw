# Clip rights: what the creator says about clipping (spike)

Status: in progress. Four providers run after ingest and store a report on `sourceMeta.rights`; a daily job keeps an
index of paid clipping campaigns (Content Rewards); creator-level answers are cached per channel. The project page,
`get_project` (`clipRights`) and `update_project` (`clipRightsDismissed`) show a clear answer and let the owner hide it
per channel. Nothing blocks a project on it.

## What it is for

Before someone posts clips of another creator's video, tell them what that creator (or the platform) has said about
it: a reuse licence, an invitation ("clip my streams", a paid clipping campaign), or a refusal ("no reuploads"). It
**informs, never decides**. No source can promise "no consequences": Content ID, a takedown, or a platform's
reused-content rules act on their own. `unstated` (nothing found) is never shown as permission.

## Design

- `apps/server/src/rights/signals.ts`: the types (`RightsSignal`, `RightsReport`, `RightsProvider`), `sourceFacts`
  (the facts ingest stored), and the pure `summarize` / `rankSignals`.
- `apps/server/src/rights/providers/`: one file per source, listed in `providers/index.ts`. A provider is
  `{ id, applies(facts), collect(facts, deps, signal) }` and returns signals of `stance` `allows | forbids` and
  `strength` `license` (a grant the platform records) › `statement` (the creator's own words) › `listing` (a third
  party says so). **Adding a source is a file and a line**: the runner, storage, verdict and surfaces don't change.
- `apps/server/src/rights/collect.ts`: runs every provider side by side, each with its own deadline; a provider that
  throws or hangs is recorded `failed` beside the others' signals. Only the job's own abort stops the whole report.
- `apps/server/src/rights/handler.ts`: `checkClipRights` on `stage.completed` (stage `ingest`), keyed
  `rights:<projectId>`, coalesced. Off the pipeline's path: a slow source never delays clips. It writes
  `source_meta || {rights}` in one statement, only while `videoId` still matches, and skips a report already
  collected for the same video and `RIGHTS_VERSION`.
- `apps/server/src/rights/refs.ts`: one spelling per channel and video across sites (`<site>:channel:<id>`,
  `<site>:handle:@name`, `<site>:video:<id>`, the site being the registrable domain), so a link in a campaign brief
  and a project's source meet in one indexed column. Both sides come from yt-dlp's answer (`refsFromInfo`): ingest
  stores `channel_id`, `uploader_id` and `channel_url`, and the campaign refresh resolves each brief link through
  yt-dlp (`campaigns/resolve.ts`, generic extractor off, answers kept a month in `rights_url_refs`), so a `/c/Name` or
  `@handle` link reaches the channel's `UC…` id and any of yt-dlp's ~1,800 sites needs no code. The URL-shape parser
  (`refsFromUrl`) is the fallback when yt-dlp cannot answer (an offline Twitch channel).
- Verdict: `allows`, `forbids`, `mixed` (sources disagree: shown, never resolved by strength), `unstated`.
- Model output is verified: the creator-statement provider keeps a statement only if its quote is really in the
  description, and the model marks whether the words are `explicit` (they plainly grant or refuse reuse) or only
  friendly ("share this video!").

### What is shown

`clipRightsNotice` (`@reelsaw/shared`) is the one rule, used by the project page and `get_project`: a notice only when
every signal agrees, no source failed, and at least one signal is strong on its own (a licence, a paid campaign, or an
explicit statement). Sources that disagree, nothing found, a source that could not be read, or only vague wording show
nothing. An invitation needs no attention until someone wants the terms, so it is a chip in the project's header line
("Clipping invited", "Paid clipping campaign") that opens a popover; a refusal is a line beside the source (in the
Activity tab on phones). Both are built from the signal's fields, so they are translated: the campaign and its rate,
the licence, or the creator's quote, with a link to where it was said.

The owner can hide it with a reason: "This is my channel", "I have the creator's permission", or "Don't show this for
this channel". The answer is kept per account per channel (`rights_dismissals`, keyed by the report's `channelRef`, or
the project when the source has no channel), so it covers every project from that channel; a toast offers Undo.
`get_project` still returns the notice with `dismissed` set, so an agent knows why the screen is quiet;
`update_project { clipRightsDismissed: reason | null }` sets or clears it.

### Two kinds of data, two ways in

| | Seeded (daily job) | Lazy (first project that needs it) |
|---|---|---|
| What | Campaign marketplaces: few sites, finite listings, and the only way to answer "does this creator have a campaign?" | Per-creator pages (About page, later pinned comment, Twitch panels): too many to seed, and they go stale |
| Where | `rights_campaigns` + `rights_campaign_refs` | `creator_rights` (ref, provider) |
| How | `rights/campaigns/refresh.ts`: queue `rights.campaigns`, cron `23 5 * * *` UTC; per site: list, read new or changed listings newest first (400 per run, one page a second), replace each campaign's refs, end the ones no longer listed | The runner: a provider with `creator: { ttlMs }` is answered from the cache under the channel's strongest ref while fresh; otherwise it looks and stores the answer (nothing found included; a failure is not stored). An older look never overwrites a newer one |
| Turned on by | `CLIP_RIGHTS_CAMPAIGNS_ENABLED` (runtime setting, off by default: it fetches third-party pages) | always (the About page is one yt-dlp call per channel per week) |
| Retention | ended campaigns purged after 180 days | entries purged 30 days after they expire |

Adding a marketplace is a `CampaignSite` (`list`, `read`) in `rights/campaigns/` and a line in `CAMPAIGN_SITES`.
Adding a lazy creator source is a provider with `creator: { ttlMs }`. Per-video sources stay on the project.

Shared across accounts: both tables hold public facts about public channels, so one row serves everyone on an
instance. Self-hosted instances build their own; hosted could later publish the index as a feed.

## Sources

Ranked by how much the signal is worth and what it costs to read. ✅ = built in this spike.

### Platform licence fields (strength: license)

| Source | Where | Notes |
|---|---|---|
| ✅ YouTube licence | yt-dlp `license` | "Creative Commons Attribution" (allowed, with credit) or standard (no signal). Rare but legally meaningful. |
| ✅ Vimeo licence | yt-dlp `license` | CC variants incl. NoDerivs (forbids: a clip is a derivative) and NonCommercial (condition). |
| Internet Archive | item metadata `licenseurl` | Common for public-domain and CC footage. |
| PeerTube | video API `licence` | Federated; licence is a first-class field. |
| Wikimedia Commons | file page licence templates | Footage reused in clips. |
| Podcasting 2.0 RSS | `<podcast:license>` tag | Many video podcasts publish an RSS feed; the tag is machine-readable. |
| Embedded file metadata | C2PA / IPTC / XMP rights fields in the downloaded file | Usually stripped by platforms; cheap to read with ffprobe/exiftool when present. |

### The creator's own words (strength: statement)

| Source | Where | Notes |
|---|---|---|
| ✅ Video description | yt-dlp `description` | Model reads it in any language; quote verified. |
| ✅ Channel About page | yt-dlp on `channel_url` with `--flat-playlist --playlist-items 0` (the channel's `description`, no video list) | Standing policy ("all my streams are free to clip"). Same prompt and quote check; cached per channel for a week. YouTube only so far. |
| Pinned comment | yt-dlp `--write-comments` (first comment, `is_pinned`) | Creators often pin "clippers: tag me / join my program". |
| Channel links | About-page links to a clipping Discord, a Whop/Content Rewards campaign, a "clip guidelines" doc | Follow one hop into a known campaign platform (below). |
| Twitch channel panels / About | Twitch GQL (no official Helix field) | Panels often state clip rules. |
| Kick / Rumble channel bio | page scrape | Same pattern, less structure. |
| Creator's social bio | X, Instagram, TikTok bio | Low priority: scraping limits and weak tie to a given video. |

### Paid clipping campaigns (strength: listing, stance: allows with conditions)

A live campaign for the creator is a strong "allows", with conditions (platforms, hashtags, credit, payout rules).

| Source | What is readable | Notes |
|---|---|---|
| ✅ **Content Rewards** (contentrewards.com) | `sitemap.xml` lists every public `/c/campaigns/<uuid>` with `lastmod` (739 on 2026-12-01). Each page streams its TanStack Query cache in the Next.js RSC payload; the `["campaigns","detail",<id>]` entry has name, status, organization, `configuration.payoutModel` (platform, cents per 1K views) and the brief's description. `robots.txt` allows `/c/`, disallows `/api/` (never called). | The creator's channel appears as links in the description ("Content to clip: https://www.twitch.tv/…"); we index those as refs. The brief's references and rules need a login and are not read. Most campaigns are brands (an app, a product) and name no channel; creator campaigns do (a live run found one naming YouTube, Kick and TikTok handles). The organisation is often an agency, not the creator, so it is shown, never matched on. Run by Content Rewards Inc., independent of Whop (Whop processes payouts). A layout change makes pages unreadable, which the refresh logs as a warning instead of storing wrong data. |
| Whop (older Content Rewards campaigns) | Whop-hosted campaign pages | Campaigns on the older Whop experience. |
| Vyro | Public campaign list on its homepage | Large creator campaigns (e.g. MrBeast). |
| Clipping.net | Campaign listings | Often view floors before payout. |
| ClipFarm | Campaign marketplace | Creator-set rates. |
| Ssemble Clip Rewards | Creator-side programme pages | Streamers, YouTubers, podcasters. |
| ClipAffiliates and similar agencies | Client lists / case studies | Agencies run campaigns for named creators; less structured. |

Each is a `CampaignSite` feeding the one campaign index; the `campaign-listing` provider reads it, so per-project
lookups are a database query, not a crawl. Only `status = "active"` campaigns that are still listed count.

### Risk signals (not permission: a future `kind: "risk"`)

These say a clip is likely to be claimed or taken down, whatever the creator said.

| Source | Notes |
|---|---|
| Audio fingerprint (AcoustID/Chromaprint; commercial: ACRCloud, AudD) | Copyrighted music in the clip range is the most common Content ID claim. Per clip, not per source. |
| Lumen Database (lumendatabase.org) | DMCA notices by sender: shows a rightsholder that files takedowns against reuploads. |
| Google Transparency Report, copyright removals | Same, for search; reporting organisations by name. |
| Broadcaster / league sources | yt-dlp extractor or channel is a TV network, sports league or film studio: these enforce. Needs a curated dataset, not a hand list (PRINCIPLES.md, "Vocabularies come from data"). |
| Existing clip channels | Many long-lived "<creator> clips" channels suggest tolerance, not permission. Weak; maybe never. |

### Checked and not usable

- **Twitch "who can clip"**: a dashboard setting; the Helix clips reference shows no field for it. It controls
  Twitch's own clip button, not reuploads, anyway.
- **YouTube "allow remixing" (Shorts)**: not in the Data API; it covers YouTube's Remix feature only.
- **TDMRep, ai.txt, IPTC/CAWG "data mining" flags**: about AI training and text-and-data mining, not clipping;
  domain-level, little adoption.

## Open questions

1. Model cost: up to two language-model calls per project (description, and the About page once a week per
   channel). Gate them behind a runtime setting (on by default where the model runs locally?), and skip short
   boilerplate.
2. More places to show it: a field on `check_source` (needs a pre-ingest path: the licence and campaign providers need
   no model and the metadata is in `--dump-single-json`, which check_source already runs), New project, and the
   `clip.done` webhook. All would read `clipRightsNotice`.
3. Retry: a failed provider is not retried. Add `reelsaw rights <project>` to collect again, or retry
   when every provider failed.
4. The `explicit` judgement is the model's: an eval suite of real descriptions would catch a model that calls vague
   text explicit.
5. Campaign index: table shape, refresh cadence, matching (channel URL › handle › name), and each site's terms.
6. Legal copy: the wording must not read as legal advice, on the hosted product especially.
7. `summary` stays an English sentence for logs and agents; the page builds its own from the signal's fields
   (`license`, `campaign`, `quote`, `conditions`). Conditions are the creator's or the campaign's own words.
8. A project's report is a snapshot taken at ingest: a campaign that starts later is not seen until the report is
   collected again (open question 3).
9. Checked end to end on a local stack (2026-12-01): the refresh job indexed Content Rewards (129 campaigns in its
   first minutes, the TJR campaign with its YouTube, Kick and TikTok refs); Big Buck Bunny came back `allows` from
   its CC BY licence; three TJR videos came back `allows` from the campaign, and the second and third reused the
   channel's About-page answer from `creator_rights`. Two findings fixed on the way: a fixed 60 s deadline failed
   every model call on a self-hosted model that had to load first (model providers now take
   `modelCallTimeoutMs`, the pipeline's own rule: 600 s self-hosted, 120 s hosted, or LLM_CALL_TIMEOUT_SECONDS), and
   the prompt now spells out its JSON shape, because Ollama does not enforce the response schema and a 7B model
   answered with bare strings.
10. A report with a failed source is collected again only on the next ingest of that video; nothing retries it
    sooner (see 3).
