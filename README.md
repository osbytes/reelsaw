<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/assets/logo-dark.png">
    <img src="docs/assets/logo-light.png" alt="Reelsaw" width="300">
  </picture>
</p>

<p align="center">
  <a href="https://www.osbytes.io" target="_blank" rel="noopener noreferrer" title="osbytes — open source bytes"><img src="https://www.osbytes.io/badge.svg" alt="osbytes — open source bytes" width="24" height="24"></a>
  <a href="https://github.com/osbytes/reelsaw/releases"><img src="https://img.shields.io/github/v/release/osbytes/reelsaw?label=release" alt="Latest release"></a>
  <a href="https://github.com/osbytes/reelsaw/actions/workflows/ci.yml"><img src="https://github.com/osbytes/reelsaw/actions/workflows/ci.yml/badge.svg" alt="CI"></a>
  <a href="https://scorecard.dev/viewer/?uri=github.com/osbytes/reelsaw"><img src="https://api.scorecard.dev/projects/github.com/osbytes/reelsaw/badge" alt="OpenSSF Scorecard"></a>
  <a href="https://github.com/osbytes/reelsaw/pkgs/container/reelsaw"><img src="https://img.shields.io/badge/ghcr.io-osbytes%2Freelsaw-2496ED?logo=docker&logoColor=white" alt="Docker image on GHCR"></a>
  <a href="https://glama.ai/mcp/servers/osbytes/reelsaw"><img src="https://glama.ai/mcp/servers/osbytes/reelsaw/badges/score.svg" alt="Glama MCP server score"></a>
  <a href="LICENSE"><img src="https://img.shields.io/github/license/osbytes/reelsaw" alt="License: AGPL-3.0"></a>
</p>

<p align="center">
  <b>Turn long videos into short clips, on your own machine.</b><br>
  Paste a YouTube link or upload a video. Reelsaw transcribes it, picks the best moments,<br>
  reframes them to vertical and burns in captions.
</p>

<p align="center">
  <a href="#install">Install</a> ·
  <a href="https://app.reelsaw.com">Hosted version</a> ·
  <a href="docs/CAPABILITIES.md">Features</a> ·
  <a href="docs/MCP.md">Use from an agent</a> ·
  <a href="#documentation">Docs</a>
</p>

<p align="center">
  <img src="docs/assets/pipeline.gif" alt="Animated walkthrough of the pipeline: a video is ingested, transcribed in parallel chunks, refined by three jobs, its best moments are ranked pairwise, and five vertical clips are rendered; a worker restarts mid-render and resumes from its last checkpoint" width="920">
</p>
<p align="center">
  <sub>One video through the queues: ingest → transcribe → refine ×3 → pick moments → render. A worker restarts mid-render and resumes from its last save. <a href="docs/assets/pipeline.mp4">Full-quality MP4</a>.</sub>
</p>

## Why Reelsaw

- **Runs on your machine.** Docker Compose, fully local with Ollama and Whisper, or any cloud AI vendor. No API keys required.
- **Picks clips worth posting.** Every moment is scored on a rubric, then the top ones are ranked head to head. [How](docs/SELECTION.md)
- **Follows the speaker.** Face tracking, active-speaker detection, split screens, slides with a webcam tile. [Layouts](docs/LAYOUTS.md)
- **Clean captions.** Names fixed, fillers cut with seams you can't hear, word-by-word highlight in any script the transcription model writes. [Transcripts](docs/TRANSCRIPTION.md)
- **Agent-ready.** Every feature is an MCP tool, so Claude, Cursor or n8n can clip, edit and post for you. [MCP](docs/MCP.md)
- **Survives restarts.** Every stage is a checkpointed job in Postgres; a crashed worker picks up where it stopped. [Architecture](docs/ARCHITECTURE.md)

