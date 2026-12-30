# Models

Which language, transcription and alignment models Reelsaw uses, how to run them locally or in the cloud, on a GPU, and how long a video takes.

The language model and the transcription model are independent; mix vendors freely (Anthropic has no speech-to-text, so pair it with Deepgram/OpenAI/AssemblyAI/Groq). Each needs only its own key.

| Env | Example values |
|---|---|
| `AI_MODEL` | `openai:gpt-6-luna`, `anthropic:claude-sonnet-5-6`, `google:gemini-3.5-flash-lite`, `groq:openai/gpt-oss-120b`, `gateway:openai/gpt-6-luna`, `opencode:<model>`, `opencode-go:<model>`, `compat:qwen2.5:14b` |
| `TRANSCRIPTION_MODEL` | `openai:whisper-1`, `deepgram:nova-3`, `assemblyai:best`, `groq:whisper-large-v3-turbo`, `openrouter:openai/whisper-large-v3-turbo` |

The transcription model must return word timestamps (captions and cuts need them). Reelsaw does not
guess which models do from their names: the first time it meets a model it transcribes a bundled
5-second clip and checks the answer, then remembers the result for 30 days (Test under Settings →
Models checks again). A model that returns none, such as `openai:gpt-4o-transcribe`, is refused with
that reason.

