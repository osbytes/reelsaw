# Install

Three ways in: the one-line installer (no source), Docker Compose from a clone, or [app.reelsaw.com](https://app.reelsaw.com) with nothing to install. Picking models comes next: [MODELS.md](MODELS.md).

## One-line installer (no source needed)

Needs Docker (Docker Desktop on macOS and Windows). One command: it looks at the machine (RAM, GPU,
Docker's memory, free disk, an Ollama already running and the models it has, the port), proposes a
setup, asks three questions in a terminal (local Ollama or a hosted provider, which model, go ahead)
and installs Ollama for you (Homebrew, ollama.com or winget) if you pick local and it is missing:

```bash
curl -fsSL https://raw.githubusercontent.com/osbytes/reelsaw/main/deploy/install.sh | bash
```

On Windows (Docker Desktop), in PowerShell:

```powershell
irm https://raw.githubusercontent.com/osbytes/reelsaw/main/deploy/install.ps1 | iex
```

WSL2 users can run the bash one-liner as is (with Docker Desktop's WSL integration on).

It writes `~/reelsaw` (compose file + `.env` with generated secrets), pulls the published image and
the model, starts everything and waits until http://localhost:3000 answers (or the next free port).
Fully local is the default when the machine can carry a useful model: `qwen2.5:14b` (~9 GB) with
24 GB of RAM or a 12 GB GPU, `qwen2.5:7b` from 12 GB, `gemma3:4b` below that, and a good model that
Ollama already has is reused instead of downloaded; with an NVIDIA GPU and the container toolkit,
Ollama and Speaches run on the GPU (and renders encode with NVENC; see [Using a GPU](MODELS.md#using-a-gpu)). Hosted
providers (OpenAI, Anthropic, Google, Groq, Vercel AI Gateway) are a choice in the same prompt: the
key is asked for and never echoed, and Anthropic and Google pair with local Speaches for
speech-to-text. Without a terminal, or with `REELSAW_YES=1`, the proposed answers are taken;
`REELSAW_AI`, `REELSAW_LLM`, `REELSAW_PORT` and friends answer in advance and `REELSAW_DRY_RUN=1`
prints the plan and stops (every option is listed at the top of the script). The installed app
listens on 127.0.0.1 (`REELSAW_BIND`, or `BIND_ADDRESS` in its `.env`), sign-ups after the first
account wait for the admin's approval (`SIGNUP_MODE=approval`), and model-call logging
(`LLM_TRACE`) is off.
Manual setup: [deploy/README.md](../deploy/README.md).
The scripts are [deploy/install.sh](../deploy/install.sh) and [deploy/install.ps1](../deploy/install.ps1);
they are served from `main` (see [docs/RELEASING.md](RELEASING.md)).

## From source with Docker Compose

```bash
git clone <this repo> reelsaw && cd reelsaw
cp .env.example .env
# edit .env: set BETTER_AUTH_SECRET, APP_URL, and at least one AI provider key
docker compose up -d --build
```

Open http://localhost:3000, create an account (it becomes the admin), start a project. Set `SIGNUP_MODE=closed` or `approval` afterwards if the instance is public.

Scale workers:

```bash
docker compose --profile workers up -d --scale worker=2
```

Each worker keeps its own scratch copies of the sources and renders it works on. With an S3 store
they are a cache: idle copies of finished projects are evicted after `SCRATCH_CACHE_HOURS` (24), a
job short of disk evicts the least recently used ones first, and a worker that still cannot make
room hands the job to a worker that has it and stops taking media jobs until its disk recovers
(Settings → System → Workers shows "disk full"). A job leases the scratch it is about to write
against its volume's live leases before the first byte lands, so two large ingests on one box
cannot both pass the free-space check and both run out mid-download: the second waits for the
first. Processes sharing a volume (the app and worker replicas of one host) share one ledger;
a worker on another host never contends.

Cores and memory are leased the same way, per machine: every ffmpeg pass that decodes or encodes
video takes its threads from what the machine's other jobs have left (a shot-cut scan 1 to 4, a
render encode its share of the machine's renders), and a render leases its memory and its place
among the machine's renders for as long as it runs. So parallel scans, renders and worker replicas
on one machine share its cores instead of each assuming it owns them. Settings → System → Workers
shows the leased cores, memory and disk. Design: [docs/specs/resource-leases.md](specs/resource-leases.md).

Use MinIO for local S3 testing:

```bash
docker compose --profile minio up -d
# then in .env: STORAGE_DRIVER=s3 S3_ENDPOINT=http://minio:9000 S3_FORCE_PATH_STYLE=true S3_BUCKET=reelsaw S3_ACCESS_KEY_ID=reelsaw S3_SECRET_ACCESS_KEY=reelsaw123
```

(Create the bucket once via the MinIO console at http://localhost:9001.)

## Verify the image

Every image is built by the release workflow with an SBOM and SLSA provenance attached, and a
GitHub artifact attestation for its digest. Verify what you are about to run:

```bash
gh attestation verify oci://ghcr.io/osbytes/reelsaw:latest --owner osbytes
docker buildx imagetools inspect ghcr.io/osbytes/reelsaw:latest --format '{{ json .SBOM }}' | head -c 400
```

The runtime image contains only the minified server bundle (`apps/server/scripts/bundle.mjs`; identifiers kept),
the web build and production dependencies, which `scripts/check-image.sh <image>` verifies. Each `vX.Y.Z` tag is
published for amd64 and arm64 to GHCR (and Docker Hub when configured), with `reelsaw-X.Y.Z.zip` (the
[`deploy/`](../deploy/) folder, image pinned) attached to the release. How releases are cut, versioned and
hotfixed: [RELEASING.md](RELEASING.md).
