import { z } from "zod";
import path from "node:path";
import { fontFamilySchema } from "@reelsaw/shared";
import { parseLogLevels } from "./log.js";
import { parseYtdlpProxies } from "./ytdlp-proxy.js";
import { parseTrustedProxies } from "./lib/trusted-proxies.js";
import { bundledAssetPath } from "./lib/assets.js";
import { OPENCODE_DEFAULT_BASE_URL } from "./ai/provider-ids.js";

const boolTrue = z
  .string()
  .optional()
  .transform((v) => v === undefined || ["1", "true", "yes", "on"].includes(v.toLowerCase()));
const boolFalse = z
  .string()
  .optional()
  .transform((v) => v !== undefined && ["1", "true", "yes", "on"].includes(v.toLowerCase()));

export const envSchema = z.object({
  NODE_ENV: z.string().default("development"),
  // a level (`info`) or a level plus per-module overrides (`info,render=debug,http=warn`); see log.ts
  LOG_LEVEL: z
    .string()
    .default("info")
    .refine((v) => {
      try {
        parseLogLevels(v);
        return true;
      } catch {
        return false;
      }
    }, "LOG_LEVEL must be a level (trace, debug, info, warn, error, fatal, silent) optionally followed by module=level pairs, e.g. info,render=debug"),
  // json: one JSON object per line (default when stdout is not a terminal); pretty: human-readable
  LOG_FORMAT: z.enum(["auto", "json", "pretty"]).default("auto"),
  PORT: z.coerce.number().default(3000),
  // the address the HTTP server binds; unset: every interface (what a container needs). The desktop app sets 127.0.0.1
  HOST: z.string().optional(),
  APP_URL: z.string().default("http://localhost:3000"),
  // the Vite dev server's port, a second origin next to APP_URL (the server itself, which serves the built app, the
  // auth cookies, OAuth and email links): apps/web/vite.config.ts listens on it and browserOrigins() trusts it outside production
  DEV_WEB_PORT: z.coerce.number().int().min(1).max(65535).default(5173),
  // baked into the image at build time (Dockerfile build args); "dev" when running from source
  REELSAW_VERSION: z.string().default("dev"),
  REELSAW_COMMIT: z.string().default("unknown"),
  REELSAW_BUILT_AT: z.string().default("unknown"),
  // "a newer Reelsaw is available" (updates.ts); documented in scripts/docs-meta.ts
  UPDATE_CHECK: boolTrue,
  UPDATE_CHECK_URL: z.string().url().default("https://api.github.com/repos/osbytes/reelsaw/releases/latest"),
  UPDATE_CHECK_HOURS: z.coerce.number().min(1).max(168).default(6),
  DATABASE_URL: z.string().min(1),
  /**
   * Connections in this process's main Postgres pool (pg-boss, requests, jobs). Unset: 10, and a worker grows it to fit
   * its job slots (workers.ts). Model-call slots (ai/gate.ts) use their own small pool.
   */
  DB_POOL_MAX: z.coerce.number().int().min(4).optional(),
  DB_STATEMENT_TIMEOUT_SECONDS: z.coerce.number().int().min(0).max(86_400).default(300),
  BETTER_AUTH_SECRET: z.string().min(16),
  DATA_DIR: z.string().default(path.resolve(process.cwd(), "data")),
  WEB_DIST: z.string().optional(),

  RUN_WORKERS: boolTrue,
  RUN_HTTP: boolTrue,
  /**
   * Stable id for this process in Settings → System → Workers. Unset: `hostname:pid`. Set it to the
   * pod or container name when replicas would otherwise collide or when you want a name you recognise.
   */
  WORKER_ID: z
    .string()
    .min(1)
    .max(120)
    .regex(/^[A-Za-z0-9._:/-]+$/, "WORKER_ID may contain letters, digits, . _ : / -")
    .optional(),
  /**
   * open: anyone may sign up (single-user box, default). approval: sign-ups wait for an admin.
   * closed: no sign-ups. The first account is always the admin. ALLOW_SIGNUP=false is an alias for closed.
   */
  SIGNUP_MODE: z.enum(["open", "approval", "closed"]).optional(),
  /** @deprecated use SIGNUP_MODE */
  ALLOW_SIGNUP: z.string().optional(),
  /** Outgoing mail for approvals, password resets, verification and the ready note. none = those features stay off. */
  EMAIL_DRIVER: z.enum(["none", "smtp", "resend"]).default("none"),
  /**
   * Minutes to wait after the first project in a batch finishes before the ready email, so several
   * projects become one note. Sent only when email is on and the account has not come back since.
   * Runtime setting (Settings → System → Operations).
   */
  EVENT_PROJECT_DONE_READY_EMAIL_DELAY_MINUTES: z.coerce.number().int().min(1).max(180).default(20),
  EMAIL_FROM: z.string().optional(), // "Reelsaw <no-reply@example.com>"
  SMTP_URL: z.string().optional(), // smtps://user:pass@smtp.example.com:465
  RESEND_API_KEY: z.string().optional(),
  /** With an email driver: users must click the verification link before they can sign in. */
  REQUIRE_EMAIL_VERIFICATION: boolFalse,
  /** A reverse proxy sits in front (Caddy, nginx, Cloudflare): the client address comes from its header. Off (the default) = the connection's own address (exposed directly). */
  TRUST_PROXY: boolFalse,
  /** With TRUST_PROXY and X-Forwarded-For: how many proxies in front of the app append to it. The client is the entry that many from the right. */
  TRUSTED_PROXY_HOPS: z.coerce.number().int().min(1).max(10).default(1),
  /** Which header names the client address behind the proxy. */
  TRUSTED_PROXY_HEADER: z.enum(["x-forwarded-for", "cf-connecting-ip", "x-real-ip"]).default("x-forwarded-for"),
  /** With TRUST_PROXY: the proxies' addresses or CIDR ranges, comma-separated; a request from anywhere else is keyed on its own address. Empty = any. */
  TRUSTED_PROXIES: z.string().default(""),
  /** Sign-up guards (abuse.ts); 0 / false = off. Runtime settings. */
  MAX_SIGNUPS_PER_IP_PER_DAY: z.coerce.number().int().min(0).default(0),
  BLOCK_DISPOSABLE_EMAILS: boolFalse,
  /** Changes (mutations, MCP tool calls) an account may make per minute / hour; 0 = unlimited. Runtime settings. */
  MAX_REQUESTS_PER_MINUTE: z.coerce.number().int().min(0).default(0),
  MAX_REQUESTS_PER_HOUR: z.coerce.number().int().min(0).default(0),
  /** Shown on the sign-up form when set (hosted instances). */
  TERMS_URL: z.string().url().optional(),
  PRIVACY_URL: z.string().url().optional(),
  // "auto" (default): renders start while CPU and memory allow (see resources.ts); a number pins it
  RENDER_CONCURRENCY: z.union([z.literal("auto"), z.coerce.number().int().min(1)]).default("auto"),
  // jobs of each pipeline stage one worker process takes at once; "auto" (default): as many as the stage's model may run
  // (provider gate) for a self-hosted model, the host's memory allows (2-8) for a cloud one or for ingest; a number pins it
  STAGE_CONCURRENCY: z.union([z.literal("auto"), z.coerce.number().int().min(1).max(64)]).default("auto"),
  // decoder threads for the shot-cut scan; 0 = auto: 1-4 from the CPU pool (resources.ts sceneScanCpu, docs/specs/resource-leases.md)
  SCENE_SCAN_THREADS: z.coerce.number().int().min(0).max(64).default(0),
  MAX_UPLOAD_MB: z.coerce.number().default(4096),
  MAX_SOURCE_FILE_MB: z.coerce.number().int().min(1).default(8192), // yt-dlp --max-filesize for URL sources
  ALLOW_PRIVATE_SOURCE_URLS: boolFalse, // true: URL sources may point at LAN/loopback addresses (e.g. a NAS)
  // integrations (docs/specs/media-links.md, webhooks.md). Runtime settings except the two process knobs.
  /** Share links last this many days unless the owner picks less (1-3650). */
  MEDIA_LINK_TTL_DAYS: z.coerce.number().int().min(1).max(3650).default(90),
  /** The owner may pick "Never expires" for a share link (hosted sets false). */
  MEDIA_LINK_ALLOW_NEVER: boolTrue,
  /** Revoked and expired share links are deleted this many days after they stopped working (0 = keep). */
  MEDIA_LINK_RETENTION_DAYS: z.coerce.number().int().min(0).default(30),
  /** S3 only: answer a share link with a 302 to a presigned URL instead of streaming the object (check your consumers follow redirects). */
  MEDIA_LINKS_REDIRECT: boolFalse,
  /** Webhook endpoints an account may have; 0 = unlimited. */
  MAX_WEBHOOKS_PER_USER: z.coerce.number().int().min(0).default(10),
  /** Layer templates an account may keep (removed ones count while restorable); 0 = unlimited. */
  MAX_LAYER_TEMPLATES_PER_USER: z.coerce.number().int().min(0).default(100),
  /** true: webhook URLs may point at LAN/loopback hosts (a self-hosted n8n on the same network); also allows http. */
  ALLOW_PRIVATE_WEBHOOK_URLS: boolFalse,
  /** Delivery log rows are deleted after this many days (0 = keep). */
  WEBHOOK_DELIVERY_RETENTION_DAYS: z.coerce.number().int().min(0).default(14),
  /** Webhook deliveries in flight per process. */
  WEBHOOK_CONCURRENCY: z.coerce.number().int().min(1).max(64).default(8),

  // posting clips to social accounts (social/, docs/SOCIAL.md): each platform is offered only when its developer app is set
  /** Where platforms send people back after they allow access: <base>/api/social/callback/<platform>. Unset: APP_URL. */
  SOCIAL_REDIRECT_BASE_URL: z.string().url().optional(),
  /** Seals connected accounts' tokens at rest. Unset: derived from BETTER_AUTH_SECRET. */
  SOCIAL_TOKEN_SECRET: z.string().min(16).optional(),
  /** Comma-separated secrets that sealed tokens before a rotation; they still open them, and tokens are sealed again with the current one when next used. */
  SOCIAL_TOKEN_SECRET_PREVIOUS: z.string().default(""),
  /** Posts uploading at once per worker process. */
  SOCIAL_POST_CONCURRENCY: z.coerce.number().int().min(1).max(32).default(2),
  YOUTUBE_CLIENT_ID: z.string().optional(),
  YOUTUBE_CLIENT_SECRET: z.string().optional(),
  TIKTOK_CLIENT_KEY: z.string().optional(),
  TIKTOK_CLIENT_SECRET: z.string().optional(),
  INSTAGRAM_APP_ID: z.string().optional(),
  INSTAGRAM_APP_SECRET: z.string().optional(),
  FACEBOOK_APP_ID: z.string().optional(),
  FACEBOOK_APP_SECRET: z.string().optional(),
  X_CLIENT_ID: z.string().optional(),
  X_CLIENT_SECRET: z.string().optional(),
  LINKEDIN_CLIENT_ID: z.string().optional(),
  LINKEDIN_CLIENT_SECRET: z.string().optional(),
  THREADS_APP_ID: z.string().optional(),
  THREADS_APP_SECRET: z.string().optional(),

  AI_MODEL: z.string().default("openai:gpt-4o-mini"),
  TRANSCRIPTION_MODEL: z.string().default("openai:whisper-1"),
  // strict: boot stops when the models in force do not answer; warn: it starts and admins choose them in Settings → Models (ai/model-health.ts)
  MODEL_CHECK: z.enum(["strict", "warn"]).default("strict"),
  TRANSCRIBE_CHUNK_SECONDS: z.coerce.number().int().min(60).default(600),
  /** Model used to re-align cut boundaries on short windows (default: TRANSCRIPTION_MODEL). A bigger whisper here is cheap and pays off. */
  TRANSCRIPT_ALIGN_MODEL: z.string().optional(),
  /** Parallel chunk transcriptions. 0 = auto: 1 for a self-hosted OPENAI_BASE_URL (serialises on the model anyway), 3 for cloud vendors. */
  TRANSCRIBE_CONCURRENCY: z.coerce.number().int().min(0).max(8).default(0),
  /** Parallel LLM calls while finding/scoring moments. 0 = auto (1 for a self-hosted model, 4 for cloud). */
  ANALYZE_CONCURRENCY: z.coerce.number().int().min(0).max(16).default(0),
  // one model call (all its HTTP attempts) may take this long; 0 = auto: 120 s hosted, 600 s self-hosted
  LLM_CALL_TIMEOUT_SECONDS: z.coerce.number().int().min(0).max(86_400).default(0),
  /** Longest answer a hosted model may give, in tokens (0 = the provider's own maximum). Self-hosted servers keep theirs. */
  LLM_MAX_OUTPUT_TOKENS: z.coerce.number().int().min(0).max(1_000_000).default(16_384),
  // a checkpointed stage that finishes no unit of work for this long is stopped (it resumes on retry); 0 = auto: 1.5 x the call timeout
  STAGE_IDLE_TIMEOUT_MINUTES: z.coerce.number().int().min(0).max(1440).default(0),
  /** Model calls in flight per provider across every process ("ollama=2,openai=16"; 0 = unlimited). Unset: 2 for self-hosted (the compatible server, openai with a base URL), unlimited for cloud. See ai/gate.ts. */
  PROVIDER_CONCURRENCY: z.string().default(""),
  /** Rubric samples per candidate (median is kept). 0 = auto (1 self-hosted, 3 cloud). */
  ANALYZE_SCORE_SAMPLES: z.coerce.number().int().min(0).max(7).default(0),
  /** Pairwise re-ranking of the top clips with position swapping. auto = on for cloud models only. */
  ANALYZE_PAIRWISE: z.enum(["auto", "on", "off"]).default("auto"),
  /** Sliding pairwise passes over the top 10 (pass p places rank p; 3 = the top 3 the user sees first). Cost: Σ(n-1-p) pairs × 2 calls. */
  ANALYZE_PAIRWISE_PASSES: z.coerce.number().int().min(1).max(9).default(3),
  /** Auto-mode score gate. relative (default): drop below max(FLOOR, median − K·MAD) of the run's rubric totals, so the count does not depend on how generous the judge is; absolute: the old fixed 45. */
  ANALYZE_SCORE_RULE: z.enum(["relative", "absolute"]).default("relative"),
  ANALYZE_MIN_SCORE_FLOOR: z.coerce.number().min(0).max(100).default(25),
  ANALYZE_SCORE_MAD_K: z.coerce.number().min(0).max(5).default(1),
  /** provider:model that scores and compares candidates (default: the language model). A different model avoids self-preference. */
  ANALYZE_JUDGE_MODEL: z.string().optional(),
  /** Feed entities from the video metadata (channel, title, description, tags) to the transcriber as vocabulary hints. */
  TRANSCRIPT_BIAS: boolTrue,
  /** After transcription, let the language model fix misheard entity names (constrained to fuzzy matches). On by default; projects opt in via refineEntities when this ceiling is on. */
  TRANSCRIPT_CORRECTION: boolTrue,
  /** Detect fillers / repetitions / false starts and remove them from captions (rules + optional LLM pass). Off by default (DISFLUENCY_REMOVAL below). */
  DISFLUENCY_REMOVAL: boolFalse,
  DISFLUENCY_LLM: boolFalse,
  /** Scene-cut detection and on-screen text scan during refine. On by default; set false to skip both. */
  REFINE_SCENES: boolTrue,
  /** Corrections at or above this LLM confidence are applied automatically; the rest wait for the user. */
  TRANSCRIPT_AUTO_FIX_CONFIDENCE: z.coerce.number().min(0).max(1).default(0.85),

  OPENAI_API_KEY: z.string().optional(),
  OPENAI_BASE_URL: z.string().optional(),
  OPENAI_API_MODE: z.enum(["responses", "chat"]).optional(),
  ANTHROPIC_API_KEY: z.string().optional(),
  GOOGLE_GENERATIVE_AI_API_KEY: z.string().optional(),
  GROQ_API_KEY: z.string().optional(),
  DEEPGRAM_API_KEY: z.string().optional(),
  ASSEMBLYAI_API_KEY: z.string().optional(),
  AI_GATEWAY_API_KEY: z.string().optional(),
  VERCEL_OIDC_TOKEN: z.string().optional(),
  OPENCODE_API_KEY: z.string().optional(),
  OPENCODE_BASE_URL: z.string().default(OPENCODE_DEFAULT_BASE_URL),
  OPENAI_COMPATIBLE_BASE_URL: z.string().optional(),
  OPENAI_COMPATIBLE_API_KEY: z.string().optional(),
  OPENAI_COMPATIBLE_NAME: z.string().default("compat"),
  OPENAI_COMPATIBLE_STRUCTURED_OUTPUTS: boolTrue,

  STORAGE_DRIVER: z.enum(["local", "s3"]).default("local"),
  STORAGE_LOCAL_DIR: z.string().optional(),
  S3_BUCKET: z.string().optional(),
  S3_REGION: z.string().default("us-east-1"),
  S3_ENDPOINT: z.string().optional(),
  S3_ACCESS_KEY_ID: z.string().optional(),
  S3_SECRET_ACCESS_KEY: z.string().optional(),
  S3_FORCE_PATH_STYLE: boolFalse,
  S3_PREFIX: z.string().optional(),
  S3_PUBLIC_URL: z.string().url("S3_PUBLIC_URL must be a full URL such as https://cdn.example.com").optional(),
  S3_PRESIGN_EXPIRES: z.coerce.number().int().min(1).max(604800, "S3_PRESIGN_EXPIRES cannot exceed 604800 seconds (7 days, the SigV4 maximum)").default(3600),
  CLEANUP_WORKDIR: boolTrue,
  /** Events a project page replays when it connects (progress ticks never replay); older ones load on request */
  EVENT_REPLAY_LIMIT: z.coerce.number().int().min(20).max(2000).default(300),

  OTEL_ENABLED: boolFalse,
  // error reporting and product analytics (telemetry.ts); off unless set, the browser gets the public keys via system.status
  SENTRY_DSN: z.string().url().optional(),
  SENTRY_ENVIRONMENT: z.string().max(60).optional(),
  SENTRY_REPLAYS_ON_ERROR_SAMPLE_RATE: z.coerce.number().min(0).max(1).default(0),
  SENTRY_PROFILE_SESSION_SAMPLE_RATE: z.coerce.number().min(0).max(1).default(0),
  POSTHOG_KEY: z.string().max(200).optional(),
  POSTHOG_HOST: z.string().url().default("https://us.i.posthog.com"),
  // the browser sends PostHog events to this origin at /api/relay, forwarded to POSTHOG_HOST (posthog-proxy.ts); off = direct
  POSTHOG_PROXY: boolFalse,
  // quotas (0 = unlimited); admins can override per user in Users → Limits
  MAX_PROJECTS_PER_USER: z.coerce.number().int().min(0).default(0),
  MAX_SOURCE_MINUTES_PER_DAY: z.coerce.number().int().min(0).default(0),
  MAX_NEW_PROJECTS_PER_HOUR: z.coerce.number().int().min(0).default(0),
  MAX_LIVE_JOBS_PER_USER: z.coerce.number().int().min(0).default(0), // queued + running jobs a user's own requests may add to (hosted: e.g. 12)
  MAX_RERENDERS_PER_HOUR: z.coerce.number().int().min(0).default(0), // re-renders, hand-made clips and re-runs of analysis or refinement a user may ask for per hour
  MAX_MANUAL_CLIPS_PER_USER: z.coerce.number().int().min(0).default(0), // clips an account may add by hand (create_clip), ever; deleted ones count until purged
  MAX_STORAGE_MB: z.coerce.number().int().min(0).default(0), // sources + uploads + renders + intros/outros per user; checked at upload and project creation
  /** Minutes of source video per account per period: the billing period when the account has one, else the UTC calendar month. 0 = unlimited. */
  MAX_SOURCE_MINUTES_PER_MONTH: z.coerce.number().int().min(0).default(0),
  /** Burn a small watermark into the clips of accounts that are not admins (a paid plan or an admin's per-user choice removes it). */
  WATERMARK_NON_ADMINS: boolTrue,
  // empty in .env is unset (loadConfig), so no text is set at runtime: Settings → System → Limits, or `reelsaw settings`
  WATERMARK_TEXT: z.string().trim().max(60).default("reelsaw.com"),
  /** PNG composited above the watermark text (the logo); an unreadable file leaves the text alone */
  WATERMARK_LOGO_PATH: z.string().default(bundledAssetPath("watermark.png")),
  // retention (0 = keep forever; retention.ts): stored sources / rendered clips of finished projects unchanged this long are
  // deleted (rows stay, "Retry" re-fetches a link's source); a finished project unchanged PROJECT_RETENTION_DAYS goes to
  // Deleted (then DELETED_RETENTION_DAYS). A hosted plan may set its own days (ee/billing/plans.ts `retention`).
  SOURCE_RETENTION_DAYS: z.coerce.number().int().min(0).default(0),
  CLIP_RETENTION_DAYS: z.coerce.number().int().min(0).default(0),
  PROJECT_RETENTION_DAYS: z.coerce.number().int().min(0).default(0),
  // with retention on: the owner is told (project event, and mail when the `retention` topic is on) at least this many
  // days before anything goes, and nothing goes sooner than that after the notice (0 = no notice, delete when due)
  RETENTION_NOTICE_DAYS: z.coerce.number().int().min(0).max(90).default(0),
  DELETED_RETENTION_DAYS: z.coerce.number().int().min(0).default(7), // deleted projects / replaced clips stay restorable this long, then rows and files go (0 = keep forever)
  /**
   * With an S3 store, the local copies of sources and rendered clips under DATA_DIR/projects are a cache of the
   * bucket: the hourly sweep evicts the ones of finished projects idle this long, and a job short of disk evicts
   * least-recently-used ones first before it gives up (storage/sweep.ts). 0 = never evict. The local store
   * hardlinks scratch and store, so there is nothing to evict there.
   */
  SCRATCH_CACHE_HOURS: z.coerce.number().int().min(0).default(24),
  // history pruning (0 = keep forever). A project's events always keep its run skeleton (created / run.started / done).
  EVENT_RETENTION_DAYS: z.coerce.number().int().min(0).default(90),
  LLM_USAGE_RETENTION_DAYS: z.coerce.number().int().min(0).default(180),
  ADMIN_EVENT_RETENTION_DAYS: z.coerce.number().int().min(0).default(365),
  // the decision log (user_decisions) is training and eval data: kept by default
  DECISION_RETENTION_DAYS: z.coerce.number().int().min(0).default(0),
  // checkpoints of finished projects (job_steps) are dropped this many days after the project last changed (0 = keep)
  STEP_RETENTION_DAYS: z.coerce.number().int().min(0).default(14),
  // bot protection on sign-up / sign-in (Better Auth captcha plugin)
  CAPTCHA_PROVIDER: z.enum(["cloudflare-turnstile", "google-recaptcha", "hcaptcha"]).optional(),
  CAPTCHA_SITE_KEY: z.string().optional(),
  CAPTCHA_SECRET_KEY: z.string().optional(),
  // MCP over OAuth 2.1 (claude.ai / Claude Desktop connectors sign in with the browser); API keys always work
  MCP_OAUTH: boolFalse,
  /** Include machine resources in GET /api/health for anonymous callers (load balancers on a private network). Admins always get them. */
  HEALTH_DETAILS: boolFalse,

  // Library: the Reelsaw catalog and remote asset providers (library/providers, library/catalog.ts). Keys are runtime settings.
  CATALOG_URL: z.string().trim().url().default("https://reelsaw.com/catalog/v1/index.json"),
  PEXELS_API_KEY: z.string().optional(),
  PIXABAY_API_KEY: z.string().optional(),
  FREESOUND_API_KEY: z.string().optional(),
  GIPHY_API_KEY: z.string().optional(),
  KLIPY_API_KEY: z.string().optional(),
  ICONIFY_API_URL: z.string().trim().url().default("https://api.iconify.design"),
  OPENVERSE_ENABLED: boolFalse,

  // enterprise edition (apps/server/src/ee, docs/specs/ee.md): billing through Stripe. Off, the folder is never imported.
  REELSAW_EE: boolFalse,
  STRIPE_SECRET_KEY: z.string().optional(),
  STRIPE_WEBHOOK_SECRET: z.string().optional(),
  /** Stripe as merchant of record (Managed Payments) on every Checkout Session; needs the account approved for it. */
  STRIPE_MANAGED_PAYMENTS: boolFalse,
  /** Development only: send Stripe API calls to this origin (stripe-mock, test/stripe-mock.ts) instead of api.stripe.com. */
  STRIPE_API_BASE: z.string().url().optional(),
  /** Days a past-due subscription keeps its plan after the first failed payment before the account falls back to Free. */
  BILLING_GRACE_DAYS: z.coerce.number().int().min(0).max(90).default(7),
  /**
   * Cores of each machine that Free accounts' jobs leave for paid ones (docs/specs/resource-leases.md): a Free scan
   * is granted fewer threads and a Free render waits in the queue rather than take them. 0 = no reserve.
   */
  FREE_RESERVE_CORES: z.coerce.number().int().min(0).max(512).default(0),

  // resource governor (see resources.ts)
  // a running job with no progress event for this long is reported (log + UI) as stalled
  // LLM call capture: none | logs | langfuse (comma-separated for several)
  LLM_TRACE: z.string().default("none"),
  LLM_TRACE_MAX_CHARS: z.coerce.number().int().min(200).default(4000),
  LANGFUSE_PUBLIC_KEY: z.string().optional(),
  LANGFUSE_SECRET_KEY: z.string().optional(),
  LANGFUSE_BASE_URL: z.string().url().default("https://cloud.langfuse.com"),
  // speech-to-text results cache (DATA_DIR/cache/asr); entries older than this are pruned at boot
  ASR_CACHE_DAYS: z.coerce.number().int().min(0).default(14),
  STALL_MINUTES: z.coerce.number().int().min(2).default(15),
  // on SIGTERM, wait this long for running jobs to finish before exiting (deploys stop interrupting renders)
  SHUTDOWN_GRACE_SECONDS: z.coerce.number().int().min(5).max(3600).default(300),
  // also append logs to this file (survives container re-creation); stdout stays the primary stream
  LOG_FILE: z.string().optional(),
  MAX_CPU_PERCENT: z.coerce.number().min(10).max(100).default(90), // % of all CPU time busy (measured, any OS)
  MIN_FREE_MEM_MB: z.coerce.number().int().min(0).default(512),
  MIN_FREE_DISK_MB: z.coerce.number().int().min(0).default(2048),
  RESOURCE_WAIT_MAX_SECONDS: z.coerce.number().int().min(10).default(900),

  // face detection for automatic layout (vision/faces.ts)
  FACE_DETECTION: boolTrue,
  FACE_MODEL_PATH: z.string().default(path.resolve(process.cwd(), "models/yunet-2026may.onnx")),
  // learned active speaker detection (LR-ASD, vision/asd.ts) for two-person splits; false or a missing model = the
  // mouth-motion synchrony heuristic (pipeline/speaker.ts)
  ASD_MODEL: boolTrue,
  ASD_MODEL_DIR: z.string().default(path.resolve(process.cwd(), "models/lr-asd")),
  // burned-in caption / watermark detection (PP-OCRv4 text detector); false = never hide source text
  TEXT_DETECTION: boolTrue,
  // voice activity detection (Silero VAD) for tightening long pauses; false = never trim silence
  VAD: boolTrue,
  // CTC forced alignment (wav2vec2) for exact word boundaries at disfluency cuts; false = whisper-only search
  ALIGNER: boolTrue,
  // onnxruntime execution provider for the face, text and alignment models (onnx.ts). cpu is the measured best on
  // Apple silicon (CoreML was slower for all three); cuda needs the CUDA EP binaries and CUDA 12 + cuDNN 9 libraries.
  // Unavailable providers fall back to cpu with a warning. The VAD always runs on the CPU (stateful 32 ms frames).
  ONNX_EXECUTION_PROVIDER: z.enum(["cpu", "cuda", "coreml", "dml"]).default("cpu"),
  ALIGN_MODEL_DIR: z.string().default(path.resolve(process.cwd(), "models/wav2vec2-base-960h")),
  VAD_MODEL_PATH: z.string().default(path.resolve(process.cwd(), "models/silero-vad.onnx")),
  TEXT_MODEL_PATH: z.string().default(path.resolve(process.cwd(), "models/ppocrv4-det.onnx")),
  LAYOUT_MIN_FACE_RATIO: z.coerce.number().min(0).max(1).default(0.6), // share of frames that must contain a face
  LAYOUT_MIN_FACE_SIZE: z.coerce.number().min(0).max(1).default(0.18), // median face height / frame height

  FFMPEG_PATH: z.string().default("ffmpeg"),
  // H.264 encoder for clips, bumpers and previews. auto probes h264_nvenc (NVIDIA) then h264_videotoolbox (macOS,
  // outside Docker) at boot and keeps libx264 otherwise; a named encoder must work or boot fails (media.ts)
  FFMPEG_ENCODER: z.enum(["auto", "libx264", "h264_nvenc", "h264_videotoolbox"]).default("auto"),
  FFPROBE_PATH: z.string().default("ffprobe"),
  YTDLP_PATH: z.string().default("yt-dlp"),
  /** Datacentre IPs get blocked by YouTube: one proxy URL, or a ranked pool (`{session}` filled per download; ytdlp-proxy.ts) */
  YTDLP_PROXY: z.string().optional(),
  YTDLP_COOKIES_FILE: z.string().optional(),
  /** default caption, hook and watermark font; a runtime setting (instance-settings.ts), projects and clips may pick another (fonts.ts) */
  // a fontconfig list ("Inter, DejaVu Sans"), which this variable used to take, keeps booting: the first family is the
  // one asked for, and a family that is not installed falls back at render time (fonts.ts pickFont)
  CAPTION_FONT: z
    .string()
    .default("DejaVu Sans")
    .transform((v) => v.split(",")[0]!.trim())
    .pipe(fontFamilySchema),
});