Providers retire models, and a retired one fails when a project reaches Finding moments, not at boot: only
self-hosted servers are asked at boot whether the language model is there. Test under Settings → System → Models
makes a real call. Where the provider publishes the date (OpenAI, Anthropic, the AI Gateway, OpenRouter) admins see
it there. The gateway and OpenRouter leave some dates out; for OpenAI and Anthropic models used through them, Reelsaw
shows the date the vendor announced, and says so, because the gateway may go on serving the model from another host.
A gateway model with neither reads "no dates published", which means unknown, not safe. Google and Groq publish theirs
only on their deprecation pages
([Google](https://aistudio.google.com/docs/deprecations), [Groq](https://console.groq.com/docs/deprecations)).

## Fully local (no API keys)

Ollama only serves language models; it has no speech-to-text. So the local stack is Ollama for `AI_MODEL` plus [Speaches](https://github.com/speaches-ai/speaches) (faster-whisper behind an OpenAI-compatible API, word timestamps supported) for `TRANSCRIPTION_MODEL`. Both ship as a compose profile:

```bash
docker compose --profile local-ai up -d            # Speaches; use your native Ollama (macOS: Metal GPU)
docker compose --profile local-ai --profile ollama up -d   # Linux: also run Ollama in a container
ollama pull qwen2.5:14b                            # or: docker compose exec ollama ollama pull qwen2.5:14b
```

`.env`:

```
AI_MODEL=compat:qwen2.5:14b            # qwen2.5:7b or gemma3:4b on less RAM
OPENAI_COMPATIBLE_BASE_URL=http://host.docker.internal:11434/v1   # native Ollama; http://ollama:11434/v1 for the container
OPENAI_COMPATIBLE_API_KEY=ollama
TRANSCRIPTION_MODEL=openai:Systran/faster-whisper-small
OPENAI_BASE_URL=http://speaches:8000/v1
OPENAI_API_KEY=local
```

Notes: the app requests `response_format: json_schema` from the compat server (`OPENAI_COMPATIBLE_STRUCTURED_OUTPUTS=false` to disable) and falls back to lenient parsing when a model ignores it, but small models still pick weak moments and write bland hooks. gemma3 4b works; qwen2.5 14b (the installer's default on 24 GB or more), llama3.1 8b or gemma3 12b are noticeably better. On first boot the app auto-downloads the whisper model into Speaches and verifies the Ollama model is pulled (it exits with `ollama pull <model>` otherwise). Speaches CPU with `faster-whisper-small` runs roughly real-time; use the `latest-cuda` image and `faster-whisper-large-v3` on a GPU. The `OPENAI_*` variables are reused for Speaches because it speaks the OpenAI audio API, which is why the LLM goes through the `compat` provider instead.

## OpenRouter and other OpenAI-compatible cloud APIs

Routers such as [OpenRouter](https://openrouter.ai) go through the `compat` provider too, for the
language model and for transcription (its `/audio/transcriptions`). Name it so model ids read
naturally:

```
OPENAI_COMPATIBLE_NAME=openrouter
OPENAI_COMPATIBLE_BASE_URL=https://openrouter.ai/api/v1
OPENAI_COMPATIBLE_API_KEY=sk-or-v1-...
AI_MODEL=openrouter:anthropic/claude-sonnet-4.5            # any id from openrouter.ai/models after "openrouter:"
TRANSCRIPTION_MODEL=openrouter:openai/whisper-large-v3-turbo
```

Not every OpenRouter speech model returns word timestamps, and OpenRouter's model list doesn't say
which do, so boot checks the one you pick with a short test clip (see above) and names the problem if
it fails. Any other vendor works for transcription too, e.g.
`TRANSCRIPTION_MODEL=groq:whisper-large-v3-turbo` with `GROQ_API_KEY`.

Only the first `:` separates the provider, so `vendor/model` ids (and OpenRouter's `:free` suffixes)
pass through unchanged. Don't point `OPENAI_BASE_URL` at OpenRouter: that sends every `openai:` call
there and treats it as a self-hosted server. The compat server is capped at 2 model calls in flight, sized for a local machine; a
cloud router takes more, so raise it with `PROVIDER_CONCURRENCY=openrouter=8`.

## Using a GPU

Three things can use one, each in its own container, so the GPU is a Compose override rather than
a different image: `docker-compose.gpu.yml` reserves every NVIDIA device for `speaches`, `ollama`,
`app` and `worker`. Host side you need the NVIDIA driver (`nvidia-smi` works) and the
[NVIDIA Container Toolkit](https://docs.nvidia.com/datacenter/cloud-native/container-toolkit/latest/install-guide.html)
(`sudo nvidia-ctk runtime configure --runtime=docker && sudo systemctl restart docker`; on Windows,
Docker Desktop on WSL2 with the Windows driver only). Then in `.env`:

```
# Linux/macOS (colon). On Windows use a semicolon: docker-compose.yml;docker-compose.gpu.yml
COMPOSE_FILE=docker-compose.yml:docker-compose.gpu.yml
SPEACHES_IMAGE=ghcr.io/speaches-ai/speaches:latest-cuda
WHISPER_MODEL=Systran/faster-whisper-large-v3      # or deepdml/faster-whisper-large-v3-turbo-ct2
TRANSCRIPTION_MODEL=openai:Systran/faster-whisper-large-v3
```

and `docker compose --profile local-ai up -d` as before. What changes:

- **Transcription** is the big one: faster-whisper on CUDA runs `large-v3` in a fraction of real time,
  where `small` on a CPU was about real time (the transcribe factor in the table below).
- **The language model** uses the card when Ollama runs in the `ollama` container (`--profile ollama`).
  A native Ollama (macOS, or Linux on the host) already uses the GPU on its own.
- **Renders** encode with `h264_nvenc` instead of libx264: `FFMPEG_ENCODER=auto` probes it at boot and
  keeps libx264 when the card is not there. Filters (crops, blur, captions) still run on the CPU, and
  render was already the short stage, so expect seconds, not minutes. A hardware encode that fails
  mid-clip (NVENC session limit, driver reset) is redone with libx264 for that clip.
- **The on-device models** (face, text, alignment) stay on the CPU by default. `ONNX_EXECUTION_PROVIDER=cuda`
  moves them, but the published image carries no CUDA libraries for onnxruntime, and on Apple silicon
  CoreML measured slower than the CPU for all three; see `docs/CONFIG.md`.

**Settings → System → Overview** and `docker compose exec app reelsaw machine` show the GPU the app
process sees, the encoder in use and why, and where each on-device model runs. **Workers** (and
`reelsaw workers`) lists every API and worker replica with its specs and what it is processing —
needed when the HTTP process is not the one doing the work. macOS has no CUDA in
Docker: run Ollama natively for Metal, and leave Speaches on the CPU (or point `OPENAI_BASE_URL` at a
whisper.cpp or MLX server running on the host, which speaks the same API).

## What to expect: processing time

Every stage scales with the length of the video. Expected seconds for a stage ≈ *video seconds × factor*, where the factor depends on the models (local vs vendor) and your machine:

| stage | what sets the factor | local CPU (measured¹) | vendor (measured²) |
|---|---|---|---|
| download | your bandwidth and the site | 0.015 | 0.015 |
| transcribe | whisper size on CPU/GPU, or the STT vendor | 0.25 | 0.065 |
| refine (fillers, names) | LLM latency × number of candidate windows | 0.5 | 0.03 |
| find moments | LLM latency × (video minutes ÷ 5 + 1) calls | 0.2 | 0.02–0.07 |
| render | ffmpeg + face tracking per clip, ÷ render concurrency | 0.04 (3 clips) | 0.05 (3 clips) |

Rule of thumb: **a vendor stack finishes a video in about a fifth of its length; a local CPU stack takes about as long as the video.** Refine runs alongside finding moments, so the stages don't add up exactly. Finding moments saves each part it finishes, so on a long video and a slow model a retry or a timeout continues from the last finished part instead of starting over, and the project shows "N of M parts, about X left".

¹ Apple-silicon laptop, `qwen2.5:14b` on Ollama + `faster-whisper-small` on Speaches (CPU), 20-minute podcast: download 15 s, transcribe 4.9 min, refine 10 min, find moments 4 min, render 47 s; 20 min in all. On a local 14B model the disfluency verifier (one call per candidate, ~40 s each) is the bottleneck, not transcription; a smaller model or `DISFLUENCY_LLM=false` cuts refine to a fraction. ² Same video through the Vercel AI Gateway, `whisper-1` + `claude-haiku-4.5`: download 13 s, transcribe 77 s, refine 31 s, find moments 24 s, render 56 s; 3.4 min in all. Gemini 2.5 Flash took 5 min (long "thinking" outputs), Sonnet 4.5 about 4. Mixing a vendor LLM with a *local* `TRANSCRIPT_ALIGN_MODEL` makes render the slowest stage (5–9 min: every cut is re-aligned on the CPU); keep alignment on the same vendor as transcription. Full numbers in `eval/bench/results/`.

These factors are only the starting point. The app learns from its own finished projects: each stage's expected time is the median over your recent projects that ran with the same models, shown next to the elapsed time on the project page while it runs, in the activity feed when a stage finishes (`Transcribe finished in 4:50 (expected ~4:00)`), and as a per-stage expected vs actual table under Settings → System → Machine. There is no calibration step; the runs are the calibration.

## Switching models without a restart

`.env` names the default models and keys; an admin can change both at any time under **Settings →
System → Models**. Each of the three pickers (language, transcription, alignment) opens provider
first: pick a provider and, if it has no key or server URL yet, enter it right there; its models
then appear. Cloud vendors are asked live, a self-hosted Ollama or Speaches shows what is installed
and downloads anything else with a progress bar, and the search box filters every provider at once.
Saving a key tries it first (the provider's models are listed with it) and a wrong one is refused;
saving a model checks it too (key present, server reachable and model installed, and for
transcription a 5-second test clip that must come back with word timestamps; the picker notes which
models passed). Keys are stored encrypted in the database with a key derived from
`BETTER_AUTH_SECRET` and never shown again (the UI sees the last four characters); rotating that
secret makes stored keys unreadable, and the UI asks for them again. Changes survive restarts and
reach worker processes within seconds; a stage already running finishes with the model it started
with. To move a project that is working onto a new model, Stop it and Re-run it from the start. "Back to .env" / "Remove" drop an override. Over the API: `admin.models.*`, `admin.providers.*`.
