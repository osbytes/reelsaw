# Configuration reference

Reelsaw is configured by environment variables (12-factor): a `.env` next to `docker-compose.yml`, or
the process environment. Empty values count as unset. [`.env.example`](../.env.example) (from source) and
[`deploy/.env.example`](../deploy/.env.example) (hosted install) list the same variables in file form.

Not everything is set here: admins change the **models** and **provider keys** at runtime under
Settings → System → Models, per-user quotas on the Users page, and the variables marked
"Runtime setting" below (sign-up policy, captcha, quotas, retention, upload limits, …) under
Settings → System, with `reelsaw settings` or the `set_instance_settings` tool. For those the
variable is the default and the stored value wins. The order in which `.env`, admin settings and
per-project settings combine is in [SETTINGS.md](SETTINGS.md).

The tables below are generated from the zod schema in `apps/server/src/config.ts` (names, types,
defaults) and `apps/server/scripts/docs-meta.ts` (descriptions). Run `pnpm docs:gen` after changing
either; `pnpm docs:check` fails when this file is stale.

<!-- generated:env -->
### Core

| Variable | Default | Description |
| --- | --- | --- |
| `NODE_ENV` | `development` | `production` enforces a 32+ character BETTER_AUTH_SECRET. The image sets it. |
| `PORT` | `3000` | Port the HTTP server listens on. |
| `HOST` | unset | Address the HTTP server binds. Unset: every interface, which a container needs. `127.0.0.1` keeps the app to this machine (the desktop app sets it). |
| `APP_URL` | `http://localhost:3000` | Public URL people open in the browser; used for auth cookies, CORS, the OAuth issuer and links in emails. |
| `DEV_WEB_PORT` | `5173` | Development only: the port of the Vite dev server (`pnpm dev`, docker-compose.dev.yml). Vite refuses to start when it is busy rather than moving to another port, and outside production the server trusts `http://localhost:<DEV_WEB_PORT>` for sign-in and CORS. Vite sends `/api` and `/media` to the server on `PORT`. |
| `REELSAW_VERSION` | `dev` | Release version baked into the image at build time (`dev` from source). |
| `REELSAW_COMMIT` | `unknown` | Git commit baked into the image at build time. |
| `REELSAW_BUILT_AT` | `unknown` | Build timestamp baked into the image. |
| `UPDATE_CHECK` | `true` | Ask GitHub for the latest release and tell admins in Settings → System, `reelsaw version` and the `check_for_update` tool when a newer one exists. Only the request leaves the machine (no ids, no usage). `false` never contacts GitHub. Runtime setting: admins can change it under Settings → System without a restart. |
| `UPDATE_CHECK_URL` | `https://api.github.com/repos/osbytes/reelsaw/releases/latest` | Releases endpoint the check asks (GitHub's `releases/latest` of this repository); change it for a fork or a mirror. |
| `UPDATE_CHECK_HOURS` | `6` | Hours between update checks (1–168). "Check now" in Settings asks at most once a minute. |
| `DATABASE_URL` | `x` | Postgres connection string. Compose sets it; set it yourself when running from source. |
| `DB_POOL_MAX` | unset | Connections in each process's Postgres pool (minimum 4). Unset: 10, and a worker process grows its pool to half its job slots plus 4 (logged at boot as "postgres pool sized to the job slots"). The app and every worker process hold their own, so keep the total under Postgres' `max_connections`. Set explicitly, the value is used as is, and the boot log warns when the job slots are more than twice it. Model-call slots use a separate small pool, and connections time out after 10 s to connect and 5 minutes idle inside a transaction (statements: `DB_STATEMENT_TIMEOUT_SECONDS`). |
| `DB_STATEMENT_TIMEOUT_SECONDS` | `300` | A query running longer than this is cancelled by Postgres, so a runaway one gives its pool connection back (0 = never). Migrations at boot are not bounded by it; they give up after waiting 10 s for a table lock instead, so a deploy never queues the app's queries behind one. |
| `BETTER_AUTH_SECRET` | `xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx` | 32+ random characters (`openssl rand -base64 32`). Signs sessions and encrypts the provider keys admins enter in Settings; rotating it makes those keys unreadable. |
| `DATA_DIR` | `./data` | Working directory for uploads, per-project scratch files, the local storage driver and caches. |
| `WEB_DIST` | unset | Directory of the built web app to serve. Unset: the bundled location. |
| `RUN_WORKERS` | `true` | Process pipeline jobs in this process. false for a web-only container. At least one of RUN_HTTP / RUN_WORKERS must be on. |
| `RUN_HTTP` | `true` | Serve HTTP in this process. false for a worker-only container. |
| `WORKER_ID` | unset | Stable name for this process on Settings → System → Workers. Unset: `hostname:pid`. Set it to the pod or container name when scaling workers so each replica stays recognisable. Two live processes must not share an id (they would overwrite each other's heartbeat and disk leases): if a process with the same id beat in the last 30 s, the new one appends `-` and four hex characters and logs a warning, so a pinned id on `docker compose --scale worker=N` still works. |
| `MAX_UPLOAD_MB` | `4096` | Largest accepted file upload in MB. Runtime setting: admins can change it under Settings → System without a restart. |
| `MAX_SOURCE_FILE_MB` | `8192` | Largest file yt-dlp may download for a link source, in MB (`--max-filesize`, and ingest stops a download with no size up front once it passes this). Runtime setting: admins can change it under Settings → System without a restart. |
| `ALLOW_PRIVATE_SOURCE_URLS` | `false` | `true` lets link sources point at LAN or loopback hosts (a NAS). Off, they are blocked (SSRF guard). The guard checks the first address only: yt-dlp follows redirects itself, so a shared or hosted instance also needs an egress proxy or network policy (see SECURITY.md, "URL sources and your network"). Runtime setting: admins can change it under Settings → System without a restart. |
| `CATALOG_URL` | `https://reelsaw.com/catalog/v1/index.json` | Reelsaw catalog manifest (sounds, icons, stickers for the Library's Browse panel), fetched hourly with ETag; the starter pack bundled in the image is used until a newer version arrives. Runtime setting: admins can change it under Settings → System without a restart. |

### Accounts and sign-up

| Variable | Default | Description |
| --- | --- | --- |
| `SIGNUP_MODE` | unset | `open`: anyone may sign up. `approval`: new accounts wait for an admin (a private box). `closed`: no sign-ups. The first account is always the admin. Unset: `open`, unless the deprecated ALLOW_SIGNUP says otherwise. A public instance with email confirmation, captcha and quotas should stay `open`, with sign-up rules (Settings → System → Sign-up rules, `reelsaw signup-rules`) holding the addresses, emails, domains or abuse flags that should wait for an admin. Runtime setting: admins can change it under Settings → System without a restart. Values: `open | approval | closed`. |
| `ALLOW_SIGNUP` | unset | Deprecated alias: `false` means SIGNUP_MODE=closed. Use SIGNUP_MODE. |
| `EMAIL_DRIVER` | `none` | Outgoing mail for approval notices, password resets, verification and the ready note (clips finished while you were away): `none`, `smtp` or `resend`. `none` leaves those features off. Values: `none | smtp | resend`. |
| `EVENT_PROJECT_DONE_READY_EMAIL_DELAY_MINUTES` | `20` | Minutes to wait after the first project in a batch finishes before the ready email, so several projects become one note (1–180, default 20). The note is sent only when an email driver is set and the account has not come back since those projects finished. Runtime setting: admins can change it under Settings → System without a restart. |
| `EMAIL_FROM` | unset | Sender, e.g. `Reelsaw <no-reply@example.com>`. Required with an email driver. |
| `SMTP_URL` | unset | SMTP connection, e.g. `smtps://user:pass@smtp.example.com:465`. Required with EMAIL_DRIVER=smtp. |
| `RESEND_API_KEY` | unset | Required with EMAIL_DRIVER=resend. |
| `REQUIRE_EMAIL_VERIFICATION` | `false` | With an email driver: users must click the verification link before they can sign in. The link works for 24 hours and is single-use; an expired one offers a new send. Runtime setting: admins can change it under Settings → System without a restart. |
| `TRUST_PROXY` | `false` | `true` when a reverse proxy (Caddy, nginx, Cloudflare, a platform's edge) sits in front of the app: the client address then comes from the proxy's header (see `TRUSTED_PROXY_HEADER`, `TRUSTED_PROXY_HOPS`, `TRUSTED_PROXIES`). Default `false`, for an app exposed directly (what the compose files and installers set up): the address is the connection's own, and any forwarding header a client sends is ignored. The address keys the sign-in and sign-up rate limits, the accounts-per-address cap and the OAuth client-registration limit; behind a proxy with this off, every client shares the proxy's address in them (the app warns once when a request carries the header). |
| `TRUSTED_PROXY_HOPS` | `1` | With `x-forwarded-for`: how many trusted proxies sit in front of the app, each appending the address it saw. The client is the entry that many places from the right, so entries a client prepends are ignored. 1 for Caddy alone, 2 for Cloudflare in front of Caddy. |
| `TRUSTED_PROXY_HEADER` | `x-forwarded-for` | Header that carries the client address when `TRUST_PROXY` is on: `x-forwarded-for` (default; Caddy, nginx, most load balancers), `cf-connecting-ip` (Cloudflare, with the origin closed to everything else) or `x-real-ip` (Railway, whose edge sets it to the visitor's address). Only the selected header is read, so a client cannot choose its address by sending a different one. Values: `x-forwarded-for | cf-connecting-ip | x-real-ip`. |
| `TRUSTED_PROXIES` | unset | With `TRUST_PROXY`: the addresses or CIDR ranges of the proxies allowed to name the client, comma-separated (`172.16.0.0/12` for a proxy container on a Docker network, `127.0.0.1,::1` for one on the same host). A request from any other address is keyed on its own address and its header ignored, so a client that reaches the app's port around the proxy cannot choose its address. Empty (default) trusts the header from any connection: only safe when the port is reachable through the proxy alone. |
| `MAX_SIGNUPS_PER_IP_PER_DAY` | `0` | Accounts one network address may create per day (sign-up guard). 0 = unlimited. Runtime setting: admins can change it under Settings → System without a restart. |
| `BLOCK_DISPOSABLE_EMAILS` | `false` | Refuse sign-ups from known temporary-address domains. Runtime setting: admins can change it under Settings → System without a restart. |
| `TERMS_URL` | unset | Terms of service link shown on the sign-up form when set. Runtime setting: admins can change it under Settings → System without a restart. |
| `PRIVACY_URL` | unset | Privacy policy link shown on the sign-up form when set. Runtime setting: admins can change it under Settings → System without a restart. |
| `CAPTCHA_PROVIDER` | unset | Bot protection on sign-up, sign-in and password reset: `cloudflare-turnstile`, `google-recaptcha` or `hcaptcha`. Needs both keys below. Runtime setting: admins can change it under Settings → System without a restart. Values: `cloudflare-turnstile | google-recaptcha | hcaptcha`. |
| `CAPTCHA_SITE_KEY` | unset | Public captcha key. Runtime setting: admins can change it under Settings → System without a restart. |
| `CAPTCHA_SECRET_KEY` | unset | Secret captcha key. Runtime setting: admins can change it under Settings → System without a restart. |
| `MCP_OAUTH` | `false` | MCP over OAuth 2.1 so claude.ai and Claude Desktop connectors sign in with the browser. API keys always work. |
| `HEALTH_DETAILS` | `false` | Include machine numbers in `GET /api/health` for anonymous callers (private networks only). Admins always get them. Runtime setting: admins can change it under Settings → System without a restart. |

### Models

| Variable | Default | Description |
| --- | --- | --- |
| `AI_MODEL` | `openai:gpt-4o-mini` | Default language model as `provider:model` (`openai:gpt-4o-mini`, `anthropic:claude-sonnet-4-5`, `google:gemini-2.5-flash`, `groq:llama-3.3-70b-versatile`, `gateway:anthropic/claude-sonnet-4-5`, `opencode:<model>`, `opencode-go:<model>`, `compat:<model>`). Admins can override it at runtime under Settings -> System -> Models. |
| `TRANSCRIPTION_MODEL` | `openai:whisper-1` | Default speech-to-text model as `provider:model`, e.g. `openai:whisper-1`, `deepgram:nova-3`, `assemblyai:best`, `groq:whisper-large-v3-turbo`, `gateway:openai/whisper-1`, a Speaches model through OPENAI_BASE_URL, or a compatible router's model (`openrouter:openai/whisper-large-v3-turbo`). It must return word timestamps; boot transcribes a 5-second test clip once to check, and refuses a model that does not (e.g. `openai:gpt-4o-transcribe`). |
| `MODEL_CHECK` | `strict` | `strict`: boot stops when the language or transcription model does not answer. `warn`: Reelsaw starts anyway, admins see why and choose models under Settings -> System -> Models, new projects wait until they work, and the check repeats every 30 s. The desktop app sets `warn`. Values: `strict | warn`. |
| `TRANSCRIPT_ALIGN_MODEL` | unset | Model that re-aligns cut boundaries on short windows. Unset: TRANSCRIPTION_MODEL. A bigger whisper here is cheap and pays off. |

### Provider keys

| Variable | Default | Description |
| --- | --- | --- |
| `OPENAI_API_KEY` | unset | OpenAI key. With OPENAI_BASE_URL it is the key for that server (`local` for Speaches). |
| `OPENAI_BASE_URL` | unset | Point the OpenAI provider at a local OpenAI-compatible server (Speaches, LM Studio, vLLM), e.g. `http://speaches:8000/v1`. It also moves `openai:` transcription there, so use OPENAI_COMPATIBLE_BASE_URL for a cloud router such as OpenRouter. |
| `OPENAI_API_MODE` | unset | `responses` (OpenAI default) or `chat`. Defaults to `chat` whenever OPENAI_BASE_URL is set. Values: `responses | chat`. |
| `ANTHROPIC_API_KEY` | unset | Anthropic key (language model only; Anthropic has no speech-to-text). |
| `GOOGLE_GENERATIVE_AI_API_KEY` | unset | Google Gemini key. |
| `GROQ_API_KEY` | unset | Groq key (language and transcription models). |
| `DEEPGRAM_API_KEY` | unset | Deepgram key (transcription). |
| `ASSEMBLYAI_API_KEY` | unset | AssemblyAI key (transcription). |
| `AI_GATEWAY_API_KEY` | unset | Vercel AI Gateway: one key for every cloud vendor as `gateway:<vendor>/<model>`, list-price tokens, per-request cost in eval reports. |
| `VERCEL_OIDC_TOKEN` | unset | Alternative to AI_GATEWAY_API_KEY on Vercel-hosted deployments (injected by the platform). |
| `OPENCODE_API_KEY` | unset | OpenCode Console key (language models only). One key lists both plans: pay-per-token Zen models as `opencode:<model>` and, with a Go subscription, Go models as `opencode-go:<model>`. Go is meant for coding agents and has 5-hour, weekly and monthly caps. |
| `OPENCODE_BASE_URL` | `https://opencode.ai/inference` | OpenCode inference root: Zen chats at `<root>/openai/v1` and lists models at `<root>/v1/models`; Go chats at `<root>/go/openai/v1` and lists models at `<root>/go/v1/models`. Change it only for a proxy or a test server. |
| `OPENAI_COMPATIBLE_BASE_URL` | unset | Generic OpenAI-compatible server, addressed as `compat:<model>`, for language models and, through its `/audio/transcriptions`, transcription (Ollama: `http://host.docker.internal:11434/v1`, OpenRouter: `https://openrouter.ai/api/v1`). |
| `OPENAI_COMPATIBLE_API_KEY` | unset | Key for the compat server (`ollama` for Ollama). |
| `OPENAI_COMPATIBLE_NAME` | `compat` | Provider prefix used for the compat server, i.e. the `compat` in `compat:<model>` (`openrouter` gives `openrouter:anthropic/claude-sonnet-4.5`). |
| `OPENAI_COMPATIBLE_STRUCTURED_OUTPUTS` | `true` | Ask the compat server for `response_format: json_schema`. Set false for servers that choke on it; parsing falls back to lenient. |
| `PEXELS_API_KEY` | unset | Pexels key (free): stock photos and portrait videos in Library → Browse. Empty = hidden. Runtime setting: admins can change it under Settings → System without a restart. |
| `PIXABAY_API_KEY` | unset | Pixabay key (free): photos, illustrations, vectors and videos in Library → Browse. Results are cached 24 h; files are downloaded, never hotlinked. Empty = hidden. Runtime setting: admins can change it under Settings → System without a restart. |
| `FREESOUND_API_KEY` | unset | Freesound key (free): CC0 (or CC-BY) sound effects in Library → Browse. Empty = hidden. Runtime setting: admins can change it under Settings → System without a restart. |
| `GIPHY_API_KEY` | unset | Giphy key: GIFs and stickers in Library → Browse (shows "Powered by GIPHY"). Empty = hidden. Runtime setting: admins can change it under Settings → System without a restart. |
| `KLIPY_API_KEY` | unset | Klipy key: GIF search in Library → Browse (experimental). Empty = hidden. Runtime setting: admins can change it under Settings → System without a restart. |
| `ICONIFY_API_URL` | `https://api.iconify.design` | Iconify API for icon search (permissive sets only: lucide, tabler, mdi, ph, heroicons, ri, solar); point it at a self-hosted instance if you prefer. https only. Runtime setting: admins can change it under Settings → System without a restart. |
| `OPENVERSE_ENABLED` | `false` | Show Openverse (CC0 and CC-BY images and audio, no key) in Library → Browse. Runtime setting: admins can change it under Settings → System without a restart. |

### Pipeline tuning

| Variable | Default | Description |
| --- | --- | --- |
| `RENDER_CONCURRENCY` | `auto` | Parallel renders per worker. `auto` follows CPUs and free memory (see the resource governor); a number pins it. |
| `STAGE_CONCURRENCY` | `auto` | Jobs of each pipeline stage (ingest, transcribe, analyze, the transcript refine steps, prepare) one worker takes at once. `auto`: for a stage that waits on a self-hosted model, what the provider gate lets that model run (`PROVIDER_CONCURRENCY`, at least 2); for a cloud model or ingest, what the worker's memory allows (1 GB a job, 2 to 8). It follows a model or provider change made while running within about 15 s. A number pins every stage. The shot-cut refine step stays at 1 and renders follow `RENDER_CONCURRENCY`. |
| `SCENE_SCAN_THREADS` | `0` | Decoder threads for the shot-cut scan, a full decode of every source before clips are picked. 0 = auto: 1 to 4, from the cores no other job of this process has leased (docs/specs/resource-leases.md). A number pins it; 1 is the old behaviour. |
| `TRANSCRIBE_CHUNK_SECONDS` | `600` | Audio is split into chunks of this length for transcription APIs with upload limits. |
| `TRANSCRIBE_CONCURRENCY` | `0` | Parallel chunk transcriptions. 0 = auto: 1 for a self-hosted OPENAI_BASE_URL, 3 for cloud vendors. |
| `ANALYZE_CONCURRENCY` | `0` | Parallel LLM calls while finding and scoring moments. 0 = auto: 1 for a self-hosted model, 4 for cloud. |
| `LLM_CALL_TIMEOUT_SECONDS` | `0` | Longest one model call may take (all its HTTP attempts together) before the step is stopped and retried. 0 = auto: 120 s for a hosted model, 600 s for a self-hosted one (Ollama, a compatible server), and for a self-hosted transcription at least twice the chunk's audio length. Time spent waiting for a provider slot (PROVIDER_CONCURRENCY) does not count. A slow CPU-only model may need more. Runtime setting: admins can change it under Settings → System without a restart. |
| `LLM_MAX_OUTPUT_TOKENS` | `16384` | Longest answer a hosted model may give, in tokens, sent as the call's output limit (0 = the provider's own maximum). Every step's answer is a short JSON object, far under the default; the limit stops a runaway answer from running to the provider's maximum and being billed for. Self-hosted servers (the compatible server, `openai` with `OPENAI_BASE_URL`) are not given one: some refuse a limit larger than the room left in their context. |
| `STAGE_IDLE_TIMEOUT_MINUTES` | `0` | A stage made of checkpointed steps (finding moments) is stopped when no step has finished for this long; Retry continues where it stopped. 0 = auto: 1.5 times the model call timeout. Runtime setting: admins can change it under Settings → System without a restart. |
| `PROVIDER_CONCURRENCY` | unset | Model calls in flight per provider across every app and worker process, e.g. `compat=2,openai=2` (`compat` = the compatible provider's name). Unset providers: 2 for a self-hosted compatible server, 1 for openai with OPENAI_BASE_URL (a local whisper uses every core per call), unlimited for cloud. Time a call waits here does not count against its time limit. |
| `ANALYZE_SCORE_SAMPLES` | `0` | Rubric samples per candidate (the median is kept). 0 = auto: 1 self-hosted, 3 cloud. |
| `ANALYZE_PAIRWISE` | `auto` | Pairwise re-ranking of the top clips with position swapping. `auto` = on for cloud models only. Values: `auto | on | off`. |
| `ANALYZE_PAIRWISE_PASSES` | `3` | Sliding pairwise passes over the top 10 candidates. 3 passes = 48 judge calls, 1 = 18. |
| `ANALYZE_SCORE_RULE` | `relative` | How auto mode drops weak picks. `relative`: below max(ANALYZE_MIN_SCORE_FLOOR, median - ANALYZE_SCORE_MAD_K x MAD) of the run's scores, so it holds across judges. `absolute`: the old fixed cutoff of 45. The best clip is always kept. Values: `relative | absolute`. |
| `ANALYZE_MIN_SCORE_FLOOR` | `25` | With the relative rule: never keep a clip whose rubric total is below this (25 means the judge called it unpostable). |
| `ANALYZE_SCORE_MAD_K` | `1` | With the relative rule: how many median absolute deviations below the median still count as a keeper. |
| `ANALYZE_JUDGE_MODEL` | unset | Model that scores and compares candidates, as `provider:model` (e.g. `anthropic:claude-sonnet-4-5`). Unset: the language model. |
| `TRANSCRIPT_BIAS` | `true` | Feed entities from the video metadata (channel, title, description, tags) and the project's "Names & terms" to the transcriber as vocabulary hints. Set false and those per-project hints are silently ignored. |
| `TRANSCRIPT_CORRECTION` | `true` | After transcription, let the language model fix misheard entity names (constrained to fuzzy matches). On by default. Instance ceiling: off skips it for every project; when on, a project may opt out via `refineEntities`. Runtime setting: admins can change it under Settings → System without a restart. |
| `DISFLUENCY_REMOVAL` | `false` | Detect fillers, repetitions and false starts and cut them from captions. Off by default. Instance ceiling: projects opt in via `refineDisfluency` when this is on. Runtime setting: admins can change it under Settings → System without a restart. |
| `DISFLUENCY_LLM` | `false` | Add a model pass to the rule-based disfluency pass. Off by default. Instance ceiling: projects opt in via `disfluencyLlm` when this is on. Runtime setting: admins can change it under Settings → System without a restart. |
| `REFINE_SCENES` | `true` | Scan the whole video for on-screen text (burned-in captions, watermarks, slides) during refine, so captions avoid it and slides are shown whole. On by default. Instance ceiling: off skips it for every project; when on, a project may opt out via `refineScenes`. Shot cuts do not depend on it: every project detects them before clip selection. Runtime setting: admins can change it under Settings → System without a restart. |
| `TRANSCRIPT_AUTO_FIX_CONFIDENCE` | `0.85` | Corrections at or above this model confidence are applied automatically; the rest wait for the user. |
| `FACE_DETECTION` | `true` | Face detection for automatic layout (follow crop, stacked webcam). false = fit only. |
| `LAYOUT_MIN_FACE_RATIO` | `0.6` | Share of sampled frames that must contain a face before a clip gets a face-following layout. |
| `LAYOUT_MIN_FACE_SIZE` | `0.18` | Median face height / frame height needed for a face-following layout. |

### On-device models (face, text, voice, alignment)

| Variable | Default | Description |
| --- | --- | --- |
| `ASR_CACHE_DAYS` | `14` | Speech-to-text results cache under DATA_DIR/cache/asr (and under cache/asr/ in the bucket with STORAGE_DRIVER=s3, shared by every host); entries older than this are pruned at boot and by the hourly sweep. |
| `FACE_MODEL_PATH` | `./models/yunet-2026may.onnx` | YuNet face detection ONNX model (landmarks included). Ships in the image; `pnpm models:download` fetches it for runs outside Docker. |
| `ASD_MODEL` | `true` | LR-ASD audio-visual active speaker detection: who is talking in a two-person split, so the clip cuts to them, and among the people of each shot under "Follow speaker". false, or model files missing (a warning at boot), = the older mouth-motion synchrony heuristic. Costs about a second of CPU per second of split footage. |
| `ASD_MODEL_DIR` | `./models/lr-asd` | LR-ASD model directory (`audio_frontend.onnx`, `visual_frontend.onnx`, `av_backend.onnx`). |
| `TEXT_DETECTION` | `true` | Burned-in caption and watermark detection (PP-OCRv4, CPU). false = never hide source text. |
| `VAD` | `true` | Silero voice activity detection for tightening long pauses. false = never trim silence. |
| `ALIGNER` | `true` | wav2vec2 CTC forced alignment for exact word boundaries at filler cuts. false = whisper-only search. |
| `ONNX_EXECUTION_PROVIDER` | `cpu` | Where the face, text, alignment and active speaker models run: `cpu`, `cuda` (Linux, needs the onnxruntime CUDA provider plus CUDA 12 and cuDNN 9 in the image, which the published image does not carry), `coreml` (macOS) or `dml` (Windows). A provider that cannot load falls back to cpu with a warning; Settings → System and `reelsaw machine` show where each model landed. Measured on Apple silicon, CoreML was slower than the CPU for all three models, so cpu stays the default. The VAD always runs on the CPU. Values: `cpu \| cuda \| coreml \| dml`. Values: `cpu | cuda | coreml | dml`. |
| `ALIGN_MODEL_DIR` | `./models/wav2vec2-base-960h` | wav2vec2 model directory. |
| `VAD_MODEL_PATH` | `./models/silero-vad.onnx` | Silero VAD ONNX model. |
| `TEXT_MODEL_PATH` | `./models/ppocrv4-det.onnx` | PP-OCRv4 text detector ONNX model. |

### Storage

| Variable | Default | Description |
| --- | --- | --- |
| `STORAGE_DRIVER` | `local` | `local` (inside DATA_DIR) or `s3`. Values: `local | s3`. |
| `STORAGE_LOCAL_DIR` | unset | Directory for the local driver. Unset: DATA_DIR/storage. |
| `S3_BUCKET` | unset | Bucket name. Required with STORAGE_DRIVER=s3. |
| `S3_REGION` | `us-east-1` | Bucket region. |
| `S3_ENDPOINT` | unset | Custom endpoint for MinIO, R2, B2 and similar. Empty for AWS. |
| `S3_ACCESS_KEY_ID` | unset | Access key id. |
| `S3_SECRET_ACCESS_KEY` | unset | Secret access key. |
| `S3_FORCE_PATH_STYLE` | `false` | Path-style addressing; required for MinIO. |
| `S3_PREFIX` | unset | Optional key prefix inside the bucket. |
| `S3_PUBLIC_URL` | unset | Serve clips from a public bucket or CDN at this base URL instead of presigned URLs. |
| `S3_PRESIGN_EXPIRES` | `3600` | Presigned URL lifetime in seconds (at most 604800, the 7-day SigV4 limit). |
| `CLEANUP_WORKDIR` | `true` | Delete audio, chunks and subtitle intermediates when a project finishes. |

### Quotas, retention and history

| Variable | Default | Description |
| --- | --- | --- |
| `MAX_REQUESTS_PER_MINUTE` | `0` | Changes (API mutations, MCP tool calls) an account may make per minute. 0 = unlimited. Runtime setting: admins can change it under Settings → System without a restart. |
| `MAX_REQUESTS_PER_HOUR` | `0` | Changes an account may make per hour. 0 = unlimited. Runtime setting: admins can change it under Settings → System without a restart. |
| `MEDIA_LINK_TTL_DAYS` | `90` | Days a share link works unless the owner picks fewer (1-3650). Runtime setting: admins can change it under Settings → System without a restart. |
| `MEDIA_LINK_ALLOW_NEVER` | `true` | `true` lets owners make a share link that never expires (they can still revoke it). Hosted sets `false`. Runtime setting: admins can change it under Settings → System without a restart. |
| `MEDIA_LINK_RETENTION_DAYS` | `30` | Days a revoked or expired share link stays listed (so the owner can see why it stopped) before it is deleted. 0 = keep. Runtime setting: admins can change it under Settings → System without a restart. |
| `MEDIA_LINKS_REDIRECT` | `false` | S3 only: answer a share link with a 302 to a presigned URL instead of streaming the object through the app. Off by default because schedulers and Instagram document only a direct public URL; turn on after checking yours follow redirects. |
| `MAX_WEBHOOKS_PER_USER` | `10` | Webhook endpoints an account may add. 0 = unlimited. Runtime setting: admins can change it under Settings → System without a restart. |
| `MAX_LAYER_TEMPLATES_PER_USER` | `100` | Layer templates an account may keep; removed ones count while they can be restored (30 days). 0 = unlimited. Runtime setting: admins can change it under Settings → System without a restart. |
| `ALLOW_PRIVATE_WEBHOOK_URLS` | `false` | `true` lets webhook URLs point at LAN or loopback hosts (a self-hosted n8n next to Reelsaw), over http too. Off, they must be public https; every delivery is checked again and pinned to the checked address. Runtime setting: admins can change it under Settings → System without a restart. |
| `WEBHOOK_DELIVERY_RETENTION_DAYS` | `14` | Days the webhook delivery log keeps a row (request, answer, attempts). 0 = keep. Runtime setting: admins can change it under Settings → System without a restart. |
| `WEBHOOK_CONCURRENCY` | `8` | Webhook deliveries in flight per worker process (each waits at most 10 s for the receiver). |
| `EVENT_REPLAY_LIMIT` | `300` | Events a project page replays when it connects (progress ticks never replay); older ones load on request. |
| `MAX_PROJECTS_PER_USER` | `0` | Quota: projects per account. 0 = unlimited. Admins can override per user on the Users page. Runtime setting: admins can change it under Settings → System without a restart. |
| `MAX_SOURCE_MINUTES_PER_DAY` | `0` | Quota: minutes of source video per account per day. 0 = unlimited. Runtime setting: admins can change it under Settings → System without a restart. |
| `MAX_NEW_PROJECTS_PER_HOUR` | `0` | Quota: new projects per account per hour. 0 = unlimited. Runtime setting: admins can change it under Settings → System without a restart. |
| `MAX_LIVE_JOBS_PER_USER` | `0` | Quota: jobs a user's own requests may have queued or running at once (hosted: e.g. 12). Pipeline hand-offs are never refused and do not count. 0 = unlimited. Runtime setting: admins can change it under Settings → System without a restart. |
| `MAX_RERENDERS_PER_HOUR` | `0` | Quota: re-renders, hand-made clips and re-runs (re-analyze, refine) per account per hour. 0 = unlimited. Runtime setting: admins can change it under Settings → System without a restart. |
| `MAX_MANUAL_CLIPS_PER_USER` | `0` | Quota: clips an account may add by hand (`create_clip`, a time range of its own) in total; deleted clips still count. The hosted Free plan allows 1. 0 = unlimited. Runtime setting: admins can change it under Settings → System without a restart. |
| `MAX_STORAGE_MB` | `0` | Quota: sources + uploads + rendered clips + intros/outros kept per account, in MB; checked at upload and project creation. Deleted items count until they are deleted forever. 0 = unlimited. Runtime setting: admins can change it under Settings → System without a restart. |
| `MAX_SOURCE_MINUTES_PER_MONTH` | `0` | Quota: minutes of source video per account per period: the billing period when the account has a plan (ee), else the UTC calendar month. 0 = unlimited. Runtime setting: admins can change it under Settings → System without a restart. |
| `WATERMARK_NON_ADMINS` | `true` | Burn a small text watermark into the clips of accounts that are not admins. A paid plan removes it; admins can switch it per user on the Users page (Limits). Runtime setting: admins can change it under Settings → System without a restart. |
| `WATERMARK_TEXT` | `reelsaw.com` | The watermark text, shown under the logo. To burn in the logo alone, clear it under Settings → System → Limits (or `reelsaw settings set WATERMARK_TEXT=`): an empty value in `.env` counts as unset and gives the default. Runtime setting: admins can change it under Settings → System without a restart. |
| `WATERMARK_LOGO_PATH` | `./assets/watermark.png` | PNG composited above the watermark text (top-left under the platform top band, 18% of the frame width, 95% opacity). An unreadable file logs a warning and leaves the text watermark alone. |
| `SOURCE_RETENTION_DAYS` | `0` | Delete the stored source video of a finished project unchanged for this many days (no change to the project, an edit of one of its clips, or a transcript fix; store object, local copy, full-quality windows, and an uploaded file's kept copy). Rows stay; Retry on the project fetches a link's source again, after which clips can be re-rendered (until then a render fails with a message saying so); an uploaded video has to be uploaded again as a new project. Projects marked Keep are exempt; a hosted plan may set its own number (`retention` in ee/billing/plans.ts). 0 = keep. Runtime setting: admins can change it under Settings → System without a restart. |
| `CLIP_RETENTION_DAYS` | `0` | Delete the rendered file and thumbnail of a clip unchanged for this many days, from the store and local disk. Rows stay; re-rendering a clip brings it back while the source is there. Projects marked Keep are exempt; a hosted plan may set its own number. 0 = keep. Runtime setting: admins can change it under Settings → System without a restart. |
| `PROJECT_RETENTION_DAYS` | `0` | Move a finished (done or failed) project unchanged for this many days (no change to the project, an edit of one of its clips, or a transcript fix) to Deleted, as if its owner deleted it: restorable for `DELETED_RETENTION_DAYS`, then purged with its files. Projects marked Keep are exempt; a hosted plan may set its own number. 0 = keep. Runtime setting: admins can change it under Settings → System without a restart. |
| `RETENTION_NOTICE_DAYS` | `0` | With any of the three retention numbers above on: tell the owner this many days ahead (a `retention.notice` event in the project's activity, and an email when an email driver is set and the account keeps the `retention` email topic on: each notice in exactly one email, the notices of about an hour in one), and remove nothing sooner than this many days after the email that covered it (after the notice when no email goes to the account), so lowering a number never deletes without warning. 0 = no notice: remove when due. Runtime setting: admins can change it under Settings → System without a restart. |
| `DELETED_RETENTION_DAYS` | `7` | Deleted projects and clips replaced by a re-analyze stay restorable this long (Deleted page), then their rows and files are purged. Storage still counts until then (or until the owner deletes them forever). 0 = keep forever. Runtime setting: admins can change it under Settings → System without a restart. |
| `SCRATCH_CACHE_HOURS` | `24` | With `STORAGE_DRIVER=s3`, the copies of sources and rendered clips under `DATA_DIR/projects` are a cache of the bucket: the hourly sweep evicts the ones of finished projects idle this long (a job pulls them back when it needs them), and a job short of disk evicts the least recently used ones first before it gives up. 0 = keep them on the worker. Nothing to evict with the local store (scratch and store are one hardlinked file). Runtime setting: admins can change it under Settings → System without a restart. |
| `EVENT_RETENTION_DAYS` | `90` | Prune project events after N days (each project keeps its created / run.started / done rows). 0 = keep. Runtime setting: admins can change it under Settings → System without a restart. |
| `LLM_USAGE_RETENTION_DAYS` | `180` | Prune model-call usage rows after N days. 0 = keep. Runtime setting: admins can change it under Settings → System without a restart. |
| `ADMIN_EVENT_RETENTION_DAYS` | `365` | Prune the admin event log after N days. 0 = keep. Runtime setting: admins can change it under Settings → System without a restart. |
| `DECISION_RETENTION_DAYS` | `0` | Prune the decision log (users' accepts, rejects and edits, kept after their project is deleted so Reelsaw can learn from them) after N days. 0 = keep. Runtime setting: admins can change it under Settings → System without a restart. |
| `STEP_RETENTION_DAYS` | `14` | Drop the saved checkpoints of a finished project (the finding-moments windows a Retry reuses) after N days without change. 0 = keep. Runtime setting: admins can change it under Settings → System without a restart. |

### Social posting (docs/SOCIAL.md)

| Variable | Default | Description |
| --- | --- | --- |
| `SOCIAL_REDIRECT_BASE_URL` | unset | Base of the OAuth return address registered in each developer app: `<base>/api/social/callback/<platform>`. Unset: APP_URL. Set it when the platforms must call back on another host than people use (a tunnel while developing). |
| `SOCIAL_TOKEN_SECRET` | unset | Key (16+ characters) that seals connected accounts' tokens at rest (AES-256-GCM). Unset: BETTER_AUTH_SECRET. To rotate: move the old value to SOCIAL_TOKEN_SECRET_PREVIOUS, set a new one, restart, run `reelsaw social reseal`. |
| `SOCIAL_TOKEN_SECRET_PREVIOUS` | unset | Comma-separated earlier SOCIAL_TOKEN_SECRET values still accepted for reading tokens while they are sealed again. Empty once `reelsaw social reseal` reports none left. |
| `SOCIAL_POST_CONCURRENCY` | `2` | Social posts uploaded at once per worker process (each streams a rendered clip to a platform). |
| `YOUTUBE_CLIENT_ID` | unset | Google OAuth client id (Web application) with the YouTube Data API v3 enabled. With its secret: YouTube Shorts posting is offered. |
| `YOUTUBE_CLIENT_SECRET` | unset | Google OAuth client secret for YOUTUBE_CLIENT_ID. |
| `TIKTOK_CLIENT_KEY` | unset | TikTok for Developers client key with Login Kit and the Content Posting API (Direct Post). Unaudited apps can only post privately. |
| `TIKTOK_CLIENT_SECRET` | unset | TikTok client secret for TIKTOK_CLIENT_KEY. |
| `INSTAGRAM_APP_ID` | unset | Meta app id with the Instagram API with Instagram Login (professional accounts only). |
| `INSTAGRAM_APP_SECRET` | unset | Instagram app secret for INSTAGRAM_APP_ID. |
| `FACEBOOK_APP_ID` | unset | Meta app id with Facebook Login for Business: posts Reels to the Pages the person manages. |
| `FACEBOOK_APP_SECRET` | unset | Facebook app secret for FACEBOOK_APP_ID. |
| `X_CLIENT_ID` | unset | X developer app OAuth 2.0 client id (confidential client). Posting video needs a paid API tier. |
| `X_CLIENT_SECRET` | unset | X OAuth 2.0 client secret for X_CLIENT_ID. |
| `LINKEDIN_CLIENT_ID` | unset | LinkedIn app client id with the Share on LinkedIn and Sign In with LinkedIn using OpenID Connect products. |
| `LINKEDIN_CLIENT_SECRET` | unset | LinkedIn client secret for LINKEDIN_CLIENT_ID. |
| `THREADS_APP_ID` | unset | Meta app id with the Threads API. Threads fetches the video from a share link, so APP_URL must be reachable from the internet. |
| `THREADS_APP_SECRET` | unset | Threads app secret for THREADS_APP_ID. |

### Enterprise edition and billing (hosted)

| Variable | Default | Description |
| --- | --- | --- |
| `REELSAW_EE` | `false` | Load the enterprise edition (`apps/server/src/ee`, its own licence): billing through Stripe, plans that set each account's limits. Off, nothing in that folder runs. See docs/specs/ee.md. |
| `STRIPE_SECRET_KEY` | unset | Stripe secret key (`sk_live_…` / `sk_test_…`). Required with REELSAW_EE. |
| `STRIPE_WEBHOOK_SECRET` | unset | Signing secret of the webhook endpoint `POST /api/billing/webhook` (`whsec_…`). Required with REELSAW_EE. |
| `STRIPE_MANAGED_PAYMENTS` | `false` | Enable Stripe Managed Payments (Stripe as merchant of record: it files sales tax and VAT) on every Checkout Session. The Stripe account must be approved for it first. |
| `STRIPE_API_BASE` | unset | Development only: an origin that stands in for api.stripe.com (stripe-mock, or `test/stripe-mock.ts`). Never set in production. |
| `BILLING_GRACE_DAYS` | `7` | Days a past-due subscription keeps its plan after the first failed payment; then the account falls back to Free. |
| `FREE_RESERVE_CORES` | `0` | Cores of each machine that Free accounts' jobs leave for paid ones: a Free scan is granted fewer threads and a Free render waits in the queue rather than take them. 0 = no reserve; hosted runs 2. |

### Resource governor and workers

| Variable | Default | Description |
| --- | --- | --- |
| `STALL_MINUTES` | `15` | A running job with no progress event for this long is reported (log and UI) as stalled. Runtime setting: admins can change it under Settings → System without a restart. |
| `SHUTDOWN_GRACE_SECONDS` | `300` | On SIGTERM wait this long for running jobs to finish before exiting, so deploys stop interrupting renders. Compose kills the container at `STOP_GRACE_PERIOD` (default 330s): when you raise this above 300, set STOP_GRACE_PERIOD to at least SHUTDOWN_GRACE_SECONDS + 30s in .env. The app warns at boot when it is above 300. |
| `MAX_CPU_PERCENT` | `90` | Heavy steps wait while total CPU time is busier than this (measured, any OS). |
| `MIN_FREE_MEM_MB` | `512` | Heavy steps wait while free memory is below this. |
| `MIN_FREE_DISK_MB` | `2048` | Floor that must stay free. A job that also needs scratch checks the floor plus that scratch against free space net of what jobs in flight have already leased on the volume, and leases its own in the same step, so two jobs cannot both pass on the same bytes; short of disk it first evicts scratch copies the S3 store still has (`SCRATCH_CACHE_HOURS`), then waits for other jobs' leases to come back, or, short of real bytes, moves to another worker that has the room or fails the run when none does. A worker below the floor with nothing left to evict stops taking media jobs while another worker has the room, until it is 1 GB above the floor again (Settings → System → Workers shows "disk full"); a single box fails the job instead. |
| `RESOURCE_WAIT_MAX_SECONDS` | `900` | Longest a step waits for CPU, memory, or disk other jobs have leased but not written yet. A shortfall of real bytes does not wait: eviction, hand-off or failure. |

### Logging, tracing and telemetry

| Variable | Default | Description |
| --- | --- | --- |
| `LOG_LEVEL` | `info` | A level (`trace`..`silent`) optionally followed by per-module overrides, e.g. `info,render=debug,http=warn`. Change it without a restart with `reelsaw log-level`. |
| `LOG_FORMAT` | `auto` | `auto` (pretty on a terminal, JSON otherwise), `json` or `pretty`. Values: `auto | json | pretty`. |
| `OTEL_ENABLED` | `false` | OpenTelemetry traces, logs and metrics over OTLP/HTTP. Independent of SENTRY_DSN — set OTEL_EXPORTER_OTLP_ENDPOINT (and HEADERS) explicitly. Logs are the pino lines that pass their level, sent to `/v1/logs` (Sentry accepts these). Prompt, transcript and address fields stay in the local log only. AI SDK calls are GenAI spans (`invoke_agent analyze.map`: model, tokens, finish reason, the project/stage/step/prompt-version ids) and never carry the prompt or the answer. Sentry does not accept OTLP metrics; those go through SENTRY_DSN when metrics are left on. See the OTEL_* variables at the end. |
| `SENTRY_DSN` | unset | Sentry DSN. Set, the server reports every `error` or `fatal` log line that carries an error (5xx responses, unexpected MCP tool errors, a job's final failed attempt, jobs the reconciler gave up on, failed emails and billing syncs), tagged with the line's ids, and checks in the worker heartbeat, reconciler and billing reconcile as cron monitors; the web app reports render errors and unhandled rejections other than 4xx refusals (the DSN is public and handed to the browser). Does not configure the OTLP exporter. When OTEL is on, the endpoint is Sentry, and metrics are left on, Node runtime gauges and the application metrics (docs/OBSERVABILITY.md, Metrics) are sent through this DSN, because Sentry does not ingest OTLP metrics. Unset, nothing is sent. |
| `SENTRY_ENVIRONMENT` | unset | Sentry environment tag. Default: `production` under NODE_ENV=production, else `development`. |
| `SENTRY_REPLAYS_ON_ERROR_SAMPLE_RATE` | `0` | Share (0–1) of browser errors that send a Sentry session replay of the moments before the error. Replays mask all text and inputs and block all media; nothing is recorded for sessions without an error. 0 (default) loads no replay code. |
| `SENTRY_PROFILE_SESSION_SAMPLE_RATE` | `0` | Share (0–1) of server processes that send continuous CPU profiles to Sentry (Profiles, "Find Slow Code"), drawn once per process at boot. A sampled process profiles for its whole life: function names, files and timings, never arguments or data. Frames name the source functions (the server bundle in the image keeps its identifiers); files and lines resolve to source in the Sentry project the release workflow uploads source maps to, and read as bundle chunks in any other. Only used with SENTRY_DSN. 0 (default) loads no profiler. The profiler is a native module with builds for Linux (glibc and musl, x64 and arm64), macOS and Windows; where it cannot load, boot logs a warning and goes on without it. |
| `POSTHOG_KEY` | unset | PostHog project key (public). Set, the server sends sign-ups, approvals, project created/done/failed/cancelled, clip done/failed, requested jobs, quota refusals and the warnings that head them off, downloads and exports, MCP tool calls, billing and abuse-flag events (with the surface: web, api, mcp, cli), and the web app sends page views and a few product events; properties are ids, counts and names, and people are identified by user id, role and plan only (no email or name). Unset, nothing is sent. |
| `POSTHOG_HOST` | `https://us.i.posthog.com` | PostHog ingestion host (`https://eu.i.posthog.com` for the EU cloud, or a self-hosted instance). |
| `POSTHOG_PROXY` | `false` | `true` has the web app send PostHog events to the app's own origin at `/api/relay`, which the server forwards to `POSTHOG_HOST` (and `/static/*` to PostHog's assets host), so ad blockers that block posthog.com do not drop them. Cookies and authorization headers are not forwarded; the client address is, as X-Forwarded-For (resolved as for the rate limits: see `TRUST_PROXY`). Default `false`: the browser talks to `POSTHOG_HOST` directly. Only used with `POSTHOG_KEY`. |
| `LLM_TRACE` | `none` | Capture model calls: `none`, `logs` (one structured line per call: prompt, response, tokens, latency) or `langfuse` (a trace per job, a generation per call tagged with its step's prompt version, and, for accounts with learning on, a score per decision about the output on the project's session: `clip.kept`, `clip.found`, `clip.untouched`, `clip.bounds_kept`, `clip.copy_kept`, `fix.accepted`, `fix.found`); comma-separate for several. A failed call's log line carries `errName`, `statusCode` and the provider's `errCode` beside the error. |
| `LLM_TRACE_MAX_CHARS` | `4000` | Truncate captured prompts and responses to this many characters. |
| `LANGFUSE_PUBLIC_KEY` | unset | Langfuse public key (checked at boot when LLM_TRACE includes langfuse). |
| `LANGFUSE_SECRET_KEY` | unset | Langfuse secret key. |
| `LANGFUSE_BASE_URL` | `https://cloud.langfuse.com` | Langfuse host: Langfuse Cloud, or a self-hosted Langfuse 4.59.0 or later (traces are sent over OpenTelemetry). |
| `LOG_FILE` | unset | Also write JSON lines here (daily files, 7 kept). Each process writes its own `<name>.<worker id>.<date>.log` next to this path, so scaled workers never prune each other. Survives container re-creation; `reelsaw logs` and issue reports read every such file. |

### Media tools and downloads

| Variable | Default | Description |
| --- | --- | --- |
| `FFMPEG_PATH` | `ffmpeg` | ffmpeg binary. |
| `FFMPEG_ENCODER` | `auto` | H.264 encoder for clips, intros/outros and previews. `auto` probes `h264_nvenc` (NVIDIA, container started with docker-compose.gpu.yml) then `h264_videotoolbox` (macOS, outside Docker) at boot and keeps `libx264` otherwise; naming one makes boot fail if it cannot encode. A hardware encoder that fails mid-render is retried on libx264. Settings → System and `reelsaw machine` show the one in use and why. Values: `auto \| libx264 \| h264_nvenc \| h264_videotoolbox`. Values: `auto | libx264 | h264_nvenc | h264_videotoolbox`. |
| `FFPROBE_PATH` | `ffprobe` | ffprobe binary. |
| `YTDLP_PATH` | `yt-dlp` | yt-dlp binary. |
| `YTDLP_PROXY` | unset | yt-dlp egress: one URL (`http`, `https`, `socks5`, `socks5h`), or a comma-separated pool `[id=]<url-or-direct>[;priority=N][;concurrency=N]`. `priority` is the operator ranking (higher is tried first) and never changes at runtime; a circuit breaker skips a candidate after consecutive faults, then the ranking applies again. `direct` uses this server's IP. `{session}` in a URL is replaced with a fresh id on every download so a residential gateway can pin that process to one IP and give the next download a different one (DataImpulse: `sessid.{session}` in the username, plan-wide sticky off; Evomi: `_session-{session}_lifetime-60` in the password). YouTube blocks many datacentre IPs. On a hosted or shared instance this is also where to enforce that downloads cannot reach private networks (SECURITY.md, "URL sources and your network"). `reelsaw ytdlp-proxies` shows the pool (never URLs). Example: `pi=socks5h://100.64.1.10:1080;priority=20;concurrency=1,paid=http://user:pass@gate.example:7000;priority=1`. The ranges of a project and the full-quality clip windows of a preview-sized source (a plan with a `sourceHeight`, hosted Free) are fetched by ffmpeg, which honours only `http://` proxies: an `https://` candidate goes through a localhost bridge, and `socks` candidates are skipped for those downloads, so give a home exit an HTTP(S) proxy too (TROUBLESHOOTING.md). |
| `YTDLP_COOKIES_FILE` | unset | Cookies file in Netscape format for yt-dlp, the path inside the container. Age-restricted videos need the cookies of a signed-in, age-verified account: export them from a private window and close it (an open window rotates them), and use an account you can lose, since every download on the instance goes through it (TROUBLESHOOTING.md, "Age-restricted videos"). |
| `CAPTION_FONT` | `DejaVu Sans` | Default font for captions and hooks, and always the watermark's. A project or clip may pick another (`style.font`). One of the fonts in the image (DejaVu Sans, Liberation Sans, Roboto, Open Sans, Lato, Inter, Bebas Neue, Liberation Serif, DejaVu Sans Mono) one an admin uploaded under Settings → System → Captions (`reelsaw fonts add`, `add_font`), or any other family installed in a custom image. A fontconfig list (`Inter, DejaVu Sans`) uses its first family; one that is not available falls back to DejaVu Sans. Runtime setting: admins can change it under Settings → System without a restart. |

### Docker Compose and OpenTelemetry (read outside config.ts)

| Variable | Default | Description |
| --- | --- | --- |
| `POSTGRES_PASSWORD` | `reelsaw` | Database password used by both the db and app containers (compose only). |
| `POSTGRES_PORT` | `127.0.0.1:5432` | Where the db container is published on the host (compose only), e.g. `127.0.0.1:5434` when another Postgres already holds 5432. Not the same as `DATABASE_URL`: the app and worker containers always reach the database inside the compose network at `db:5432` (compose sets their `DATABASE_URL`), so this only matters to clients on the host, such as the server run from source, whose `DATABASE_URL` then names the same port. |
| `STOP_GRACE_PERIOD` | `330s` | How long compose waits for the app and worker containers to exit on stop before killing them (compose only). Keep it at least `SHUTDOWN_GRACE_SECONDS` + 30s. |
| `REELSAW_IMAGE` | `ghcr.io/osbytes/reelsaw:latest` | Image the compose file runs (compose only). |
| `WHISPER_MODEL` | `Systran/faster-whisper-small` | Speech model the Speaches container downloads. `Systran/faster-whisper-small` runs about real-time on a CPU; with a GPU use `Systran/faster-whisper-medium` (under 16 GB VRAM) or `Systran/faster-whisper-large-v3` (the installer picks). Compose only. |
| `SPEACHES_IMAGE` | `ghcr.io/speaches-ai/speaches:latest-cpu` | Speaches image: `ghcr.io/speaches-ai/speaches:latest-cuda` with an NVIDIA GPU handed to the container by docker-compose.gpu.yml (`COMPOSE_FILE=docker-compose.yml:docker-compose.gpu.yml` on Linux/macOS, `;` instead of `:` on Windows; the installer picks it). Compose only. |
| `RUN_WORKERS_IN_APP` | `true` | Compose maps this to RUN_WORKERS of the app container. false when only dedicated `worker` containers should process jobs. |
| `OTEL_SERVICE_NAME` | `reelsaw` | OpenTelemetry service name (read by otel.ts). |
| `OTEL_EXPORTER_OTLP_ENDPOINT` | `http://localhost:4318` | OTLP/HTTP collector base URL (the SDK appends `/v1/traces`). For Sentry, paste the OTLP base from Project Settings → Client Keys → OpenTelemetry (`…/integration/otlp`), not `…/v1/traces`. |
| `OTEL_EXPORTER_OTLP_HEADERS` | unset | Extra OTLP headers as `key=url-encoded-value` pairs. For Sentry: `x-sentry-auth=sentry%20sentry_key%3D<public-key>` (the public key from the DSN). Private collector example: `authorization=Bearer%20xxx`. |
| `OTEL_METRICS_ENABLED` | `true` | Export metrics as well as traces. A collector receives OTLP `/v1/metrics`. Sentry does not: with a Sentry OTLP endpoint and `SENTRY_DSN` set, the server sends Node runtime gauges and the application metrics (docs/OBSERVABILITY.md, Metrics: pipeline stages per second of video, yt-dlp proxies, model calls) as Sentry Application Metrics instead. Set to false for traces only. |
| `OTEL_TRACES_SAMPLE_RATE` | `1` | Fraction of traces to record, from 0 to 1. Default 1 (record all). The browser uses the same rate and starts before the first API call, so a page load and the server work it starts share a trace. A trace the browser does not record is not recorded on the server either. Leave `OTEL_TRACES_SAMPLER` unset; that standard variable overrides this on the server only. |
| `OTEL_METRIC_EXPORT_INTERVAL` | `30000` | Metric export interval in milliseconds. |
| `OTEL_LOG_LEVEL` | unset | Diagnostic log level of the OpenTelemetry SDK itself. |
<!-- /generated -->
