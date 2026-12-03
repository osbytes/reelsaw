# Reelsaw desktop (spike)

Reelsaw as a desktop app, with no Docker. Electron runs three things on the person's machine:

- **A private Postgres 17** in the profile folder. The binaries come from the `@embedded-postgres/<platform>` packages,
  and `pg_ctl` starts and stops the cluster with a fast, clean shutdown on every platform. A cluster left running by a
  crash is found and restarted on the next launch.
- **The Reelsaw server**: the same `dist-bundle` the Docker image runs. It runs as a child process on Electron's own
  Node (`ELECTRON_RUN_AS_NODE`), so no Node install is needed. It binds `127.0.0.1` only (`HOST`) and stops over IPC
  (`reelsaw:shutdown`), so running renders finish before the app closes.
- **A window on it.** Links to other sites open in the person's browser.
- **Speaches, only when asked for** (`src/speaches.ts`): local speech-to-text, faster-whisper behind the OpenAI audio
  API. Nothing is downloaded until an admin picks "Transcription on this computer" in Settings → System → Models.
  The app then downloads a pinned `uv` and the Speaches source (both checked against a sha256). `uv` installs Python
  3.12 and Speaches' locked packages into the profile, about 1 GB once, and never touches a system Python. The app
  starts Speaches on loopback, runs it on the CPU with int8, and starts it with the app from then on.

Models are chosen the way every install chooses them, in Settings → System → Models, and kept in Reelsaw's
database. The server starts with `MODEL_CHECK=warn`, so a fresh install opens even before any model answers. The
header and the Models page say what is missing, and new projects wait until it is fixed. When Ollama runs on the
machine, its first model is the starting language model.

The server and the app speak over the IPC channel of the forked server (`apps/server/src/ai/local-host.ts` holds the
protocol). The server asks the app to set up Speaches. The app reports progress, then the address. The server points
its OpenAI provider there, downloads faster-whisper-small and selects it for transcription and alignment. Model
checks are held meanwhile, so the models still in force are never checked against the fresh Speaches. That check
would download them (Speaches serves `whisper-1` as large-v3, about 3 GB). A setup that fails puts the provider
back. Selecting models is not on MCP yet (`list_models` and `test_model` are), so this setup is not either.

## Run it from source

```sh
pnpm install
pnpm models:download                        # once: the face, text, VAD, alignment and speaker models
pnpm --filter @reelsaw/desktop start        # builds shared, the server bundle, the web app and this, then opens it
```

`ffmpeg`, `ffprobe` and `yt-dlp` come from `PATH`, or from `apps/desktop/tools/<platform>-<arch>/` when they are there
(where an installer would put them).

| Where | What |
| --- | --- |
| profile folder (`%APPDATA%\Reelsaw`, `~/Library/Application Support/Reelsaw`, `~/.config/Reelsaw`) | `desktop.json` (generated secrets and ports), `postgres/`, `data/` (projects, logs), `speaches/` (once set up), `desktop.log` |
| `<profile>/reelsaw.env` | any server variable from [docs/CONFIG.md](../../docs/CONFIG.md); wins over what the app sets |
| `REELSAW_DESKTOP_DATA=<dir>` | a separate, throwaway profile (development, tests) |

## Tested on Windows 11

These were checked with a throwaway profile and `scripts/mock-ai.mjs` standing in for the model provider:

- `initdb` runs, then migrations, then the boot model check. The server answers on loopback only.
- Sign-up, upload and a project run end to end: ingest, transcription, picking clips, ONNX face and text models on
  Electron's Node, then 2 clips rendered with captions, hook text and watermark (libass through the winget ffmpeg).
- Closing the window drains the server, then runs `pg_ctl stop -m fast`. Postgres checkpoints, and no process is left
  running.

With Ollama on the machine and nothing else set up:

- A fresh profile boots with the models not answering. Settings → Models and the header say so, and creating a project
  is refused with the reason.
- "Set up" under Transcription on this computer installs `uv`, Python and Speaches (about 1 GB, 1–2 minutes on a fast
  line). It then downloads faster-whisper-small (about 460 MB) and selects it, and the problem clears.
- A 56-second upload is transcribed locally in 16 s on the CPU.
- A restart starts the installed Speaches with the app, and boot passes the model check in seconds with nothing
  downloaded.

## Not done yet

1. **GPU speech-to-text.** Speaches runs on the CPU. CUDA needs cuDNN and the CUDA runtime next to CTranslate2
   (NVIDIA's pip wheels on Windows and Linux), plus a working check before the setup chooses it.
2. **Packaging.** This needs electron-builder (NSIS, DMG, AppImage), shipped ffmpeg with libass and fontconfig plus
   `fc-list`, the Noto fonts, yt-dlp, and the models. It also needs signing (Authenticode, Apple notarization) and
   electron-updater on GitHub Releases. `paths.ts` is where the packaged layout goes (`process.resourcesPath`).
3. **No sign-in on one's own machine.** The first account is created and signed in automatically.
4. **Ollama from Settings → Models**, like Speaches: install it on request and pull a language model sized by the
   installers' RAM and VRAM picks.
5. **Tray mode**, so renders keep going with the window closed.
6. **Postgres major upgrades** between app versions (`pg_upgrade`, or dump and restore).
