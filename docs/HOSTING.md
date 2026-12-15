# Hosting for many people

Quotas, watermark, retention, abuse protection, proxies and billing: what a public or shared instance turns on. A single-user box needs none of it.

## Limits and protections

Everything below is off by default and switched on by environment (`deploy/.env.example` lists
them), so a single-user box stays as it is:

- **Quotas**: `MAX_PROJECTS_PER_USER`, `MAX_SOURCE_MINUTES_PER_DAY`, `MAX_SOURCE_MINUTES_PER_MONTH`,
  `MAX_NEW_PROJECTS_PER_HOUR`, `MAX_STORAGE_MB`, `MAX_LIVE_JOBS_PER_USER` (jobs queued or running from
  one account's own requests), `MAX_RERENDERS_PER_HOUR` (re-renders, hand-made clips and re-runs such as
  re-analyze and refine, per hour), `MAX_REQUESTS_PER_MINUTE`, `MAX_REQUESTS_PER_HOUR` and `MAX_WEBHOOKS_PER_USER` (0 = unlimited),
  with per-user overrides on the Users page. Storage counts sources, uploads (an upload already copied into
  a project counts once), rendered clips and intros/outros, and is checked on every way a file arrives. A refusal is a sentence that says what to do ("Monthly limit of 300 minutes reached (312
  used); resets on 1 November"). The monthly window is the account's billing period when it has a
  plan, else the UTC calendar month. A video longer than the account's minutes cover is not refused: Reelsaw
  processes its start (whole 10-minute transcription chunks; a Free account's long first video gets its first
  60 minutes) and the project says how much is left. "Clip the rest" (`extend_project`, `reelsaw
  extend-project`) processes more when the minutes are there. An upgrade started from a project (its
  offer or its Download) finishes that project and renders its clips without the watermark by itself; the other
  projects wait for the account's pick in the welcome dialog after checkout or on the Billing page
  (`list_upgrade_work` / `start_upgrade_work`, `reelsaw upgrade-work` / `start-upgrade-work`), so a plan change
  never spends the new minutes on videos nobody asked for. It picks up where it stopped: the transcript gets the new words appended (fixes and decisions on the
  part already done stay), and new clips are picked only in the new part, around the clips you have. An
  extension's minutes count in the period it runs in. Only a video of which not even 10 minutes fit is refused:
  a link whose site reports its length when the project is created (with the upgrade offer), otherwise before
  the download or once the file is probed, once, without being fetched again. The first video of a plan with a
  free allowance is the first one whose length is known. New Project checks before you submit: once a link is
  pasted (or a file picked, by its length) it says what your minutes cover, how much of a long video is clipped
  now, and the reason and the upgrade offer, with its price, for a video that would be refused, before anything
  is created or uploaded. Agents ask the same with `check_source`, operators with `reelsaw check-source`.
  Ranges are the other way to fit a long video in: only the chosen parts count, admitted whole or refused with the
  upgrade offer (never cut short), and ranges added later count only time no range covered yet.
- **Watermark**: `WATERMARK_NON_ADMINS` (default on) burns the logo (`WATERMARK_LOGO_PATH`) with
  `WATERMARK_TEXT` ("reelsaw.com") under it into the clips of accounts that are not admins; a paid plan
  removes it, and an admin can switch it per user on the Users page (Limits). Decided at render time,
  so a re-render after the change applies it. Clips already rendered keep what they were rendered with until
  a plan change takes the watermark off: then the account's watermarked clips (its 20 most recent projects)
  are rendered again without it, by themselves. On a hosted instance, a project whose finished clips carry it
  names the plan that takes it off and its price, and Download on a watermarked clip asks first.
