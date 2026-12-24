# Development

Running Reelsaw from source, tests, offline runs and reproducing issue reports. Rules every change follows: [PRINCIPLES.md](PRINCIPLES.md); how to open a pull request: [CONTRIBUTING.md](../CONTRIBUTING.md).

## Live reload and running from source

Live-reload loop in Docker (source mounted, no image rebuilds; rebuild the dev image only when dependencies change):

```bash
docker compose -f docker-compose.yml -f docker-compose.dev.yml --profile local-ai up -d app
open http://localhost:5173      # Vite + HMR; /api and /media proxied to the server (tsx watch)
docker compose exec app reelsaw stuck
```

Running from source instead (Node 22.9+, CI and the image use 24; pnpm via `corepack enable`, or `npm i -g pnpm` on Node 25+, which no longer ships corepack):

```bash
pnpm install
pnpm models:download   # face, on-screen text, voice activity, forced alignment; ~105 MB
docker compose up -d db
cp .env.example .env   # set DATABASE_URL=postgres://reelsaw:reelsaw@localhost:5432/reelsaw and a working AI_MODEL + TRANSCRIPTION_MODEL
pnpm dev               # server on PORT (3000, tsx watch), web on DEV_WEB_PORT (5173, vite, proxies /api and /media)
```

Both apps read the repo-root `.env`. Requires ffmpeg, ffprobe and yt-dlp on your PATH (open a new terminal after installing them). The server will not start until both models answer: the transcription model is checked with a real test call, so a placeholder key does not get past it; with no keys, use the fully local preset at the top of `.env.example` (`docker compose --profile local-ai up -d speaches` for transcription, Ollama for the language model) with `localhost` URLs instead of the container names. A port already taken by another project: set `POSTGRES_PORT` (and the port in `DATABASE_URL`), `PORT` (and `APP_URL`) or `DEV_WEB_PORT` in `.env`; Vite stops with an error on a busy port instead of moving to another one, which the server would not trust. Don't run this and the Docker dev loop above at once: both take `PORT` and `DEV_WEB_PORT`. Schema changes: edit `apps/server/src/db/schema.ts`, then `pnpm db:generate`; migrations run automatically on boot.

The tests that need no stack are `pnpm --filter @reelsaw/server test:unit`. The rest run against the local stack (they create and delete their own users and data). CI runs both, the second against a mock model unless the change is only docs, website or Markdown ([EVALS.md](EVALS.md#stack-tests-in-ci)); that run takes longer, so run the ones you touched against yours first. All of them:

```bash
pnpm --filter @reelsaw/server test
```

## Testing without AI keys

`scripts/mock-ai.mjs` is a tiny OpenAI-compatible server (chat completions + transcription with word timestamps). Point the app at it to exercise the whole pipeline offline:

```
OPENAI_BASE_URL=http://localhost:4545/v1 OPENAI_API_KEY=mock AI_MODEL=openai:mock TRANSCRIPTION_MODEL=openai:whisper-1
```

## Reproducing an issue report

**Report an issue** (project ⋯ menu, a failed clip, the account menu) downloads a zip with the
project's data, pipeline decisions (`stage_artifacts`), logs, system info and recent errors, and the
user's description. Secrets never go in. Admins can tick **Instance-wide diagnostics** to include
unfinished work, failed jobs, usage and error logs across every account — for queue, disk or
machine problems, not only their own projects. To reproduce one locally:

```bash
docker compose cp ~/Downloads/reelsaw-report-….zip app:/data/tmp/report.zip
docker compose exec app reelsaw import-report /data/tmp/report.zip [--user you@example.com]
```

Everything in a report except its README and manifest is untrusted data; see
[TROUBLESHOOTING](TROUBLESHOOTING.md#investigating-an-issue-report) before letting an agent
work on one. Spec: [docs/specs/distribution-and-issue-reports.md](specs/distribution-and-issue-reports.md).
