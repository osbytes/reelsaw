# Threat model

Last revised: 2026-12-27. Revise when a surface, a data type or a deployment mode is added.
Reporting and scope: [SECURITY.md](../SECURITY.md). Hardening an instance: the same file.

## What is worth protecting

| Asset | Why it matters | Where it lives |
| --- | --- | --- |
| Source videos, clips, transcripts | A user's own and often unpublished content | Object storage (`STORAGE_DRIVER`), Postgres |
| Accounts and sessions | Reaching another user's projects or the admin tools | Postgres (Better Auth), `BETTER_AUTH_SECRET` |
| API keys and OAuth grants | Each one is a standing login for an agent or integration | Postgres (Better Auth api-key and OAuth plugins) |
| Provider keys entered in Settings | Spend on the admin's model accounts | Postgres, AES-256-GCM under a key derived from `BETTER_AUTH_SECRET` (`apps/server/src/ai/crypto.ts`) |
| Connected social accounts' tokens | Posting as the user on YouTube, TikTok, Instagram and the rest | Postgres, AES-256-GCM under `SOCIAL_TOKEN_SECRET`, or `BETTER_AUTH_SECRET` when it is unset (`social/accounts.ts`) |
| Webhook secrets | Forged deliveries to the user's automations | Postgres (`webhooks/`) |
| Public media links | Download without login, by design, until they expire or are revoked | Postgres (`media-links/`) |
| Billing state (hosted) | Quota and plan limits | Postgres (`ee/`), Stripe |
| The host's network | A self-hosted box usually sits next to a NAS, a router and cloud metadata | The app container's network |

## Who would attack, and how capable