- **Usage** (Users → Usage): projects, minutes of source, clips rendered, model calls and tokens
  (every model call writes a `llm_usage` row attributed to the project's owner), stored bytes.
- **Retention** (all off by default): `SOURCE_RETENTION_DAYS` / `CLIP_RETENTION_DAYS` delete stored
  files from finished projects idle that long (the store object and the local copy); rows and history
  stay. Idle counts from the last change to the project, an edit of one of its clips or a transcript fix. `PROJECT_RETENTION_DAYS` moves idle finished projects to Deleted, where they can be restored
  until `DELETED_RETENTION_DAYS` purges them. A clip re-renders from its source; once a link's source
  is removed, Retry on the project downloads it again, and an upload's source goes with its upload,
  so the project offers to upload the video again. `RETENTION_NOTICE_DAYS` emails the owner that many
  days before anything goes (notices an hour apart share one email; Settings → Account turns the note off) and nothing is removed sooner than that many days after the email.
  **Keep** on a project (or `update_project keep`) exempts it; the project header, `get_project` and
  `reelsaw status` show when each part goes. A hosted plan can set its own days. `reelsaw retention
  --dry-run` lists what a sweep would do and the bytes it frees now and at the purge; `reelsaw retention` runs one now. With an S3 store,
  `SCRATCH_CACHE_HOURS` (24) is how long a worker keeps its local copies of stored files once a project is finished and idle; the bucket
  copy stays and comes back when a job needs it.
- **History pruning**: `EVENT_RETENTION_DAYS` (90), `LLM_USAGE_RETENTION_DAYS` (180) and
  `ADMIN_EVENT_RETENTION_DAYS` (365) delete old rows in batches once a day (0 keeps everything);
  a project's run skeleton (created, run started, done) is always kept.
- **Bot protection**: `CAPTCHA_PROVIDER` (Cloudflare Turnstile, reCAPTCHA, hCaptcha) with site and
  secret keys puts a widget on sign-up, sign-in and password reset.
- **Free-tier abuse** (all off unless set; `apps/server/src/abuse.ts`): `MAX_SIGNUPS_PER_IP_PER_DAY`
  caps accounts per network address (the connection's, or behind a proxy with `TRUST_PROXY` the one
  in `CF-Connecting-IP`, `X-Real-IP` or `X-Forwarded-For`); `BLOCK_DISPOSABLE_EMAILS` refuses temporary-address domains; one
  account per real mailbox (`john.doe+x@gmail.com` is `johndoe@gmail.com`); `MAX_REQUESTS_PER_MINUTE`
  / `_HOUR` cap changes (API mutations, MCP tool calls) per account, with plan and per-user
  overrides like the other quotas. An hourly pass flags accounts that
  share a sign-up address, arrive in bursts or use a temporary domain; the Users page shows the flags, filters and groups by reason, `reelsaw abuse` lists them, and nothing is
  suspended automatically; a sign-up rule on a flag (`flag shared_ip hold`) sends new matches to approval. Every refusal is a sentence.
- **yt-dlp from a datacentre**: YouTube refuses many cloud IPs. `YTDLP_PROXY` is one URL
  or an operator-ranked pool (a home Pi, a cheap VPS, a paid proxy). `{session}` in a URL is
  replaced per download so a residential gateway can sticky-session one video and rotate the
  next. Reliability is a circuit breaker on each candidate and never changes the ranking among
  healthy ones. `YTDLP_COOKIES_FILE` helps too, and age-restricted videos need it (an age-verified
  account's cookies). A download that fails says why and offers Upload the file on the project
  page (`failure.uploadInstead` in get_project). `reelsaw ytdlp-proxies` shows the pool.
- **Legal**: `TERMS_URL` / `PRIVACY_URL` appear on the sign-up form.
- **MCP over OAuth** (`MCP_OAUTH=true`): Reelsaw becomes an OAuth 2.1 authorization server for
  MCP connectors (claude.ai, Claude Desktop): dynamic client registration, sign-in and a consent
  page in the browser, discovery at `/.well-known/oauth-protected-resource/api/mcp` (which names
  the issuer, `<APP_URL>/api/auth`, whose metadata is at
  `/.well-known/oauth-authorization-server/api/auth`). API keys keep working for CLIs. The
  consent page shows the address the approval returns to, registrations are capped at 20 per
  network address per day, and each person lists and revokes the apps they allowed under
  Settings → Account → Connected apps.
- **Client address** (`TRUST_PROXY`, `TRUSTED_PROXY_HEADER`, `TRUSTED_PROXY_HOPS`, `TRUSTED_PROXIES`):
  the sign-in and sign-up rate limits, the sign-up cap and the registration limit key on the
  client address. By default it is the connection's own address and forwarding headers are
  ignored, which is right for the compose files and installers (the app's port is published
  directly). Behind a reverse proxy set `TRUST_PROXY=true`: with the default `x-forwarded-for`
  the address is the entry `TRUSTED_PROXY_HOPS` places from the right (1 behind Caddy, 2 behind
  Cloudflare and Caddy), so addresses a client prepends do not count; the other headers are read
  only when selected. `TRUSTED_PROXIES` (addresses or CIDR ranges) limits whose header is
  believed, so a client reaching the port around the proxy is keyed on its own address. On
  Railway set `TRUSTED_PROXY_HEADER=x-real-ip`: its edge puts the visitor's address there, and
  the server warns at boot when it is left on `x-forwarded-for`.
## Billing (enterprise edition)

The hosted service at app.reelsaw.com adds plans and billing through Stripe. That code lives in
`apps/server/src/ee` and `apps/web/src/ee` under its own licence ([LICENSING.md](../LICENSING.md)),
ships in the same image, and runs only with `REELSAW_EE=true` plus `STRIPE_SECRET_KEY` and
`STRIPE_WEBHOOK_SECRET`. Nothing else changes for a self-hosted install.

- A plan is a named set of the limits above (`ee/billing/plans.ts`); the account's plan sits between
  the instance setting and the admin's per-user override. Free is a plan too: what an account with
  no, or a lapsed, subscription gets.
- Stripe is the source of truth. A webhook (`POST /api/billing/webhook`) is acknowledged only once
  its event row and a `billing.sync` job have committed together; the job rewrites the account's
  row from Stripe, so events that arrive late, twice or out of order converge. A daily reconcile
  and `reelsaw billing sync` repair anything a lost webhook left behind.
- Settings → Plan and billing shows the plan, the period's usage and the plan grid; Checkout and the
  Billing Portal are Stripe's pages. `get_billing`, `billing_checkout_url` and `billing_portal_url` do the same over MCP;
  `reelsaw billing <email>` shows the row, Stripe's view and the last webhook events.
- A cancellation keeps the plan until the subscription ends (at the period end, or on the date set in Stripe), then
  the account is on Free; nothing is deleted. The Billing page, `get_billing` and a mail say ahead of time which Free
  limits the account would be over (storage, projects, this month's minutes), and a second mail says when it ends.
- A failed payment keeps the plan for `BILLING_GRACE_DAYS` (7), then the account is on Free.
  Admins can grant a plan without Stripe (Users → Limits → Plan, or `reelsaw billing set-plan`).
  A lapse or downgrade does not re-watermark clips already rendered; only new renders get the watermark.
  An account that already has a live Stripe subscription is sent to the Billing Portal to change it,
  never to a second Checkout.
- Setting up a Stripe account: `pnpm --filter @reelsaw/server stripe:setup --webhook --portal` (rebuilds `@reelsaw/shared` first)
  creates the products, prices (by lookup key), webhook endpoint and portal configuration from the
  plan list, idempotently. Developing without a Stripe account: `pnpm --filter @reelsaw/server
  stripe:mock` stands in for api.stripe.com (`STRIPE_API_BASE=http://host.docker.internal:4242`)
  and `test/billing-stack.test.ts` drives the whole lifecycle through signed webhooks.

Design and decisions: [docs/specs/ee.md](specs/ee.md).