export type Config = Omit<z.infer<typeof envSchema>, "SIGNUP_MODE" | "ALLOW_SIGNUP"> & { SIGNUP_MODE: "open" | "approval" | "closed" };

export interface Paths {
  root: string;
  uploads: string;
  projects: string;
  tmp: string;
  storage: string;
  project: (id: string) => string;
}

export function makePaths(dataDir: string): Paths {
  return {
    root: dataDir,
    uploads: path.join(dataDir, "uploads"),
    projects: path.join(dataDir, "projects"),
    tmp: path.join(dataDir, "tmp"),
    storage: path.join(dataDir, "storage"),
    project: (id: string) => path.join(dataDir, "projects", id),
  };
}

export class ConfigError extends Error {}

/**
 * Browser origins allowed to call the API with the user's cookie: auth's trustedOrigins and the CORS
 * allow-list. Outside production the Vite dev server (DEV_WEB_PORT) too, the one port vite.config.ts
 * listens on (strictPort), so the two cannot drift apart into an INVALID_ORIGIN on every sign-up.
 */
export function browserOrigins(config: Pick<Config, "NODE_ENV" | "APP_URL" | "DEV_WEB_PORT">): string[] {
  return config.NODE_ENV === "production" ? [config.APP_URL] : [config.APP_URL, `http://localhost:${config.DEV_WEB_PORT}`];
}