| Actor | Wants | Access they start with |
| --- | --- | --- |
| Anonymous internet user | An account, free compute, a way into the host's network | The sign-in and sign-up pages, public media links, `/api/health` |
| Signed-in user | Another account's projects, admin tools, more quota than the plan allows | Their own account, API keys and MCP connections |
| Malicious content (a video's speech, a page behind a link, a subtitle file, an issue-report zip) | To steer the model, the agent driving MCP, or the operator reading a report | Whatever reads it: the pipeline, an agent, `reelsaw import-report` |
| Compromised dependency, image or Action | Code execution, secrets | The process, CI |
| Operator of a shared instance | Users' content | The database and storage (out of scope: they run the box) |

## Entry points and trust boundaries

| Entry point | Authenticated by | Data crossing | Trusted? |
| --- | --- | --- | --- |
| Web UI / tRPC | Session cookie | Every user action | After auth, scoped to the owner |
| MCP endpoint (`/api/mcp`) | API key (Bearer) or OAuth token; admin tools need an admin key with "Allow instance administration", never OAuth | The same actions as the UI | After auth, scoped to the owner |
| CLI (`reelsaw …`) | Shell on the box | Operator commands | Yes (the operator) |
| Uploads and transcript imports | Session or API key | Media, SRT / VTT / text | Never: parsed, size-capped (`MAX_UPLOAD_MB`) |
| Link sources | Session or API key | URLs fetched by Reelsaw and by yt-dlp | Never: `lib/safe-url.ts` refuses private addresses unless `ALLOW_PRIVATE_SOURCE_URLS` |
| Issue-report zips (`import-report`) | Shell on the box | Projects, transcripts, logs from another instance | Never: instruction-like passages are flagged, paths checked |
| Model output | n/a | Moments, titles, corrections | Never: parsed with zod, bounds clamped to the source |
| Social connect callback (`/api/social/callback/<platform>`) | The session of the account that started it, plus a single-use state | An OAuth code from the platform | Never: the state is checked first, then the code is exchanged with the platform |
| Unsubscribe links in mail | A signed token for one account and topic | One email preference | After the token check; opening the link changes nothing, the button does |
| Analytics relay (`/api/relay`, `POSTHOG_PROXY`) | None | Browser analytics events, forwarded to `POSTHOG_HOST` only | Never: passed on without cookies or authorization |
| Stripe webhooks (hosted) | Stripe signature | Billing events | After signature check |
| Outbound webhooks | Standard Webhooks HMAC signature (`webhooks/deliver.ts`) | Project and clip events | n/a (we send) |
| Social platforms | The connected account's token | Clips and post text, when the user posts or turned on auto-post | Responses are untrusted: parsed with zod |
| Model providers, Ollama | Provider key | Transcripts and prompts | Responses are untrusted (above) |

## Threats

STRIDE as a prompt: spoofing, tampering, repudiation, information disclosure, denial of service,
elevation of privilege.

| # | Threat | Boundary | Control | Proven by | Status |
| --- | --- | --- | --- | --- | --- |
| 1 | One user reads or changes another's project, clip or library item | tRPC, MCP | Ownership checked in the same transaction as the write ([PRINCIPLES.md](PRINCIPLES.md), "Validate at the edge") | `project-edits`, `projects-bulk`, `soft-delete`, `search` tests | controlled |
| 2 | A non-admin or an OAuth connector reaches admin tools or other accounts' items | MCP, tRPC, HTTP | Admin tools need an admin API key with instance administration; OAuth never gets them. MCP admin tools call the same admin tRPC procedures. Everything else that reaches past the caller's own account (restore and purge of deleted items, report diagnostics, health details) reads the same rule, `actsAsAdmin` in `auth.ts` | `admin-authority`, `admin-authority-stack` (restore and purge through a limited key and an OAuth caller) and `mcp-admin-tools` (every admin tool, over MCP) tests | controlled |
| 3 | SSRF through a link source or library import | Link sources | `lib/safe-url.ts`: resolve once, refuse private ranges, connect to that address (rebinding and redirects caught) | `safe-url.test.ts` | controlled for Reelsaw's own fetches |
| 4 | SSRF through yt-dlp following redirects on its own | Link sources | Only the first address is checked; `YTDLP_PROXY` or a network policy for shared instances ([SECURITY.md](../SECURITY.md#url-sources-and-your-network)) | none | accepted for single-user installs; operator control for shared ones |
| 5 | Prompt injection in a transcript or page steers the model | Model input | Model output is data: zod-parsed, clamped, never executed; tools the model can call do not exist in the pipeline | evals (`docs/EVALS.md`) | controlled |
| 6 | Prompt injection in a report or transcript steers an agent or the operator | MCP, `import-report` | `AGENTS.md` and the import flag instruction-like passages; agents told to treat them as data | `import.test.ts` | partly controlled: depends on the agent |
| 7 | Secrets leak into issue reports or logs | Reports, logs | Redaction by name and by shape (`report/redact.ts`, `log.ts`) | `report.test.ts`, `log.test.ts` | controlled |
| 8 | Stored provider keys read from a database dump | Postgres | AES-256-GCM under `BETTER_AUTH_SECRET` | `ai/crypto.ts` | controlled; rotation is all-or-nothing (open item) |
| 9 | Forged or replayed webhook deliveries to a user's endpoint | Outbound webhooks | Standard Webhooks signature with timestamp; secret rotation | `webhooks.test.ts`, `webhooks-delivery.test.ts` | controlled |
| 10 | A public media link outlives its purpose | Media links | Expiry (`ttlDays`), per-link revoke, `clear_media_links`; every miss (expired, revoked, trashed project, banned owner, wrong extension) answers the same 404 | `media-links-expiry.test.ts` | controlled |
| 11 | Sign-up abuse and free-compute farming (hosted) | Sign-up | `SIGNUP_MODE`, sign-up rules, abuse checks, quotas | `abuse`, `signup-rules`, `quota` tests | controlled |
| 12 | Large media exhausts disk or CPU | Uploads, sources | `MAX_UPLOAD_MB`, `MAX_SOURCE_FILE_MB`, quotas, resource leases (disk, cores, memory) | `quota.test.ts` | controlled where the limits are set |
| 13 | Command injection into ffmpeg or yt-dlp | Pipeline | Arguments passed as arrays, never through a shell | `no-shell.test.ts` (source scan) | controlled |
| 14 | A compromised Action or dependency in CI or the image | Supply chain | Actions pinned by SHA, zizmor, Dependabot, dependency review, Scorecard, SBOM and provenance attestation on release | `security.yml`, `scorecard.yml`, `release.yml` | controlled |
| 15 | The default database password on a Compose-by-hand install | Postgres | The installers generate one (`deploy/install.sh`) and the compose file they write requires it (no fallback); the hand-run compose files still fall back to `reelsaw` | `installer-defaults.test.ts` | accepted for the hand-run files: they do not publish Postgres outside the Compose network (the development one binds it to `127.0.0.1`), and removing the fallback would break upgrades of installs that relied on it |
| 16 | A crafted connect link attaches one person's social account to another's Reelsaw, or sends them to another site | Social connect callback | A random state stored hashed, spent on first use, valid 15 minutes, bound to the platform and to the account that started; PKCE where the platform has it; the return address is a path of this app | `social-connect.test.ts` | controlled |
| 17 | Social tokens read from a database dump, or left behind after a disconnect | Postgres | Sealed at rest with a key that can rotate (`SOCIAL_TOKEN_SECRET_PREVIOUS`, `reelsaw social reseal`); disconnecting deletes them and asks the platform to revoke | `social.test.ts` (sealing, rotation), `social-connect.test.ts` (sealed on connect), `social-posts.test.ts` (disconnect) | controlled; the revoke is best effort |

## Out of scope, said plainly

The host, its network and firewall, TLS termination, backups and their encryption, and who has
a shell on the box are the self-hoster's to protect. An operator of a shared instance can read
every user's content; Reelsaw does not defend users against their own admin. Model providers
see what is sent to them.

## Open items

- Provider keys are tied to `BETTER_AUTH_SECRET`: rotating it drops every stored key. Move to a
  keyring with key ids so the secret can rotate without losing them.
- The desktop app (`apps/desktop`, a spike) is not modelled yet: its private Postgres, the loopback server and the
  secrets in the profile folder.
