# Reelsaw documentation

Start with the [README](../README.md). Every page here goes one level deeper.

## Using Reelsaw

- [Features](CAPABILITIES.md): everything it does, with the MCP tool and CLI command for each
- [Install](INSTALL.md): the one-line installer, Docker Compose from source, workers, S3, image verification
- [Models](MODELS.md): language, transcription and alignment models; fully local, OpenRouter, GPUs, processing time
- [MCP](MCP.md): connect Claude, Cursor or a script; API keys, OAuth, webhooks, the full tool list
- [Social posting](SOCIAL.md): YouTube, TikTok, Instagram, Facebook, X, LinkedIn, Threads
- Automation recipes: [n8n](n8n/README.md), [Make](make/README.md)

## Running an instance

- [Accounts, sign-ups and email](ACCOUNTS.md)
- [Hosting for many people](HOSTING.md): quotas, watermark, retention, abuse protection, proxies, billing
- [Settings and precedence](SETTINGS.md): which value wins
- [Configuration reference](CONFIG.md): every environment variable (generated)
- [Operator CLI](CLI.md): every `reelsaw` command (generated)
- [Troubleshooting](TROUBLESHOOTING.md): first five minutes, logs, lessons learned, issue reports
- [Observability](OBSERVABILITY.md): health, Sentry, PostHog, OpenTelemetry metrics and traces
- [Threat model](THREAT-MODEL.md)

## How it works

- [Architecture](ARCHITECTURE.md): apps, queues, durability
- [Clip selection](SELECTION.md): how moments are found, bounded and ranked
- [Layouts](LAYOUTS.md): face, split, stack, fit and when each is chosen
- [Transcripts](TRANSCRIPTION.md): names, fillers, pauses and languages
- [Specs](specs/): design notes for larger features

## Working on Reelsaw

- [Development](DEVELOPMENT.md): running from source, tests, offline runs, issue reports
- [Principles](PRINCIPLES.md): the rules every change follows
- [UI](UI.md): overlays, stacking, the mobile viewport
- [Evals](EVALS.md): regression suites and how to add a case
- [Internationalization](I18N.md)
- [Releasing](RELEASING.md)
- [Research](RESEARCH.md), [Self-improvement](SELF-IMPROVEMENT.md), [Listings](LISTINGS.md)