/**
 * Parse configuration from the environment (12-factor). Empty strings count as unset: `.env`
 * files and compose `env_file` commonly contain `FOO=` lines, and some AI SDK providers throw
 * at import time on an empty *_BASE_URL. The sanitised values are written back to process.env
 * because provider SDKs read their keys from there.
 */
export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  for (const [k, v] of Object.entries(env)) if (v === "") delete env[k];
  const parsed = envSchema.safeParse(env);
  if (!parsed.success) throw new ConfigError("Invalid environment:\n" + z.prettifyError(parsed.error));
  const { ALLOW_SIGNUP, ...rest } = parsed.data;
  const c: Config = {
    ...rest,
    SIGNUP_MODE: rest.SIGNUP_MODE ?? (ALLOW_SIGNUP !== undefined && !["1", "true", "yes", "on"].includes(ALLOW_SIGNUP.toLowerCase()) ? "closed" : "open"),
  };
  if (c.EMAIL_DRIVER !== "none" && !c.EMAIL_FROM) throw new ConfigError(`EMAIL_DRIVER=${c.EMAIL_DRIVER} requires EMAIL_FROM`);
  if (c.EMAIL_DRIVER === "smtp" && !c.SMTP_URL) throw new ConfigError("EMAIL_DRIVER=smtp requires SMTP_URL");
  if (c.EMAIL_DRIVER === "resend" && !c.RESEND_API_KEY) throw new ConfigError("EMAIL_DRIVER=resend requires RESEND_API_KEY");
  if (c.REQUIRE_EMAIL_VERIFICATION && c.EMAIL_DRIVER === "none") throw new ConfigError("REQUIRE_EMAIL_VERIFICATION needs an EMAIL_DRIVER");
  if (c.CAPTCHA_PROVIDER && (!c.CAPTCHA_SITE_KEY || !c.CAPTCHA_SECRET_KEY))
    throw new ConfigError("CAPTCHA_PROVIDER requires CAPTCHA_SITE_KEY and CAPTCHA_SECRET_KEY");
  if (c.STORAGE_DRIVER === "s3" && !c.S3_BUCKET) throw new ConfigError("STORAGE_DRIVER=s3 requires S3_BUCKET");
  if (c.REELSAW_EE && (!c.STRIPE_SECRET_KEY || !c.STRIPE_WEBHOOK_SECRET))
    throw new ConfigError("REELSAW_EE=true requires STRIPE_SECRET_KEY and STRIPE_WEBHOOK_SECRET");
  // a social platform's developer app is its id and its secret: half of one is a typo, not "off"
  for (const [id, secret] of [
    ["YOUTUBE_CLIENT_ID", "YOUTUBE_CLIENT_SECRET"],
    ["TIKTOK_CLIENT_KEY", "TIKTOK_CLIENT_SECRET"],
    ["INSTAGRAM_APP_ID", "INSTAGRAM_APP_SECRET"],
    ["FACEBOOK_APP_ID", "FACEBOOK_APP_SECRET"],
    ["X_CLIENT_ID", "X_CLIENT_SECRET"],
    ["LINKEDIN_CLIENT_ID", "LINKEDIN_CLIENT_SECRET"],
    ["THREADS_APP_ID", "THREADS_APP_SECRET"],
  ] as const)
    if (!c[id] !== !c[secret])
      throw new ConfigError(`${c[id] ? id : secret} is set without ${c[id] ? secret : id}; set both to offer that platform, or neither`);
  // the operator CLI (src/cli.ts) runs with both off on purpose
  if (!c.RUN_HTTP && !c.RUN_WORKERS && env["REELSAW_CLI"] !== "1") throw new ConfigError("RUN_HTTP and RUN_WORKERS are both false; nothing to run");
  if (c.NODE_ENV === "production" && c.BETTER_AUTH_SECRET.length < 32) throw new ConfigError("BETTER_AUTH_SECRET must be at least 32 characters in production");
  try {
    if (c.YTDLP_PROXY) parseYtdlpProxies(c.YTDLP_PROXY);
    parseTrustedProxies(c.TRUSTED_PROXIES);
  } catch (err) {
    throw new ConfigError(err instanceof Error ? err.message : String(err));
  }
  return c;
}