Pure TypeScript, any AI vendor via the [AI SDK](https://ai-sdk.dev), AGPL-3.0. Don't want to host it? [app.reelsaw.com](https://app.reelsaw.com) runs the same code (free tier, then $12 / $29 / $59 a month).

## See it

<p align="center">
  <img src="docs/assets/workspace.png" alt="Project workspace with source player, transcript, and rendered clips" width="920">
</p>

<table>
  <tr>
    <td width="50%"><img src="docs/assets/editor.png" alt="Clip editor with 9:16 preview, captions panel, and multi-lane timeline"></td>
    <td width="50%"><img src="docs/assets/transcript-fixes.png" alt="Transcript with an automatic fix open: what was changed and why, with accept and reject"></td>
  </tr>
  <tr>
    <td align="center"><sub>Clip editor: live 9:16 preview, captions, multi-lane timeline</sub></td>
    <td align="center"><sub>Every automatic fix explained in place, with accept / reject</sub></td>
  </tr>
</table>

<p align="center">
  <a href="docs/assets/demo-framing.mp4"><img src="docs/assets/demo-framing-poster.jpg" alt="Auto reframing in one clip: split, face, stack, fit (click to play)" width="280"></a><br>
  <sub>Auto reframing in one clip: split → face → stack → fit (click to play)</sub>
</p>

## Install

You need Docker (Docker Desktop on macOS and Windows). The installer checks your machine, suggests local or hosted models, and starts everything:

```bash
curl -fsSL https://raw.githubusercontent.com/osbytes/reelsaw/main/deploy/install.sh | bash
```

```powershell
# Windows (PowerShell)
irm https://raw.githubusercontent.com/osbytes/reelsaw/main/deploy/install.ps1 | iex
```

Then open http://localhost:3000. The first account you create is the admin.

<details>
<summary><b>From source</b></summary>

```bash
git clone https://github.com/osbytes/reelsaw && cd reelsaw
cp .env.example .env   # set BETTER_AUTH_SECRET, APP_URL and at least one AI provider key
docker compose up -d --build
```

Scaling workers, S3 storage and image verification: [docs/INSTALL.md](docs/INSTALL.md).
</details>

<details>
<summary><b>Which models?</b></summary>

The language model and the transcription model are picked separately: `AI_MODEL=openai:gpt-4o-mini`,
`anthropic:claude-sonnet-4-5`, `compat:qwen2.5:14b` (Ollama) and so on, with `TRANSCRIPTION_MODEL` any speech-to-text
that returns word timestamps. Admins can switch both later under Settings → System → Models, without a restart.

As a rule of thumb, a cloud stack finishes a video in about a fifth of its length; a local CPU stack takes about as
long as the video. Fully local setup, OpenRouter, GPUs and measured times: [docs/MODELS.md](docs/MODELS.md).
</details>

## Use it from an agent

Reelsaw is an MCP server at `/api/mcp`. Add it to Claude Code and ask for clips:

```bash
claude mcp add --transport http reelsaw https://your-host/api/mcp
```

API keys, OAuth connectors, stdio, webhooks, n8n / Make / Zapier and all the tools: [docs/MCP.md](docs/MCP.md).
Operators get the same actions from a shell with `docker compose exec app reelsaw <command>` ([docs/CLI.md](docs/CLI.md)).

## Documentation

| I want to… | Read |
| --- | --- |
| See everything it can do | [Features](docs/CAPABILITIES.md) |
| Install, scale workers, use S3 | [Install](docs/INSTALL.md) · [deploy/README.md](deploy/README.md) |
| Pick models, run locally, use a GPU | [Models](docs/MODELS.md) |
| Drive it from Claude, Cursor, n8n or a script | [MCP](docs/MCP.md) · [n8n](docs/n8n/README.md) · [Make](docs/make/README.md) |
| Post clips to YouTube, TikTok, Instagram… | [Social posting](docs/SOCIAL.md) |
| Manage accounts, sign-ups and email | [Accounts](docs/ACCOUNTS.md) |
| Host it for many people (quotas, retention, abuse, billing) | [Hosting](docs/HOSTING.md) |
| Know which setting wins | [Settings and precedence](docs/SETTINGS.md) · [every variable](docs/CONFIG.md) |
| Fix a stuck or failed project | [Troubleshooting](docs/TROUBLESHOOTING.md) · [Operator CLI](docs/CLI.md) |
| Monitor it | [Observability](docs/OBSERVABILITY.md) |
| Understand how it works | [Architecture](docs/ARCHITECTURE.md) · [Clip selection](docs/SELECTION.md) · [Layouts](docs/LAYOUTS.md) · [Transcripts](docs/TRANSCRIPTION.md) |
| Contribute | [Development](docs/DEVELOPMENT.md) · [CONTRIBUTING.md](CONTRIBUTING.md) · [Principles](docs/PRINCIPLES.md) · [Evals](docs/EVALS.md) |

All pages are listed in [docs/README.md](docs/README.md).

## Roadmap

Top items still open (the research behind them: [docs/RESEARCH.md](docs/RESEARCH.md)):

- Active speaker: more labelled two-way conversation cases (the learned model passes all seven we have, including a stand-up with the drummer behind); following more than two people in an automatic split (a forced "Follow speaker" crop already follows the talker among up to four people per shot). Faceless shots where nothing moves (a product on a table): YOLOX-nano and U2-Netp were measured and rejected (low recall or precision for the cost, see [docs/LAYOUTS.md](docs/LAYOUTS.md)); a plain-backdrop heuristic is the next thing to try.

## Contributing

Pull requests are welcome. Start with [CONTRIBUTING.md](CONTRIBUTING.md) (tests, sign-off) and
[docs/PRINCIPLES.md](docs/PRINCIPLES.md) (the rules every change follows). Questions and bugs: [SUPPORT.md](SUPPORT.md).
Also [CODE_OF_CONDUCT.md](CODE_OF_CONDUCT.md), [GOVERNANCE.md](GOVERNANCE.md), [TRADEMARKS.md](TRADEMARKS.md) and the
[threat model](docs/THREAT-MODEL.md).

## License

Reelsaw is free software under the [GNU Affero General Public License v3.0](LICENSE). You can run
it, change it and host it; if you offer a modified version as a network service you must make
your modifications available under the same licence. The hosted service's additions (billing)
live in `apps/server/src/ee` and `apps/web/src/ee` under the Reelsaw Enterprise License and load
only with `REELSAW_EE=true`; see [LICENSING.md](LICENSING.md). Contributions need a DCO sign-off
(`git commit -s`), see [CONTRIBUTING.md](CONTRIBUTING.md).

Copyright (C) 2026 osbytes
