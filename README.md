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

Self-hosted, AI-powered long-form → short-form video clipper. Paste a YouTube link or upload a video; Reelsaw transcribes it, asks an LLM for the most clippable moments, then renders vertical 9:16 clips (or 4:5, 1:1 and 16:9) with word-highlight captions and a hook overlay. A hosted service at [app.reelsaw.com](https://app.reelsaw.com) runs the same code (Free, then $12 / $29 / $59 a month, metered in source minutes).

Pure TypeScript. Any AI vendor via the [AI SDK](https://ai-sdk.dev). One-step deploy with Docker Compose.

<p align="center">
  <img src="docs/assets/pipeline.gif" alt="Animated walkthrough of the pipeline: a video is ingested, transcribed in parallel chunks, refined by three jobs, its best moments are ranked pairwise, and five vertical clips are rendered; a worker restarts mid-render and resumes from its last checkpoint" width="920">
</p>
<p align="center">
  <sub>One video through the five queues: ingest → transcribe → refine ×3 → pick moments → render. A worker restarts mid-render and resumes from its last save. <a href="docs/assets/pipeline.mp4">Full-quality MP4</a>, or <a href="https://reelsaw.com/#how-it-works">play it on reelsaw.com</a>.</sub>
</p>

<p align="center">
  <img src="docs/assets/workspace.png" alt="Project workspace with source player, transcript, and rendered clips" width="920">
</p>

<p align="center">
  <video src="docs/assets/demo-framing.mp4" poster="docs/assets/demo-framing-poster.jpg" width="280" controls playsinline>
    <a href="docs/assets/demo-framing.mp4">demo-framing.mp4</a>
  </video>
</p>
<p align="center">
  <sub>Auto reframing in one clip: split → face → stack → fit</sub>
</p>

<p align="center">
  <img src="docs/assets/editor.png" alt="Clip editor with 9:16 preview, captions panel, and multi-lane timeline" width="450">
  &nbsp;
  <img src="docs/assets/transcript-fixes.png" alt="Transcript with a name fix open and the fixes list" width="450">
</p>

## Features

**Pipeline**

- **Any AI vendor** – language model, transcription model and caption-alignment model are each a `provider:model` string: OpenAI, Anthropic, Google, Groq, Deepgram, AssemblyAI, Vercel AI Gateway, OpenCode (Zen and Go on one key), or any OpenAI-compatible server (Ollama, vLLM, LM Studio, local Whisper servers). Fully local with no API keys is supported.
- **Research-backed clip selection** – map → pool → rank: the transcript is chunked at long pauses with 20% overlap (no "lost in the middle" on long videos), every standalone moment is collected per chunk in parallel, candidates are snapped/deduped, then scored on a rubric (hook / value / flow / shareability, plus relevance with a focus) as the median of k samples (every candidate of a batch scored, each sample reading the batch in another order), and the top 10 get K sliding pairwise head-to-head passes (PRP-Sliding-K; `ANALYZE_PAIRWISE_PASSES`, default 3 so the top 3 you see first are placed reliably) with positions swapped to cancel judge bias. Cost: at most Σ(n−1−p) pairs × 2 calls, i.e. 48 calls for the top 10 with 3 passes (18 with 1); pairs met twice are judged once. No target count: in auto mode weak picks are dropped by a gate relative to the run, not a fixed number, because pointwise scores do not transfer between judge models: a clip is dropped below max(`ANALYZE_MIN_SCORE_FLOOR` = 25, median − `ANALYZE_SCORE_MAD_K` = 1 × MAD) of the pooled rubric totals, and the best clip is always kept (`ANALYZE_SCORE_RULE=absolute` restores the old fixed 45). The threshold and its median/MAD are in the project's `candidates` artifact. Candidates whose scoring failed are never compared with rubric totals; they only fill in when fewer than 3 scored clips survive. Optional "at most N" cap, and "Find clips about …" keeps only on-topic moments. Click a clip's score for the breakdown. `ANALYZE_JUDGE_MODEL` lets a different model score and compare (less self-preference than judging its own hooks). `ANALYZE_CONCURRENCY`, `ANALYZE_SCORE_SAMPLES`, `ANALYZE_PAIRWISE` tune cost (auto: 1 call at a time, 1 sample, no pairwise for a self-hosted judge; 4 / 3 / on for cloud).
- **Clip only the parts that matter** – on a long video, pick ranges on New project's timeline (the video's length
  is looked up before anything downloads; click, drag or type them; each range finds clips inside it or *is* the
  clip), take YouTube's Most replayed peaks as suggestions, or send ranges from a pipeline (`create_project {
  ranges, rangesFrom: { mostReplayed } }`, `reelsaw create-project --range 25:00-26:50:clip --most-replayed 5`).
  Only the ranges are downloaded (yt-dlp sections, joined on the source clock), transcribed, picked from and counted
  against minutes; `check_source` prices them first, and a range's `ref` comes back on its clips and their webhooks.
  The project page draws them with their clips and adds more (`extend_project { ranges }`). See
  [docs/specs/range-clipping.md](docs/specs/range-clipping.md).
- **Clean transcripts** – names are fixed from vocabulary hints and a constrained LLM correction, and fillers, repetitions and false starts are cut with jump cuts. Every cut is located by forced alignment and checked by listening to the seam, so karaoke highlights land on the syllable. Each fix shows inline in the transcript with accept/reject, and long pauses can be shortened (details below).
- **Smart reframing** – YuNet (230 KB ONNX with five face landmarks, CPU via `onnxruntime-node`, at 640x360 about the per-frame cost of the 320x240 UltraFace it replaced) samples each clip at 4 fps (a tracker keeps one id per face across frames) and picks a layout per segment (clips are split at scene cuts and face-presence changes, so a picture-in-picture intro can be "fit" and the talking head after it "face"; shot cuts are detected on every clip, and a multi-camera edit that alternates a close-up with a wide shot every second or two changes layout at each cut): **face** (crop follows the speaker with "heavy tripod" smoothing: dead zone, capped pan speed, instant snap at scene cuts), **split** (two speakers stacked), **stack** (slides/screen on top, the webcam tile below — the picture-in-picture box of a Zoom, Teams, Meet or OBS recording, not a face-sized crop that reaches into the slides), or **fit** (whole frame over a blurred background when there is no face, e.g. graphics and b-roll, or when three or more people share the frame). A shot without a face where one thing clearly moves (b-roll of a ship or a car, a product turned in the hand) gets a 9:16 crop that follows it instead: motion from the frames the face detector already decodes, the camera's own pan taken out, held still or tracked per shot; anything less clear (diffuse motion, text the crop would cut, a subject wider than the crop) stays whole. A phone video edited into a 16:9 frame between blurred or black bars is cropped to the picture itself, filling the 9:16 frame instead of shrinking it to a third of the width. With two people in a wide shot the crop follows whoever is talking: LR-ASD (3.4 MB, an audio-visual model trained on AVA-ActiveSpeaker, ONNX on CPU) scores each face's mouth against the speech, so a listener who laughs or drinks is not mistaken for the talker and an off-camera interviewer is attributed when the face on screen is silent; minimum 2.5 s per shot, falling back to a split when detection isn't confident (and to the older mouth-motion synchrony heuristic when the model is off). Override per project, per clip or per section, including a hand-set crop. Reference for every layout, its triggers, caveats and fixtures: [docs/LAYOUTS.md](docs/LAYOUTS.md).
- **Output shapes** – every clip renders 9:16 by default, or 4:5, 1:1 or 16:9 per project or per clip (Captions tab → Shape; `shape` in `update_clip` / `update_project_style`; `reelsaw update-style --set shape=1:1`). The same framing decision is drawn at the frame's size: the face crop is a window of that shape, "Whole frame" fits the frame over a blur, split and stack stay two stacked panes in 4:5 and 1:1 and show the whole frame in 16:9 (so a 16:9 source comes out as itself). Text keeps its size in pixels of the short side, captions and the hook keep their positions as fractions of the frame, the platform safe-zone overlay is shown for 9:16 only, and a 16:9 clip's export text drops `#Shorts`. The editor previews the clip at its shape.
- **Captions** – AI-picked key words per clip coloured and enlarged (editable in the editor), readability limits (≈2 short lines, comma/sentence breaks, a line stays up long enough to read: at least 0.7 s, 0.3 s per word and 20 characters per second), ASS karaoke word highlight (any colour), boxed, or outlined; font (the nine in the image or any `.ttf` / `.otf` / `.woff` / `.woff2` an admin uploads under Settings → System → Captions, `add_font`, `reelsaw fonts add`), size, words on screen (1 = one word at a time), uppercase; hook overlay with its own duration. **Punch-in zooms** on the key words (off by default; Captions tab → "Zoom in on key words", 1.05-1.3x, default 1.12x): a short eased scale-up of the picture on each key word's first use, on face and centre crops and on an inset or fixed crop that fills the frame, never on split or stack panes and never across a scene cut, jump cut or framing change; the editor preview zooms the same way, and `get_clip` lists the zooms the last render burned in (`punchIn` / `punchInScale` in `update_clip` / `update_project_style`, `reelsaw update-clip --style`, `reelsaw update-style --set punchIn=true`). Caption and hook positions are free x/y set by dragging on a live preview at the clip's shape that uses the renderer's crop math and font metrics, with a platform safe-zone overlay. In split and stack sections that last 2.5 s or more, captions sit on the line between the two panes instead of on the lower speaker (a switch turns it off). Project-wide defaults, per-clip overrides. Burned in with ffmpeg + libass, in every script the transcription model takes: the image carries Noto for each one (Devanagari, Bengali, Thai, CJK, Arabic, Tamil, Georgian, …), libass falls back to it from any caption font, uploaded ones included, and CI renders every language through the shipped ffmpeg so a missing glyph fails the build.
- **Cold open** – a clip can open on 1-6 s of its own best moment, then a join (flash, dip to black or cut), then play from its start, with the hook on the cold open. The picker suggests one per clip only where it helps (a payoff, a result, a reaction or a bold claim from later in the clip) and says why it did not otherwise (the clip opens strong, the best moment is a punchline or needs its setup): the model quotes words, code finds them in the word timings, and a span is kept only when most samples agree. Project setting `coldOpen`: Suggest (default; apply it in the editor), Auto (applied) or Off. In the editor: the Details tab's Cold open row (Play / Use / Remove), **Cold open** on a transcript selection, or "Cold open from here" on the timeline; the join is under Fades. `update_clip { teaser: { startSec, endSec } | "suggested" | null }`, `get_clip` (`teaser`, `teaserSuggestion`), `reelsaw update-clip --teaser 42.1-45.3|suggested|none`. Measured by the `teaser` eval. See [docs/specs/cold-open.md](docs/specs/cold-open.md).

**Editing**

- **Workspace and clip editor** – source player and clickable transcript on the left, clips streaming in on the right as they render, with score, layout badge, post caption + hashtags copy and download. The editor has a live preview of the source with the clip's framing and captions and a multi-lane timeline (ruler, transcript words, clip range, layout track, layers) with zoom, snapping to words/scene cuts/playhead, nudge buttons, typed timestamps and I/O keys for frame-accurate trims. Split the layout track (⌘/Ctrl+B, the Split button, a double-click or the right-click menu) into sections that are Auto or forced to face/split/stack/fit/centre; drag the picture to re-centre a section; right-click for Set crop… (a box on the source, or `crop` / `crop2` / `contentCrop` on `update_clip`); "Use for all clips…" copies one clip's framing to the project (`apply_framing`). Add, drag and remove transitions; ⌘/Ctrl+Z / ⇧⌘Z undo and redo every edit.
- **Act on many projects at once** – tick projects on the Projects page (hover a card, or tap the box on a phone; while something is selected a click adds or removes a card, Esc clears) and a compact bar retries the failed ones, re-renders their clips or deletes them. Every action asks first and shows its progress until the server is done. The selection is in the link (`#sel=`). The same through MCP (`delete_projects`, `retry_projects`, `rerender_projects`) and the CLI (`reelsaw delete-projects`, `retry-projects`, `rerender-projects`).
- **Stop, change settings, start over** – a project's ⋯ menu stops it while it works: queued and running work ends, finished clips and the transcript stay, and it shows as stopped, not failed (Failed work and the retry-all commands leave it out). Change its settings or the models, then **Resume** where it stopped or **Re-run from the start**: the video is transcribed again with the current models, then refined and picked again, without uploading or counting its minutes again. Re-run keeps every clip you made or edited and replaces untouched AI picks, which can be restored. The same through MCP (`retry_project` with `action: "stop"`, `reanalyze_project` with `from: "source"`) and the CLI (`reelsaw stop`, `rerun`).
- **Deletes can be undone** – deleting a project or a clip (card ⋯, the selection bars, the editor, ⌘K) stops its work and hides it. The toast always offers **Undo**, **Delete forever**, and **See deletions**. Everything restorable lives on **Deleted** (account menu) as one selectable list: each row says when it was deleted and when it is deleted forever, and a compact bar restores the selection or deletes it forever. Storage still counts until you delete it forever (MCP `list_deleted` plus `purge_project` / `purge_clip` / `purge_asset` / `purge_layer_template`; `reelsaw purge-project`, `purge-clip`, `library purge`, `templates purge`). Minutes, hourly creates and first-video-free are never refunded. Re-picking moments keeps every clip you made or edited (text, bounds, framing, style, intro/outro) and only replaces untouched AI picks, which can be restored too. The same through MCP (`delete_clip`, `delete_clips`, `delete_projects`, `restore_project`, `restore_clip`, `list_deleted`) and the CLI (`reelsaw deleted`, `restore`, `delete-clip`, `delete-clips`, `restore-clip`, `purge`, `purge-project`, `purge-clip`).
- **Learns from your decisions** – what you accept, reject, cut, correct and edit is kept in a decision log (with the words or clip text it was about, the models that proposed it and a fingerprint of the source video) that outlives deleted projects: cuts you rejected are shown to the filler detector as examples to keep, and an export turns your decisions into eval cases (`reelsaw decisions export`, `export_decisions`, the `decisions` suite). Settings → Learning turns it off or forgets everything; deleting a project (or "Delete forever") can forget what it learned from that project, applied when it is purged, even automatically. It never leaves your instance. See [docs/specs/decision-log.md](docs/specs/decision-log.md).
- **Command palette and bulk export** – ⌘K searches projects and clips with status, length and age, opens a row's actions (open, export, resume, retry failed clips, re-run refine, re-render, download, delete project or clip), takes pasted links (one project each, or opens the existing one) and offers retry-all shortcuts. "Export all" zips every rendered clip with platform-ready metadata: a paste-ready `.txt` (title, description, tags, caption), a `.youtube.json` (YouTube Data API v3 `videos.insert` body, private by default) and a `.tiktok.json` (Content Posting API `post_info`, `SELF_ONLY`) per clip, plus `manifest.json`, `clips.csv` (with rendered duration) and a README. Descriptions carry a timestamped link to the exact moment in the parent video.
- **Share links** – a clip's ⋯ menu copies a link anyone can download it from without signing in (the project and selection menus do the same for the zip), for schedulers (Buffer, Metricool), Instagram's `video_url`, Zapier/Make file fields or a person. The link answers with the file itself (a plain 200, no redirect), serves the clip's latest render, lasts 90 days by default (`MEDIA_LINK_TTL_DAYS`; "Never" where `MEDIA_LINK_ALLOW_NEVER`), and can be revoked one at a time, per clip or project, or all at once under Settings → Share links. Deleting a project or clip stops its links (restoring it brings them back; purging it from the trash deletes them), and Clear removes revoked and expired links from the list. MCP `get_media_links`, `list_media_links`, `revoke_media_link`, `clear_media_links`; `reelsaw media-links`. See [docs/specs/media-links.md](docs/specs/media-links.md).
- **Webhooks** – Settings → Webhooks sends signed JSON ([Standard Webhooks](https://www.standardwebhooks.com): `webhook-id`, `webhook-timestamp`, `webhook-signature`) to your URLs on `project.created`, `project.done` (every clip with share links and the zip), `project.failed`, `clip.done` and `clip.failed`, so n8n, Zapier, Make or a script can act the moment clips are ready instead of polling. Deliveries commit with the event, are retried 8 times over about 22 hours, and an endpoint that fails for 3 days is turned off with an email; each has a delivery log with the request, the answer and Resend. A project's `metadata` (create_project) comes back in every webhook for it. MCP `create_webhook` / `delete_webhook` (how a Zapier or Make app subscribes), `list_webhooks`, `update_webhook`, `rotate_webhook_secret`, `test_webhook`, `list_webhook_deliveries`, `resend_webhook_delivery`; `reelsaw webhooks`. See [docs/specs/webhooks.md](docs/specs/webhooks.md).
- **Social posting** – connect YouTube, TikTok, Instagram (professional accounts), Facebook Pages, X, LinkedIn and Threads accounts under Settings → Social accounts, then post or schedule a rendered clip from its ⋯ menu (title, text, hashtags, privacy, a time up to a year ahead), or have a project post every new clip automatically. Each platform appears only when its developer app's credentials are set (`YOUTUBE_CLIENT_ID` / `_SECRET` and so on); self-hosters register their own apps, and some platforms review them first (TikTok audits apps before posts can be public; X charges for API access). Tokens are sealed at rest (`SOCIAL_TOKEN_SECRET`, rotatable) and refreshed before they expire; uploads are resumable, retried with backoff, kept under each platform's daily limit, and never sent twice: a post whose outcome is unknown is marked uncertain instead of being posted again. Results (status, link, error) show on the clip and in the project's activity. MCP `post_clip`; `reelsaw social`. See [docs/SOCIAL.md](docs/SOCIAL.md).
- **SRT / VTT in and out** – every rendered clip's ⋯ menu offers its captions as `.srt` or `.vtt` (the same lines and times as the video, intro included, even when the style has captions off), and "Export all" adds them next to each clip as `clips/NN-title.srt` and `.vtt`; clips rendered before this feature need a re-render first. The project's ⋯ menu ("Transcript files…") downloads the transcript the same way (VTT can carry a timestamp before every word) and imports a subtitle file you already have: right after creating a project (only the video is fetched) or on a done or failed one (it cleans the transcript up and picks clips again). Imported cues become segments and their words are spread over the cue by length; the render re-aligns words to the audio. Also `GET /api/clips/:id/captions.srt|vtt`, `GET /api/projects/:id/transcript.srt|vtt` (`?words=1` for VTT word times), the MCP tools `get_clip_captions`, `get_project_transcript_file` and `import_transcript`, and `reelsaw captions`, `transcript-file` and `import-transcript`.

**Library, layers and templates**

- **Library** – intros and outros, logos, stickers, b-roll, music and sound effects (PNG, JPG, GIF, WebP, SVG, video, audio). Drop many files at once (duplicates are detected), search your items plus a bundled catalog and, with an admin key, Pexels, Pixabay, Freesound, Iconify, Giphy and Klipy. Each clip is rendered as intro + clip + outro in a single encode, fitted to vertical over a blurred background.
- **Per project and per clip** – a project follows the default intro/outro, uses none or a specific item; each clip can follow the project, use none or pick its own. An unusable asset is skipped with a plain-language event instead of failing the clip.
- **Layers** – one timeline lane for image/video overlays, text and sound (`update_clip { layers }`, `reelsaw clip-layers`): position, size, opacity, fade in / out, any of the instance's fonts (shipped in the image or uploaded by an admin), several music tracks with fade, loop and sidechain ducking under speech. A picture or video layer can **pause the clip while it plays** ("Pause the video while it plays" in the layer inspector, `freeze` on the layer, `reelsaw clip-layers --add <id> --freeze`): the frame holds, the banner plays over it with its own sound if you turn it on (`sound`, `--sound`), and the clip carries on where it stopped, so the clip gets that much longer; the editor preview pauses the same way, and posting limits are checked against the longer file ([docs/specs/freeze.md](docs/specs/freeze.md)). Right-click a layer on the 9:16 preview to edit, centre, reorder, copy or remove; double-click text to retype it. ⌘C / ⌘V copy and paste layers.
- **Even loudness** – every clip's speech is measured on the range it comes from (EBU R128) and brought to −14 LUFS, the level TikTok, Reels and Shorts play at, with one gain so the voice keeps its shape; the finished mix (speech, music, intro and outro) goes through a peak limiter, so no clip clips. The measured level and the gain are in the clip's diagnostics (`get_clip`).
- **Fades and transitions** – fade the clip in from black and out to black (picture and sound), and join the intro and outro with a cut, a dip to black or a crossfade; previewed live in the editor's Style tab, per clip or for every clip, and in Project defaults. Over MCP and the CLI they are style fields (`fadeIn`, `fadeOut`, `bumperTransition`, `bumperTransitionSec` on `update_clip { style }`, `update_project_style`, `reelsaw update-style --set`); a picture or text layer takes `fade`. See [docs/specs/transitions.md](docs/specs/transitions.md).
- **Layer templates** – save a look once (a logo pop in the first seconds, a follow card at the end, a watermark or a music bed, plus an intro and outro) with timing from the start, the end, the whole clip or a share of its length, then apply it to selected clips or set it on a project so every new clip gets it (`list_layer_templates`, `apply_layer_template`, `reelsaw templates`).

**Agents and automation**

- **MCP server** – `/api/mcp` (Streamable HTTP) lets Claude Code, Claude Desktop, Cursor or a script create projects, wait for them, read timed transcripts, edit layers and framing, create and re-render clips, manage the library and layer templates, and export the results. On a hosted plan the same tools are available, including Free. Authenticate with an API key from Settings, or with `MCP_OAUTH=true` so claude.ai and Claude Desktop connectors sign in through the browser.
- **Operator CLI** – `docker compose exec app reelsaw …` inspects and fixes a running instance: `status`, `events`, `clip`, `rerender`, `stuck`, `recover`, `logs`, `cuts`, `align`, `hear`, `flags`, `storage`, `retention`, `deleted`, `restore`, `purge`, `users`, `users-bulk`, `approve`, `make-admin`, `set-password`, `library`, `templates`, `apply-framing`, `import-report` and more (every command is in [Operator CLI](#operator-cli)).

**Hosting and accounts**

- **Accounts, approval and quotas** – the first account is the admin; `SIGNUP_MODE=open|approval|closed` decides who gets in, sign-up rules hold, block or allow particular addresses, emails, domains and abuse flags in front of it, and admins approve, suspend, promote and remove people on the **Users** page, with usage per account (projects, source minutes, clips, model calls and tokens, stored bytes). Optional per-user quotas, retention of old files, captcha on sign-in, email (approval notices, password reset, verification, and a note when clips finish if you've stepped away) and terms/privacy links. Everyone has their own **Project defaults** (vocabulary, instructions, language, clip length, pauses, caption style, intro and outro) and API keys.
- **Models and providers at runtime** – admins switch the language, transcription and alignment models under Settings → System → Models without a restart: pick a provider, enter its key or server URL there (stored encrypted, never shown again), and choose from live model lists; local Ollama and Speaches models download with a progress bar. Keys and models are tested when saved. When a provider schedules a model in use for retirement (OpenAI, Anthropic, the Vercel AI Gateway and OpenRouter publish dates in their model lists), admins see the date under the picker, on the model's row, as a dot on Settings → System and as a chip in the top bar, red within 30 days; `reelsaw models retirements` and the `check_model_retirements` tool say the same. Providers that publish no dates (Google, Groq, self-hosted servers) show as "no dates published", not as safe.

**Operations**

- **Reliable, resumable, scalable** – every stage is a [pg-boss](https://github.com/timgit/pg-boss) job in Postgres that checkpoints its output, so a crashed or restarted worker picks up where it left off; a worker that stops heartbeating (every 15 s) has its job re-queued by pg-boss within about a minute or two, and a reconciler re-enqueues anything orphaned. A long stage saves its parts as they finish (each 3-minute window of Finding moments), so a retry or a timeout on a slow local model continues where it stopped instead of starting over, and a timeout says how far it got (`LLM_CALL_TIMEOUT_SECONDS`, `STAGE_IDLE_TIMEOUT_MINUTES`). Run extra `worker` containers to scale. Every run (first pass, retry, re-render, re-analyze) is recorded with its own timings, and the UI shows elapsed against expected time per stage, learned from your finished projects. The browser gets live updates over a tRPC SSE subscription with automatic reconnect.
- **Storage and install** – local volume or `s3` (AWS S3, MinIO, Cloudflare R2, Backblaze B2…); superseded renders, expired sources and orphaned files are swept hourly (`reelsaw storage` reports, `reelsaw storage sweep` runs it). One-line installers for macOS/Linux (bash) and Windows (PowerShell), and **Report an issue** saves a zip of a project's data, decisions and logs, with secrets left out.
- **Observable and fail-fast** – every service is built in `main` and self-checks, so the process exits with a readable reason if a model id is wrong, a key is missing, a binary is absent, the bucket is unreachable or the DB is down. `LLM_TRACE=logs` or `langfuse` captures every prompt/response (tokens, latency, project/clip/stage), and `OTEL_ENABLED=true` turns on OTLP traces and metrics for HTTP, Postgres, pg-boss jobs, AI SDK calls (model, tokens and prompt version per call; never the prompt), ffmpeg/yt-dlp and each stage, with stage, download and transcription time per second of video and per-proxy download health.

## Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md) (principles, tests, sign-off). Questions, bugs and supported versions: [SUPPORT.md](SUPPORT.md). Also [CODE_OF_CONDUCT.md](CODE_OF_CONDUCT.md), [GOVERNANCE.md](GOVERNANCE.md), [TRADEMARKS.md](TRADEMARKS.md) and the [threat model](docs/THREAT-MODEL.md). Roadmap for learning from user decisions: [docs/SELF-IMPROVEMENT.md](docs/SELF-IMPROVEMENT.md).

Read [docs/PRINCIPLES.md](docs/PRINCIPLES.md) first: the consistency, concurrency and UI rules every change follows. Overlay stacking (Select inside a Dialog, z-index, portals) and the mobile viewport (`h-dvh`, not `h-screen`) are [docs/UI.md](docs/UI.md). Agent instructions live in `AGENTS.md` (the only agent file; see the process principles).

## Install (no source needed)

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
Ollama and Speaches run on the GPU (and renders encode with NVENC; see "Using a GPU" below). Hosted
providers (OpenAI, Anthropic, Google, Groq, Vercel AI Gateway) are a choice in the same prompt: the
key is asked for and never echoed, and Anthropic and Google pair with local Speaches for
speech-to-text. Without a terminal, or with `REELSAW_YES=1`, the proposed answers are taken;
`REELSAW_AI`, `REELSAW_LLM`, `REELSAW_PORT` and friends answer in advance and `REELSAW_DRY_RUN=1`
prints the plan and stops (every option is listed at the top of the script). The installed app
listens on 127.0.0.1 (`REELSAW_BIND`, or `BIND_ADDRESS` in its `.env`), sign-ups after the first
account wait for the admin's approval (`SIGNUP_MODE=approval`), and model-call logging
(`LLM_TRACE`) is off.
Manual setup: [deploy/README.md](deploy/README.md).
The scripts are [deploy/install.sh](deploy/install.sh) and [deploy/install.ps1](deploy/install.ps1);
they are served from `main` (see [docs/RELEASING.md](docs/RELEASING.md)).

## Quick start (from source)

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
shows the leased cores, memory and disk. Design: [docs/specs/resource-leases.md](docs/specs/resource-leases.md).

Use MinIO for local S3 testing:

```bash
docker compose --profile minio up -d
# then in .env: STORAGE_DRIVER=s3 S3_ENDPOINT=http://minio:9000 S3_FORCE_PATH_STYLE=true S3_BUCKET=reelsaw S3_ACCESS_KEY_ID=reelsaw S3_SECRET_ACCESS_KEY=reelsaw123
```

(Create the bucket once via the MinIO console at http://localhost:9001.)

## Model configuration

The language model and the transcription model are independent; mix vendors freely (Anthropic has no speech-to-text, so pair it with Deepgram/OpenAI/AssemblyAI/Groq). Each needs only its own key.

| Env | Example values |
|---|---|
| `AI_MODEL` | `openai:gpt-4o-mini`, `anthropic:claude-sonnet-4-5`, `google:gemini-2.5-flash`, `groq:llama-3.3-70b-versatile`, `gateway:anthropic/claude-sonnet-4-5`, `opencode:<model>`, `opencode-go:<model>`, `compat:qwen2.5:14b` |
| `TRANSCRIPTION_MODEL` | `openai:whisper-1`, `deepgram:nova-3`, `assemblyai:best`, `groq:whisper-large-v3-turbo`, `openrouter:openai/whisper-large-v3-turbo` |

The transcription model must return word timestamps (captions and cuts need them). Reelsaw does not
guess which models do from their names: the first time it meets a model it transcribes a bundled
5-second clip and checks the answer, then remembers the result for 30 days (Test under Settings →
Models checks again). A model that returns none, such as `openai:gpt-4o-transcribe`, is refused with
that reason.

### Fully local (no API keys)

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

### OpenRouter and other OpenAI-compatible cloud APIs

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

### Using a GPU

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

### What to expect: processing time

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

### Switching models without a restart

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

## Accounts and roles

The first account created on an instance is the **admin**; everyone else is a **user**. Admins see
the system settings (models, storage, resource meters) and the **Users** page; users see their own
projects and settings only. `SIGNUP_MODE` decides who gets in:

| `SIGNUP_MODE` | Behaviour |
| --- | --- |
| `open` (default) | Anyone can sign up and use the app at once. Right for a single-user box and for a public instance that already confirms email. |
| `approval` | New accounts wait on a "Waiting for approval" page until an admin approves them (Users page, or `reelsaw approve <email>`). Admins get an email when `EMAIL_DRIVER` is set. Right for a private box, not a public product. |
| `closed` | No sign-ups. (The older `ALLOW_SIGNUP=false` is still read as `closed`; use `SIGNUP_MODE`.) |

**Sign-up rules** (Settings → System → Sign-up rules, `reelsaw signup-rules`, `list_signup_rules` /
`manage_signup_rules`) are a firewall in front of the mode: keep sign-ups `open` and send only the
ones that look wrong to approval. A rule matches an address or CIDR range (`203.0.113.0/24`), an email
pattern (`spam*@gmail.com`, also checked against the real mailbox, so dots and `+tags` do not dodge it),
an email domain and its subdomains, or an abuse flag worked out at sign-up (`shared_ip`: the third account
from one address in 7 days; `signup_burst`; `disposable_email`). Each rule **holds** a match for
approval, **blocks** it, or **allows** it at once even when the mode is `approval`. Block beats allow
beats hold; no match follows `SIGNUP_MODE`, and `closed` still refuses everyone. A held account sees
the same "Waiting for approval" page as in `approval` mode and is never told why; admins see the rule
on its row in Users, and get the usual approval email. Each rule counts what it caught; on a hold rule
that count (or the "held" badge on an account) opens Users filtered to the accounts it held
(`list_users` / `reelsaw users` with `heldBy` / `--held "ip 203.0.113.0/24"`), ready to approve together.
Rules apply to new sign-ups only; to send an account that already exists back to approval, use
**Require approval** on the Users page (or `manage_users` / `reelsaw users-bulk` with `hold`), which
works on a selection such as every flagged account. **Add sign-up rule…** in an account's ⋯ menu makes
a rule from what it signed up with (its address, that address's /24, its email or its domain) and can
send that account back to approval in the same step. An `allow` rule on an email or domain trusts an
address nobody has confirmed yet, so pair it with `REQUIRE_EMAIL_VERIFICATION`.

Every user has **Settings → Project defaults** (vocabulary, instructions, language, clip length,
pauses, caption style…) applied to each new project they or their agents start; the new-project
form starts from them and can save its current values back. Admins also see the **System** section
(models, storage, resource meters) and `/api/health` includes machine numbers only for them (or
with `HEALTH_DETAILS=true`).

The Users page lists accounts a page at a time, pending first, with whether each email address is
verified. One bar above the list searches names and emails (a whole address finds just that account), filters by
status, verification and flag (any flag, or one reason such as shared ip; a flag chip lists everyone flagged for
that reason), groups and sorts; the filters in force show as chips beside the count of every match, and all of it
runs in the database and stays in the link. Projects (search titles, filter by status, sort by date added, title,
length or last change) and Templates (search names, sort) have the same bar, as do `list_projects` and
`list_layer_templates` over MCP. "Group by flag"
splits the same list into sections, one per reason and then the unflagged (folded), each with its own count,
paging and "Select all" over just that section; an account flagged twice is in both. Inside shared ip and
signup burst the accounts are split again by sign-up address, busiest first, so you see which accounts came from
which address and can select or suspend one address's accounts at once. "Group by address" does the same for the
whole list: one section per address that more than one account signed up from, then the rest (folded); "Only this
address" narrows the page to one. Check rows (or "Select all" to take every match, not only the loaded page) to approve,
require approval again, suspend, reinstate or delete them together; each account goes through the same checks as one at a
time (never yourself, never the last admin) and anything refused is listed with the reason. The same
list and actions are `list_users` / `manage_users` over MCP and `reelsaw users` / `reelsaw users-bulk`
on the box.

Suspending an account (Users page) ends its sessions and refuses its API keys at the next request;
removing one deletes its projects, clips and files. Locked out of the password? Sign-in has Forgot
password when email is on. Without email, an operator sets a new one from the shell (`docker
compose exec app reelsaw set-password you@example.com`); `--must-change` makes them pick their own
at the next sign-in, without asking for the temporary password (the session is the proof they knew
it). To promote an account from the shell: `docker compose exec app reelsaw make-admin
you@example.com`.

Email (`EMAIL_DRIVER=smtp|resend`, `EMAIL_FROM`, `SMTP_URL` or `RESEND_API_KEY`) turns on approval
notices, password reset, the ready note and, with `REQUIRE_EMAIL_VERIFICATION=true`, verification
before the first sign-in. Confirmation and reset links work for 24 hours and only once; an expired
link lands on a page that sends a new one. Sign-in has **Forgot password?** when email is on;
choosing a new password signs out other devices. Without email everything else works; approvals
are handled on the Users page.

The ready note is one email when projects finish and you have not come back to see them. The first
project to finish schedules it (`EVENT_PROJECT_DONE_READY_EMAIL_DELAY_MINUTES`, default 20, Settings → System →
Operations); another project that finishes while it is waiting joins the same note instead of
sending its own. Opening the app, or an API or MCP call, counts as being here, so clips you stayed to
watch are left out of the note. The first project, and later the 10th, 25th, 50th and 100th,
get a line of their own. Nothing is sent when email is off. Each note has a one-click unsubscribe
(the `List-Unsubscribe` header mail apps show, and a link in the footer); people can also turn it
off under Settings → Account, with `set_email_preferences` over MCP, or an operator with
`reelsaw email-prefs <email> --ready off`. Optional mail is split into topics, each with its own switch: `ready` and `product_updates`, the occasional email about new features. Reelsaw does not send product updates itself; an operator sending one (a Resend broadcast, say) mails the verified accounts that have the topic on, with the provider's unsubscribe link, and records unsubscribes with `reelsaw email-prefs <email> --product_updates off`.

**Language and region.** Every string a person reads (the app, errors, notices, emails, MCP results, CLI lines and
reelsaw.com) comes from a message catalogue, and numbers, sizes, amounts and dates are formatted for the reader's
locale. Each account picks its language and time zone under Settings → Account → Language and region,
`set_locale_preferences` over MCP or `reelsaw locale-prefs <email>`; mail is written in the recipient's language
with dates in their time zone. English and Russian ship today; a translation is a pull request to the catalogues
([docs/I18N.md](docs/I18N.md)).

## Hosting for many people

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
`apps/server/src/ee` and `apps/web/src/ee` under its own licence ([LICENSING.md](LICENSING.md)),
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

Design and decisions: [docs/specs/ee.md](docs/specs/ee.md).

## MCP: drive Reelsaw from an agent

Reelsaw is an MCP server (Model Context Protocol, Streamable HTTP) at `/api/mcp`. It speaks the
2026-07-28 protocol and every 2025 revision (2024-10-07 through 2025-11-25), so newer and older
clients both connect; `reelsaw mcp` (stdio) does the same. With
`MCP_OAUTH=true` (on at app.reelsaw.com), a client needs only the address: you sign in and approve
it in the browser, and **Settings → API keys and MCP** shows the command and connector address.

```bash
claude mcp add --transport http reelsaw https://your-host/api/mcp   # then /mcp in Claude Code to sign in
```

In claude.ai or Claude Desktop, add a custom connector with the same address.

**Downloading clips from an agent.** A connector's sign-in stays with the client: the agent's own
shell never holds it, and the file routes (`/media/…`, `export.zip`) take API keys and the app's
session only. So an agent signed in through a connector downloads with share links:
`export_project` returns one for the zip by default (`share: false` asks for the keyed link), and
`get_media_links` gives one per clip. If the download still fails with **403**, that answer comes
from the client's sandbox, not Reelsaw (which answers 401 or 404): allow the Reelsaw host (for
example `app.reelsaw.com`) in the client's network allowlist; in Claude, that is Settings →
Capabilities → domain allowlist for code execution.

Scripts, and clients that cannot sign in, use an API key. Create one in **Settings → API keys and
MCP** (shown once) and point the client at it:

```bash
claude mcp add --transport http reelsaw https://your-host/api/mcp --header "Authorization: Bearer rs_…"
```

```json
{ "mcpServers": { "reelsaw": { "type": "http", "url": "https://your-host/api/mcp", "headers": { "Authorization": "Bearer rs_…" } } } }
```

**Key permissions.** A key acts as you, with one exception: the instance-administration tools
(every tool marked *Admins only* in the table below, such as `get_instance_settings`,
`set_instance_settings`, `list_users`, `manage_users`, `set_user_resources`, and instance-wide
`report_issue`) need a key
created with **Allow instance administration (admin tools over MCP)**, a checkbox admins see in
Settings. Keys are created without it by default, and a key that lacks it is refused with "This
key cannot change instance settings". Keys created before permissions existed were given the administration grant when the
database upgraded, so they keep working; it shows on the key in Settings, where you can revoke it
or replace the key. A key with no permission record is never an administrator.
Connectors that sign in through OAuth (`MCP_OAUTH=true`) never get the admin tools, whoever
signs in.

Clients that launch a command instead of calling a URL with a header (Claude Desktop without
`MCP_OAUTH`, Cursor's stdio entries) use `reelsaw mcp`: the same tools over stdio, forwarded to a
running instance. It needs no database or models, only `REELSAW_URL` (default: the app in the same
container) and `REELSAW_API_KEY`:

```json
{ "mcpServers": { "reelsaw": { "command": "docker", "args": ["exec", "-i", "-e", "REELSAW_API_KEY=rs_…", "reelsaw-app-1", "reelsaw", "mcp"] } } }
```

Reelsaw is listed on the [MCP registry](https://registry.modelcontextprotocol.io) as
`io.github.osbytes/reelsaw` (`server.json`, published on every release), so registry-aware clients
can install the bridge from the image without a running container to exec into:

```json
{ "mcpServers": { "reelsaw": { "command": "docker", "args": ["run", "-i", "--rm", "-e", "REELSAW_URL=https://your-host", "-e", "REELSAW_API_KEY=rs_…", "ghcr.io/osbytes/reelsaw", "reelsaw", "mcp"] } } }
```

Automation tools can call the same endpoint without an MCP client: it is stateless and answers plain
JSON, so a `tools/call` POST is one HTTP request. [docs/n8n](docs/n8n/README.md) has ready-made n8n
workflows that clip every new upload on a YouTube channel and, on the signed `project.done` webhook,
queue each clip in Buffer (or upload it to YouTube Shorts), with a polling variant for an n8n that
cannot receive webhooks, [docs/make](docs/make/README.md) builds the same pipeline from Make's own modules
(MCP Client and Custom webhook), and [integrations/zapier](integrations/zapier/README.md)
is the source of a Zapier app built on the same tools (instant triggers through `create_webhook`). To be told when clips are ready instead of
waiting, add a webhook (`create_webhook`, or Settings → Webhooks) and verify each delivery with any
Standard Webhooks library:

```js
import { Webhook } from "standardwebhooks";
const event = new Webhook(process.env.REELSAW_WEBHOOK_SECRET).verify(rawBody, request.headers); // throws if forged or stale
if (event.type === "project.done") for (const clip of event.data.clips) console.log(clip.title, clip.shareUrl);
```

The tools (generated from `apps/server/src/mcp-tools.ts`; each tool's full description and input
schema say what it returns, whether it runs in the background and which neighbour to use instead):

<!-- generated:mcp-tools -->
| Tool | What it does |
| --- | --- |
| `list_projects` | Your projects, most recently updated first (the Projects page). |
| `get_project` | One of your projects: status, settings, effective intro/outro, transcript summary, and every clip (id, title, hook, bounds, score, status, download links); replacedClips lists deleted or replaced clips for restore_clip; partial (non-null): only the video's start was processed (extend_project clips more); retention: when old files go (null = kept). |
| `check_source` | Before create_project: would this video be accepted now? |
| `create_project` | Start clipping a video from a URL (anything yt-dlp fetches) or a file you uploaded: POST /api/upload with the file as the body, header x-filename and your API key as Authorization: Bearer, then pass the uploadId it returns. |
| `update_project` | Rename a project, keep it from retention and/or change its saved settings (focus, instructions, clip length, maxClips, caption style, framing, pauses, refineEntities, refineDisfluency, disfluencyLlm, refineScenes); only the fields you pass change. |
| `wait_for_project` | Block until the project is done or failed, or timeoutSeconds pass. |
| `get_transcript` | The project's transcript as timed lines "[m:ss] text", optionally only a time range. |
| `get_clip_captions` | The captions of a clip's last render as an SRT or WebVTT file: the same lines and times as the video (intro included), even when the style has captions off. |
| `get_project_transcript_file` | The project transcript as an SRT or WebVTT subtitle file, one cue per transcript segment, in source-video seconds. |
| `import_transcript` | Use an SRT or WebVTT file as the project's transcript instead of transcribing: right after create_project (only the video is fetched) or on a done or failed project (it then re-cleans the transcript and picks clips again; accepted and rejected fixes, cuts and corrections on the old transcript are lost for good). |
| `search_clips` | Find your clips and projects by words in their title, hook or caption (every word must match; case-insensitive, typo-tolerant; best first). |
| `get_project_events` | The project's pipeline history, newest first (the same events the Activity panel shows; live progress ticks are not stored): stage starts and completions, clip renders, retries, failures with reasons. |
| `get_clip` | One clip in full: text, bounds, scores, emphasis, layers, render diagnostics, links, and what the next render will use with where each comes from: style { own, effective, from: clip\|project\|default }, framing { own, effective: { mode, adjust, sections }, from }, bumpers { own, effective } (intro/outro), punchIns { on, scale, lastRender } (key-word zooms), teaser (cold open), teaserSuggestion, posts (where post_clip posted it). |
| `update_clip` | Edit one clip (3 s-10 min): only the fields you pass change; style, layoutSections and layers replace the whole value (null = project's / none). |
| `create_clip` | Add a clip from a time range of the source (needs a transcript). |
| `delete_clip` | Delete one clip of a live project; a render in progress stops. |
| `delete_clips` | Delete several clips of one live project in one step (the selection bar's Delete); renders in progress stop. |
| `rerender_clip` | Queue one clip for rendering again (after rerender: false edits, a failure, or an intro/outro change). |
| `rerender_clips` | Queue several clips of one project for rendering again in one step (after edits or failures). |
| `get_media_links` | Links anyone can download without an Authorization header, for a scheduler (Buffer, Metricool), Instagram's video_url, Zapier/Make or a person. |
| `list_media_links` | Your share links, newest first. |
| `revoke_media_link` | Turn share links off now: one (linkId), a clip's (clipId), a project's (projectId) or all of yours (all: true). |
| `clear_media_links` | Delete your revoked and expired share links from the list (they are deleted anyway some days after they stopped). |
| `list_webhooks` | Your webhook endpoints. |
| `create_webhook` | Subscribe a URL to events: project.created, project.done (with every clip, share links and the zip), project.failed, clip.done (also re-renders), clip.failed. |
| `update_webhook` | Change a webhook's url, events or description, or turn it on or off (enabled). |
| `delete_webhook` | Remove a webhook (unsubscribe); nothing more is sent to it and its delivery log goes with it. |
| `rotate_webhook_secret` | A new signing secret for a webhook. |
| `test_webhook` | Send a webhook.test delivery now and wait for the answer. |
| `list_webhook_deliveries` | The delivery log, newest first. |
| `resend_webhook_delivery` | Send a delivery again (a new series of attempts, same webhook-id and body, signed afresh). |
| `post_clip` | Post rendered clips to the user's connected YouTube, TikTok, Instagram, Facebook, X, LinkedIn or Threads accounts, now or at a time; manage those accounts. |
| `export_project` | A download link for a zip of the project's rendered clips with YouTube/TikTok metadata; a share link that needs no sign-in by default for connectors signed in through OAuth. |
| `report_issue` | A download link for an issue-report zip (the same file Report an issue in the app saves; admins may include instance-wide diagnostics). |
| `extend_project` | Process more of a video. |
| `list_upgrade_work` | After a plan change: your other projects it could improve. |
| `start_upgrade_work` | Start the picked projects from list_upgrade_work: finish clips the rest of each video as far as the minutes go (like extend_project), rerender renders each project's watermarked clips again without the watermark. |
| `retry_project` | Resume a failed or stopped project where it stopped (finished clips, transcript and source kept). |
| `retry_projects` | Resume several failed or stopped projects, each as retry_project does. |
| `rerender_projects` | Re-render every finished or failed clip of several projects, e.g. after a change to your default intro/outro. |
| `refine_project` | Re-run refine steps on the existing transcript: entities (name spelling), disfluency (filler and repeat cuts), scenes (shot cuts); all three when steps is omitted. |
| `reanalyze_project` | Pick clips again from the transcript, optionally with new settings. |
| `search_assets` | Find assets. |
| `add_asset` | Add from exactly one source: a public url or an uploadId (video, image, GIF, SVG or sound) becomes one of your library uploads; a search_assets catalog / provider hit (provider + externalId) materializes one instance-shared copy (checksum verified, license recorded; not listed in your library). |
| `update_asset` | Rename one of your own library items, replace its tags, or change how long a still image shows (deleted items too; shared catalog and provider items cannot be changed). |
| `delete_asset` | Delete one of your uploads: it leaves the library and your defaults and goes to Deleted. |
| `restore_asset` | Bring one of your deleted library items back (the id from delete_asset or list_deleted); restoring an item that is not deleted changes nothing. |
| `asset_usage` | Where a library item is used: as intro, outro, overlay or music on projects and clips (replaced clips left out), and in layer templates. |
| `set_default_bumper` | Make a library item your default intro or outro for projects you create from now on (assetId null clears it). |
| `set_project_bumpers` | Set one project's intro and/or outro: "default" (your current default), "none", or a library asset id; a slot left out is untouched, and introSec/outroSec are saved with the project. |
| `set_clip_bumpers` | Override the intro and/or outro of up to 200 clips of one project: "inherit" (follow the project), "none", or a library asset id; a slot left out is untouched. |
| `list_layer_templates` | Your layer templates (layers that fit any clip length, plus an optional intro / outro), newest change first; q, sort, dir as on the Templates page. |
| `save_layer_template` | Create a template from exactly one of clipId (that clip's layers: spanning = fill, touching the start = head, touching the end = tail, else anchored to the nearer edge; plus the intro and outro the clip renders with) or layers (each with a timing, see list_layer_templates; [] with bumpers = an intro / outro only template). |
| `update_layer_template` | Rename a layer template, replace its layers (the whole list, each with a timing) and/or replace its intro / outro (bumpers; null = it sets neither); a field left out is untouched. |
| `delete_layer_template` | Delete a template (it goes to Deleted) and drop it from your project defaults; clips that already got its layers keep them. |
| `restore_layer_template` | Bring back a deleted layer template (the id from list_layer_templates deleted or list_deleted). |
| `apply_framing` | Make one clip's framing the whole project's, for a recording whose layout never changes (a slide deck with a webcam tile, a fixed camera): the clip's section at `at` (else its first framed section) gives the mode and its nudge / subject / crop, which become the project's reframe and reframeAdjust; every clip's own sections are cleared (unless keepOverrides) and the finished clips re-render. |
| `apply_layer_template` | Write a template onto clips of one project (up to 200 clipIds, or all): its layers fitted to each clip's length, and the intro / outro it sets as each clip's own. |
| `delete_project` | Delete one of your projects and all its clips; work in progress stops. |
| `delete_projects` | Delete several of your projects in one step (the Projects page selection bar's Delete); work in progress stops. |
| `purge_project` | Permanently remove a deleted project and its files so the storage is freed (find it with list_deleted or list_projects deleted: true). |
| `restore_project` | Bring back a deleted project with its clips and files (find it with list_deleted or list_projects deleted: true); restoring a project that is not deleted changes nothing. |
| `restore_clip` | Bring back a deleted clip or one a re-analyze replaced (list_deleted or get_project → replacedClips); it keeps its number unless a live clip took it meanwhile, else it goes to the end of the project's clips. |
| `list_deleted` | Restorable deletes (the Deleted page): one newest-first list of projects, clips of live projects, library items and templates. |
| `purge_clip` | Permanently remove a deleted clip of a live project and its rendered file so the storage is freed (find it with list_deleted). |
| `purge_asset` | Permanently remove an already-deleted library upload and its files so the storage is freed (find it with list_deleted). |
| `purge_layer_template` | Permanently remove an already-deleted layer template (find it with list_deleted). |
| `check_for_update` | Admins only: is a newer Reelsaw published? |
| `list_releases` | Published Reelsaw versions from GitHub (reelsaw.com/releases): tag, date, a short summary and the change notes. |
| `get_instance_settings` | Admins only: the instance settings in force (sign-up mode, email verification, captcha, legal links, quotas, upload limits, retention, stall watchdog, update check, health details) and where each comes from. |
| `test_model` | Admins only: check that a model id works on this instance with one real call (same as Test under Settings → Models). |
| `check_model_retirements` | Admins only: the models in use and when their providers stop serving them, from the providers' own model lists (OpenAI, Anthropic, the AI Gateway, OpenRouter). |
| `list_models` | Admins only: the models each provider offers for language or transcription (the Settings → Models picker), a page per provider, the models in use first. |
| `list_workers` | Admins only: every Reelsaw process that has checked in (API, worker, combined app): CPU, memory, disk (free/total MB, -1 = unmeasurable); *Leased* = claimed by jobs in flight on its host, GPU, render slots, queues it listens on, and its jobs. |
| `get_failure` | Admins only: one failed project or clip (title, owner email, stage, full recorded reason, when). |
| `get_queue` | Admins only: how much work is queued and how fast it is picked up. |
| `list_failures` | Admins only: failed projects and clips across the instance (owner email, stage, cause, reason, when); retryable = Retry can help (platform causes only). |
| `retry_failures` | Admins only: retry matching failed projects and clips through the same lifecycle as retry_project / rerender_clip (never a raw queue poke). |
| `dismiss_failures` | Admins only: clear failures nobody will retry (a bad link, no audio) from list_failures. |
| `list_users` | Admins only: accounts, pending first then newest, with status, role, emailVerified, abuse flags, plan, last active and all-time usage. |
| `manage_users` | Admins only: approve, hold, suspend, reinstate or delete many accounts, by ids or every match of filter (as list_users). |
| `set_user_queue_priority` | Admins only: move one account's jobs ahead of (or behind) others. |
| `set_user_resources` | Admins only, hosted plans: the most cores and memory one account's jobs hold at once across every machine, replacing the plan's (Free 2 cores / 2400 MB up to Pro 8 / 9600). |
| `list_signup_rules` | Admins only: the sign-up rules in front of SIGNUP_MODE, oldest first (at most 500). |
| `manage_signup_rules` | Admins only: add and remove sign-up rules in one call (ids from list_signup_rules). |
| `list_fonts` | The fonts captions, hooks and text layers can use: built in, or uploaded by an admin. |
| `list_languages` | The spoken languages the transcription model in force takes: a code from here is settings.language (create_project, update_project, set_project_defaults; unset = detected). |
| `add_font` | Admins only: turn an upload (POST /api/upload with the file; .ttf, .otf, .woff, .woff2, up to 30 MB) into a font every account can pick. |
| `remove_fonts` | Admins only: remove uploaded fonts for good (ids from list_fonts; built-in fonts cannot be removed). |
| `set_instance_settings` | Admins only: change instance settings without a restart; every process applies them within seconds and the change is audited. |
| `get_email_preferences` | Which optional emails you get, by topic. |
| `set_email_preferences` | Turn topics of optional email on or off; omitted topics stay as they are. |
| `get_locale_preferences` | The language your emails, notices, errors and tool results are written in, and the time zone their dates are read in. |
| `set_locale_preferences` | Choose the language (a code from the shipped locales, or null to follow the browser) and IANA time zone (e.g. Europe/Berlin, or null) for your emails, notices, errors and tool results; omitted fields stay as they are. |
| `get_billing` | Hosted instances: your plan, subscription and billing period, the limits in force and where each comes from, this period's usage, the watermark, the plans on offer, and with a cancellation scheduled what Free will be once the plan ends: its limits, where you would be over them and what that refuses. |
| `billing_checkout_url` | Hosted instances: a Stripe Checkout URL for a plan (or, when the account already pays, the Billing Portal page that confirms the plan change). |
| `list_transcript_flags` | The fixes Reelsaw made or suggests in a project's transcript: misheard names, fillers and repetitions to cut, and your own cuts and corrections. |
| `review_transcript_flags` | Accept or reject suggested transcript fixes (ids from list_transcript_flags), optionally with your own replacement text for an accepted name fix. |
| `add_transcript_correction` | Make captions show "text" instead of the words spoken between startSec and endSec (a misheard name, say); the span must cover whole words. |
| `add_transcript_cut` | Remove the words spoken between startSec and endSec from the transcript, so captions and the rendered video skip them; the span must cover whole words. |
| `get_project_defaults` | The settings every new project starts with (Settings, Project defaults): language, vocabulary, instructions, focus, clip lengths, pauses, caption look and refine steps. |
| `set_project_defaults` | Replace the settings every new project starts with; existing projects keep theirs. |
| `set_project_source_text` | Hide or keep text burned into the source video (captions, logos) for the whole project: hide covers it, keep leaves it, always shows it. |
| `update_project_style` | Change the caption/hook look and fades of a whole project (font from list_fonts, colors, size, position, words per line, fadeIn/fadeOut, bumperTransition, punchIn zooms). |
| `list_decisions` | Your decision log: what you accepted, rejected, cut, corrected, edited, deleted or restored, newest first, kept after a project is deleted so Reelsaw learns from it. |
| `export_decisions` | A page of your decision log in export form, oldest first, for evals. |
| `forget_decisions` | Delete entries from your decision log so Reelsaw stops learning from them: one project's (projectId, live or already deleted forever) or, without projectId, all of them. |
| `set_learning` | Whether Reelsaw records your decisions (accepts, rejects, cuts, clip edits) to learn from (Settings → Learning, on by default). |
| `billing_portal_url` | Hosted instances: a Stripe Billing Portal URL to see invoices, change the card or cancel at period end. |
<!-- /generated -->

`get_project` / `get_clip` show each clip's effective intro/outro and where it comes from.
They call the same tRPC procedures as the web app, so ownership checks and
validation are identical (`apps/server/src/mcp.ts`; the catalogue both transports advertise is
`apps/server/src/mcp-tools.ts`). The same key also authenticates tRPC
(`/api/trpc/*`), uploads and media downloads, so an agent can fetch the rendered clips. Keys are
hashed at rest (`@better-auth/api-key`); revoke them from Settings.

## Operator CLI

`docker compose exec app reelsaw <command>` (see [TROUBLESHOOTING](docs/TROUBLESHOOTING.md) for when to reach for which). Generated from the header of `apps/server/src/cli.ts`.

<!-- generated:cli -->
Run as `docker compose exec app reelsaw <command>` (from source: `pnpm --filter @reelsaw/server cli <command>`).

| Command | What it does |
| --- | --- |
| `reelsaw version [--json]` | running version, latest published release, how to upgrade |
| `reelsaw releases [--json] [--limit n]` | published versions from GitHub (reelsaw.com/releases / list_releases) |
| `reelsaw users [--q text] [--status s] [--verified yes\|no] [--flagged yes] [--flag shared_ip\|signup_burst\|disposable_email] [--held rule] [--ip address] [--shared-ip yes\|no] [--in shared_ip\|…\|none] [--sort name\|status\|projects\|sourceMinutes\|clipsRendered\|storedBytes\|lastActive\|created] [--dir asc\|desc] [--limit n] [--cursor c] [--json]` | list accounts a page at a time: role, status, email verified, sign-up date; --sort orders every match on the server (same as the Users page headers) |
| `reelsaw users --group flag\|ip [filter flags] [--sort key] [--dir asc\|desc] [--limit n] [--json]` | the same list in sections, each with its count (Users page "Group", list_users groupBy): flag = one per abuse flag then the unflagged, --in <key> takes one; ip = one per sign-up address shared by several accounts, busiest first, then the rest (--ip <address> or --shared-ip no takes one) |
| `reelsaw users-bulk <approve\|hold\|suspend\|reinstate\|delete> (<email…> \| --all \| filter flags) [--reason text]` | act on many accounts (same as the Users selection bar and manage_users); hold sends active ones back to approval; filter flags as for `users` (--held "ip 203.0.113.0/24": accounts that sign-up rule held); delete is forever |
| `reelsaw approve <email>` | approve a waiting account (when email is off or the admin is locked out) |
| `reelsaw make-admin <email>` | promote an account to admin (approves it first if needed) |
| `reelsaw set-password <email> [--must-change]` | set an account's password from a prompt (or two stdin lines); `--must-change` requires a new one at next sign-in. Do not put the secret on the command line |
| `reelsaw retention [--dry-run]` | run the retention sweep now (notices, sources, clips, idle projects); --dry-run lists what it would do |
| `reelsaw deleted [email]` | restorable deletes as one list with their purge date. No email: projects across the install. With email: that account (the Deleted page / list_deleted) |
| `reelsaw restore <projectId>` | undo a project delete (same as projects.restore and the restore_project tool) |
| `reelsaw restore-clip <clipId>` | bring back a deleted clip or one a re-analyze replaced |
| `reelsaw delete-clip <clipId>` | delete one clip, restorable like a project (same as clips.delete and delete_clip) |
| `reelsaw delete-clips <projectId> <clipId…>` | delete several clips of one project at once (same as the selection bar, clips.deleteMany and delete_clips) |
| `reelsaw purge-clip <clipId>` | delete one already-deleted clip forever (same as clips.purge and purge_clip) |
| `reelsaw captions <clipId> [--format srt\|vtt] [--words]` | print a clip's rendered captions as an SRT or VTT file (same as clips.captions and get_clip_captions) |
| `reelsaw transcript-file <projectId> [--format srt\|vtt] [--words]` | print a project's transcript as an SRT or VTT file (same as projects.transcriptFile and get_project_transcript_file) |
| `reelsaw import-transcript <projectId> <file.srt\|file.vtt> [--language xx]` | use a subtitle file as the transcript instead of transcribing (same as projects.importTranscript and import_transcript) |
| `reelsaw update-project <projectId> [--title t] [--set key=value]… [--clear key]… [--keep\|--no-keep]` | rename a project or change its settings without re-running anything (same as projects.update and update_project); values are JSON or text |
| `reelsaw source-text <projectId> <hide\|keep\|always>` | hide or keep text burned into the source and re-render finished clips (same as projects.setSourceText and set_project_source_text) |
| `reelsaw update-style <projectId> [--set key=value]… [--keep-overrides] [--no-rerender]` | change the caption/hook style and fades (fadeIn, fadeOut, bumperTransition, bumperTransitionSec) of the whole project, clearing per-clip overrides and re-rendering (same as projects.updateStyle and update_project_style); values are JSON or text |
| `reelsaw check-source <url> [--range start-end[:clip]]… [--user <email\|id>] \| --minutes <n> [--range …]… [--user <email\|id>]` | would a project from this link (or a file this long) be accepted for the account now: its length, the minutes left, and the refusal with its upgrade offer (same as projects.checkSource and check_source) |
| `reelsaw create-project <url> [--user <email\|id>] [--title t] [--set key=value]… [--clear key]… [--range start-end[:find\|clip]]… [--most-replayed n]` | start a project from a link for an account (the given user, else the only account); same as projects.create and create_project; takes the same settings as update-project |
| `reelsaw retry <projectId>` | resume a failed, stopped or stuck project from its furthest completed stage (same as the Retry button, projects.retry and retry_project) |
| `reelsaw stop <projectId>` | stop a working project, e.g. to change its settings or the models first; retry resumes it, rerun starts over (same as Stop processing in a project's ⋯ menu, projects.stop and retry_project action stop) |
| `reelsaw rerun <projectId> [--set key=value]…` | start over from the video with the current settings and models: a new transcript and new picks; clips made or edited by hand stay (same as Re-run, projects.rerun and reanalyze_project from source) |
| `reelsaw extend-project <projectId> [--range start-end[:find\|clip]]…` | clip more of a video: the rest of a partly processed one, or the given ranges (projects.extend and extend_project) |
| `reelsaw upgrade-work [--user <email\|id>]` | after a plan change: the account's projects with watermarked clips and its partly processed videos (same as projects.upgradeWork and list_upgrade_work) |
| `reelsaw start-upgrade-work [--rerender id,id] [--finish id,id]` | re-render those projects' watermarked clips without it and clip the rest of those videos (same as projects.startUpgradeWork and start_upgrade_work) |
| `reelsaw reanalyze <projectId> [--set key=value]…` | pick clips again from the existing transcript, optionally with new selection settings; clips made or edited by hand stay (same as projects.reanalyze and reanalyze_project) |
| `reelsaw refine <projectId> [--steps entities,disfluency,scenes] [--vocabulary text]` | re-run refine steps on the existing transcript, then re-render (same as projects.refine and refine_project) |
| `reelsaw delete-project <projectId> [--forget-decisions]` | delete a project, restorable like a clip (same as projects.delete and delete_project); --forget-decisions forgets its decisions when it is purged |
| `reelsaw delete-projects <projectId…> [--forget-decisions]` | delete several projects (same as the Projects selection bar, projects.deleteMany and delete_projects) |
| `reelsaw retry-projects <projectId…>` | resume the failed ones of several projects (projects.retryMany and retry_projects); others are skipped |
| `reelsaw rerender-projects <projectId…>` | re-render every finished or failed clip of several projects (projects.rerenderMany and rerender_projects) |
| `reelsaw export <projectId> [clipId…] --out <file.zip>` | write the zip of rendered clips with YouTube / TikTok metadata; the same conditions as the Export button and export_project (every picked clip must belong to the project, at least one rendered) |
| `reelsaw create-clip <projectId> <startSec> <endSec> [--mode exact\|ai]` | add a clip from a time range of the source: exact keeps the bounds, ai picks the best moment inside them (same as clips.create and create_clip) |
| `reelsaw update-clip <clipId> [--title t] [--hook t] [--caption t] [--start s] [--end s] [--style '<json>'\|none] [--emphasis w1,w2] [--teaser start-end\|suggested\|none] [--rerender\|--no-rerender]` | edit one clip; --style is the clip's own style (replaces it; none = the project's, e.g. '{"punchIn":true}'), --emphasis its key words; a change burned into the video re-renders it unless told not to (same as clips.update and update_clip) |
| `reelsaw purge [--dry-run]` | remove deleted projects and replaced clips past DELETED_RETENTION_DAYS now |
| `reelsaw purge-project <projectId> [--forget-decisions]` | delete one already-deleted project forever (frees storage; minutes stay counted); its decisions stay in the decision log unless --forget-decisions |
| `reelsaw decisions <email> [--kind k] [--project id]` | the account's decision log: what it accepted, rejected, cut and edited (Settings → Learning / list_decisions) |
| `reelsaw decisions export <email> [--out f.jsonl] [--since iso]` | the decision log as JSON lines, for evals (export_decisions; harvest-decisions.ts, the decisions suite) |
| `reelsaw decisions forget <email> [--project id]` | delete the account's decisions, or one project's (forget_decisions) |
| `reelsaw decisions learning <email> on\|off` | record the account's decisions or stop (Settings → Learning / set_learning) |
| `reelsaw decisions backfill [--dry-run]` | write decisions still held in transcripts from before the log existed |
| `reelsaw media-links <email> [--project id] [--json] [--active]` | the account's share links: target, state, expiry, last use (Settings → Share links / list_media_links) |
| `reelsaw media-links create <projectId> [clipId…] [--kind clip\|thumb\|srt\|vtt\|export] [--ttl days] [--label text]` | a share link per clip (or one for the zip) that needs no sign-in (get_media_links); reuses the active one unless --ttl or --label |
| `reelsaw media-links revoke <linkId> \| --project <id> \| --clip <id> \| --all <email>` | turn share links off now (revoke_media_link) |
| `reelsaw media-links clear <email>` | delete the account's revoked and expired links (clear_media_links) |
| `reelsaw webhooks <email> [--json]` | the account's webhook endpoints: masked URL, events, status, last delivery (Settings → Webhooks / list_webhooks) |
| `reelsaw webhooks deliveries <endpointId> [--status failed] [--json]` | an endpoint's delivery log (list_webhook_deliveries) |
| `reelsaw webhooks resend <deliveryId> \| test <endpointId> \| enable <endpointId> \| disable <endpointId>` | send one again, send a test now, or turn an endpoint on / off (resend_webhook_delivery, test_webhook, update_webhook) |
| `reelsaw social <email> [--json]` | platforms this server offers and the account's connected social accounts (post_clip accounts) |
| `reelsaw social connect <email> <platform>` | a sign-in URL to open in the browser where that account is signed in (post_clip connect) |
| `reelsaw social disconnect <accountId>` | remove an account's tokens and cancel its waiting posts (post_clip disconnect) |
| `reelsaw social post <clipId> <accountId…> [--at ISO] [--privacy public\|unlisted\|private] [--title t] [--description d]` | post (or schedule) a rendered clip, as its owner (post_clip post) |
| `reelsaw social posts <email> [--clip id] [--project id] [--status s] [--json]` | the account's posts, newest first (post_clip posts) |
| `reelsaw social cancel <postId> \| retry <postId>` | cancel a waiting post, or try a failed one again (post_clip cancel / retry) |
| `reelsaw social reseal` | seal every stored token with SOCIAL_TOKEN_SECRET after rotating it (docs/SOCIAL.md) |
| `reelsaw machine [--json]` | this box: cpus, memory, disk, GPU, ffmpeg encoder in use and why, where each on-device model runs (same as Settings → System → Overview) |
| `reelsaw ytdlp-proxies [--json]` | yt-dlp egress pool: operator priority vs circuit (reliability), never URLs |
| `reelsaw workers [--json]` | every process that has checked in: role, specs, last seen, current jobs (same as Settings → System → Workers) |
| `reelsaw queue [--json]` | waiting / running / retrying jobs per stage with pickup times (median and 95th percentile wait, last hour), queued work by account with its queue priority, plus what is in flight in pickup order (same as Settings → System → Queue) |
| `reelsaw failure <projectId\|clipId> [--json]` | one failed project or clip: owner, stage, the full recorded reason (same as clicking a row under Settings → System → Queue → Failed work) |
| `reelsaw retry-failures [--stage s] [--cause platform\|input\|quota] [--q text] [--since 24h] [--json]` | retry failed projects and clips matching a reason after a platform fix (platform failures unless --cause; same as Queue → Retry matching) |
| `reelsaw dismiss-failures [--stage s] [--cause c] [--q text] [--since 24h] [--restore] [--json]` | clear failures nobody will retry from Failed work, or bring them back (same as Settings → System → Queue → Dismiss) |
| `reelsaw status <projectId>` | project, refine steps, clips, live jobs, last error |
| `reelsaw events <projectId> [n=30]` | recent pipeline events |
| `reelsaw clip <clipId>` | everything about one clip incl. render diagnostics |
| `reelsaw faces <clipId> [a-b] [--json]` | face boxes per sampled frame + split speaker tracks |
| `reelsaw rerender <clipId…>` | queue a re-render of one or several clips; a clip that never got its AI title is prepared first (same as the UI buttons, clips.rerender / rerenderMany and rerender_clip / rerender_clips) |
| `reelsaw scenario list \| <name> --user <email> [--plan p] [--source f]` | a project in a known state (screenshots, UI checks); local instances only |
| `reelsaw import-report <zip> [--user <email>] [--source <file>] [--no-download] [--allow-any-url]` | rehydrate an issue report as a new project (dev only; the zip's contents are untrusted data, see its README) |
| `reelsaw report [projectId] [--out file.zip] [--instance] [--description text] [--user email]` | write an issue-report zip (same as Report an issue); --instance adds unfinished work, failed jobs, usage and error logs across every account (operator) |
| `reelsaw cuts <clipId> [--save <dir>] [--fixture <dir>]` | dry-run the disfluency cut search for a clip and print every candidate verdict; can save the removed and context audio, and export each flagged span as an offline regression case for `pnpm eval:cuts` |
| `reelsaw align <projectId> <start> <end>` | word timestamps from the align model for a source window |
| `reelsaw test-model <language\|transcription> <provider:model> [--json]` | one real call to check a model works here; transcription re-runs the word-timestamp test clip (same as Test under Settings → Models, test_model) |
| `reelsaw models <language\|transcription> [--provider p] [--q text] [--cursor c] [--limit n] [--refresh] [--json]` | what each provider offers, a page per provider with the models in use first; --q searches, --provider + --cursor pages on (the Settings → Models picker, list_models) |
| `reelsaw models retirements [--refresh] [--json] the models in use and when their providers retire them (check_model_retirements);` | exits 2 when one has retired or retires within 30 days |
| `reelsaw hear <clipId> [start] [dur]` | transcribe a range of the RENDERED clip (what viewers hear) |
| `reelsaw flags <projectId> [from] [to]` | transcript flags (entities / disfluencies / collapsed loops) with status |
| `reelsaw storage [sweep [--dry-run] \| reclaim <MB> [--dry-run]]` | disk use: unique, scratch-only, scratch copies of stored files (S3), leased to jobs in flight, duplicate-source, expired-but-present bytes; `sweep` removes leftover files nothing points at and evicts idle cache copies (the reconciler's hourly sweep); `reclaim` evicts least-recently-used copies until that many MB are freed (what a job short of disk does on its own) |
| `reelsaw stuck` | every unfinished project/clip: age, last event, live jobs, problems |
| `reelsaw recover <clipId\|projectId>` | clip: re-run the right step (prepare or render); failed project: retry it; any other project: put its lost jobs back |
| `reelsaw logs <id> [n=60] [--since 2h] [--level debug] [--module render] [--raw]` | log lines mentioning a project/clip/job/request id from LOG_FILE (survives redeploys) |
| `reelsaw log-level [<level\|module=level,...>\|reset] [--for 15m]` | show the log levels in force, or set them for a while (e.g. render=debug); all processes follow within ~5 s |
| `reelsaw scenes <projectId> [--store]` | re-detect shot cuts (adaptive); --store saves them for layout/snapping/overlays |
| `reelsaw library list\|search\|add\|update\|rename\|delete\|restore\|purge\|usage\|default\|reindex [--user <email>]` | the library: intro/outro videos and images, logos, stickers, GIFs, SVGs, music and sound effects. `list` shows your files, `search` looks in your library, the Reelsaw catalog (default) or an enabled provider (pexels, pixabay, freesound, iconify, openverse, giphy, klipy); `add` takes a file, a link or a search hit (license and credit are recorded); `update` sets tags, `rename` the name, `default` the intro or outro for new projects. Acts as the given user, else the only account on this install. `reindex` rebuilds the asset reference table ("used by", purge safety) for every project, to completion |
| `reelsaw catalog status\|refresh` | the Reelsaw catalog manifest in force (version, source, last check); refresh asks CATALOG_URL now |
| `reelsaw project-bumpers <projectId> [--intro default\|none\|<id>] [--outro …] [--intro-sec n] [--outro-sec n] [--rerender]` | a project's intro/outro: the library default, none or a specific item |
| `reelsaw clip-bumpers <projectId> <clipId…> [--intro inherit\|none\|<id>] [--outro …] [--intro-sec n] [--outro-sec n] [--rerender]` | a clip's own choice (inherit the project's, none or an item); both act as the project's owner; --rerender re-renders only the affected clips |
| `reelsaw clip-layers <projectId> <clipId> [--set '<json array>' \| --add <assetId> --from <sec> --to <sec> [--x f] [--y f] [--w f] [--opacity f] [--fade <sec>] [--loop\|--no-loop] [--freeze] [--sound] \| --add-text <text> --from <sec> --to <sec> [--x f] [--y f] [--size f] [--color #RRGGBB] [--font <family>] [--box] [--opacity f] [--fade <sec>] \| --add-sound <assetId> --from <sec> [--to <sec>] [--volume 0-1] [--offset <sec>] [--fade <sec>] [--duck\|--no-duck] [--loop\|--no-loop] \| --remove <layerId> \| --clear] [--rerender]` | everything laid over or played under a clip, one list (source seconds, x/y/w/size as fractions of the 9:16 frame); a sound of 8 s or less, is a one-shot at full level, anything else music (ducked, faded, looped); --freeze pauses the clip while the picture or video plays (the clip gets that much longer), --sound plays a video's own sound; with no change flag it lists them |
| `reelsaw apply-framing <clipId> [--at <sec>] [--keep-overrides] [--no-rerender]` | make one clip's framing (its section at --at, else its first framed one: mode plus nudge / subject / crop) the project's default for every clip, clearing the others' own sections and re-rendering the finished ones (same as the editor's "Use for all clips" and apply_framing) |
| `reelsaw templates list [--q words] [--sort updated\|created\|name] [--dir asc\|desc] \| show <id> \| save <projectId> <clipId> <name…> \| rename <id> <name…> \| set <id> [--layers '<json array>'] [--intro keep\|none\|<id>] [--outro …] [--intro-sec n] [--outro-sec n] \| delete <id> \| restore <id> \| purge <id> \| apply <templateId> <projectId> [clipId…] [--add] [--rerender]` | layer templates: layers whose timing fits any clip length (head / tail / fill / relative), plus an optional intro / outro (`keep` = clips keep their own); `save` builds one from a clip's layers, intro and outro, `apply` writes them onto the clips of a project (all of them without clip ids; --add keeps the clip's own layers, default replaces; the intro / outro it sets replaces the clip's either way); --rerender re-renders the finished ones. Same procedures as the Templates page and the MCP tools |
| `reelsaw overlays <projectId> [--store]` | scan the source for burned-in captions / watermarks; --store saves them (renders then hide them) |
| `reelsaw usage [--days 30]` | per account: projects, source minutes, clips, model calls / tokens / reported cost, minutes transcribed, stored bytes (same numbers as Users → Usage) |
| `reelsaw limits <email> [--watermark always\|never\|follow] [--priority N\|follow] [--cores N --mem-mb M \| --resources follow]` | an account's quotas: instance value, plan, override, in force, in use now; --watermark sets the per-user override (same as Users → Limits); --priority sets the account's queue priority (-20..20, follow = the plan) |
| `reelsaw email-prefs <email> [--<topic> on\|off]` | an account's optional mail by topic (ready: the note when projects finish; product_updates: broadcasts; same as their Settings → Account and the email's unsubscribe link) |
| `reelsaw locale-prefs <email> [--locale <code>\|follow] [--time-zone <IANA zone>\|utc]` | an account's language and time zone for mail, notices and messages (same as their Settings → Account → Language and region) |
| `reelsaw abuse [--run]` | accounts the hourly abuse pass flagged (shared sign-up address, bursts, temporary domains); --run recomputes the flags now |
| `reelsaw signup-rules [list \| add <ip\|email\|domain\|flag> <pattern> <hold\|block\|allow> [--note text] \| rm <id…> \| test <email> [--ip addr]]` | sign-up rules in front of SIGNUP_MODE (same as Settings → Sign-up rules and list_signup_rules / manage_signup_rules); hold = needs approval without saying why; rm takes ids or their first 8 characters |
| `reelsaw languages` | the spoken languages the transcription model in force takes, for a project's language, each with what works less well for it than for English (same as the language pickers and list_languages) |
| `reelsaw fonts [list \| add <file> \| rm <family\|id…>]` | fonts for captions, hooks and text layers (same as Settings → System → Captions and list_fonts / add_font / remove_fonts); add reads a .ttf, .otf, .woff or .woff2 inside the container (docker compose cp it in first) |
| `reelsaw billing <email> \| sync [<email>] \| set-plan <email> <plan\|none>` | hosted (REELSAW_EE): an account's plan, subscription, Stripe's view and its last webhook events; `sync` re-reads Stripe for one account or every subscription (the daily reconcile, by hand); `set-plan` grants a plan without Stripe (none removes it) |
| `reelsaw settings [KEY=value…] [--clear KEY…]` | instance settings in force (sign-up mode, quotas, retention, …): .env default, admin override, effective; KEY=value changes one without a restart, --clear KEY goes back to .env (same as Settings → System and set_instance_settings) |
| `reelsaw mcp` | the MCP server over stdio for clients that launch a command: same tools as /api/mcp, forwarded to REELSAW_URL with REELSAW_API_KEY (needs no database; see src/mcp-stdio.ts) |
<!-- /generated -->

## Settings and precedence

Where a value comes from, from the weakest source to the strongest (a later link overrides an earlier one):

| What | Chain |
| --- | --- |
| Models (language, transcription, alignment) | `.env` (`AI_MODEL`, `TRANSCRIPTION_MODEL`, `TRANSCRIPT_ALIGN_MODEL`) then the admin's runtime override (Settings → System → Models, stored in `instance_settings`). A stage already running keeps the model it started with. |
| Provider keys and URLs | `.env` then the encrypted keys admins enter in Settings. |
| Instance settings (sign-up mode, email verification, captcha, legal links, quotas, upload limits, caption font, refine-stage gates, retention, stall watchdog, ready-email delay, update check, health details) | `.env` then the admin's runtime override (Settings → System, `reelsaw settings`, `set_instance_settings`; stored in `instance_settings`, applied by every process within seconds). An override whose precondition goes away (email verification without an email driver) is ignored and shown as such. |
| Refine gates (`TRANSCRIPT_CORRECTION`, `DISFLUENCY_REMOVAL`, `DISFLUENCY_LLM`, `REFINE_SCENES` = the on-screen text scan; shot cuts are always detected) | `.env` then the instance setting (Settings → System → Pipeline). `TRANSCRIPT_CORRECTION` and `REFINE_SCENES` default **on**, the disfluency gates **off**. That value is a **ceiling**: when off, every project skips the step. When on, each project's `refineEntities` / `refineDisfluency` / `disfluencyLlm` / `refineScenes` (and the user's Project defaults) decides: name fixes and the text scan run unless turned off, filler removal only when turned on. |
| Other stage knobs (`TRANSCRIPT_BIAS`, `VAD`, `ALIGNER`, `FACE_DETECTION`, `TEXT_DETECTION`, concurrency) | `.env` only. No UI or per-project override exists. |
| A project's settings | built-in defaults, then the user's **Project defaults**, then what the create form or agent sent. The result is frozen into `projects.settings`; later changes (`updateStyle`, re-analyze with new settings) patch that row. |
| A clip's style (shape, captions, hook, punch-in zooms, fades, intro/outro join, cold open join) | the project's style, then the clip's own override (`clips.style`). `updateStyle` clears clip overrides unless told to keep them. |
| Caption font | `.env` `CAPTION_FONT`, then the instance setting (Settings → System → Captions), then the user's **Project defaults**, then the project's style `font`, then the clip's. A text layer's own font wins for that layer. A font that is not available (an uploaded one removed) falls back down this chain to DejaVu Sans at render time. The watermark always uses the instance font. |
| Layer template | the user's **Project defaults** `layerTemplateId`, then the project's setting (frozen into `projects.settings` at creation), then each clip the project creates from then on gets the template's layers and the intro / outro it sets (as the clip's own choice). Existing clips never change with the setting; `apply_layer_template` / the selection bar's Template… / `reelsaw templates apply` do those. |
| Framing | `auto` (face detection decides), then the project's `reframe` with its `reframeAdjust` (a nudge, subject or crop; `apply_framing` sets both from one clip), then the clip's `layoutOverride`, then a section of the clip (`layoutSections[i]`, mode and adjustment). |
| Quotas | `.env` `MAX_*` (0 = unlimited), then the instance setting an admin saved under Settings → System → Limits, then what the account's plan grants (hosted, `REELSAW_EE`), then a per-user limit set on the Users page. The Users page says which applies. |
| Watermark | An admin's per-user choice (Users → Limits), else the plan (a paid plan removes it), else `WATERMARK_NON_ADMINS` for everyone who is not an admin. |
| Resource ceiling (hosted) | An admin's per-user value (Users → Limits, `reelsaw limits <email> --cores N --mem-mb M`, `set_user_resources`), else the plan (Free 2 cores / 2400 MB, Starter 4 / 4800, Creator 6 / 7200, Pro 8 / 9600): the most one account's jobs hold at once. A scan past it gets fewer threads, a render past it goes back to the queue. Free accounts also leave the last `FREE_RESERVE_CORES` of each machine to paid ones. Self-hosted there is no account ceiling: the host's capacity is the only limit. |
| Queue priority | An admin's per-user value (Users → Limits, `reelsaw limits <email> --priority N`, `set_user_queue_priority`; -20 to 20, negative holds an account back), else the plan (hosted: Starter +2, Creator +3, Pro +5), else 0. Each point moves the account's jobs ahead by one job of backlog in the fair share; read when a job is queued, so jobs already waiting keep their place. |
| Share links | `.env` `MEDIA_LINK_TTL_DAYS` (default 90) and `MEDIA_LINK_ALLOW_NEVER` (default true; hosted sets false), then the instance setting (Settings → System → Limits). A link may ask for less, never more. `MEDIA_LINKS_REDIRECT` (`.env` only, S3) answers with a redirect to a presigned URL instead of the file. |
| Webhooks | `MAX_WEBHOOKS_PER_USER` follows the quota chain (default 10). `ALLOW_PRIVATE_WEBHOOK_URLS` (default false: public https only) and `WEBHOOK_DELIVERY_RETENTION_DAYS` (default 14) are instance settings; `WEBHOOK_CONCURRENCY` is `.env` only. |
| Learning (the decision log) | On for every account; the user's Settings → Learning switch (or `set_learning`) turns recording off. `DECISION_RETENTION_DAYS` (instance setting, default 0 = keep) prunes old decisions; a purge keeps a project's decisions unless the user ticked "Also forget what Reelsaw learned from it" when deleting it (honoured by every purge, the retention sweep included) or in the Delete forever dialog. |

Two things to know:

- **An env / instance refine gate wins.** `DISFLUENCY_REMOVAL=false` (or the matching Pipeline setting) skips filler removal for everyone even when a project asks for it; the new-project form disables that toggle and says so. `TRANSCRIPT_BIAS=false` still silently ignores vocabulary hints (`.env` only). If a project setting seems to do nothing, check the gate first ([TROUBLESHOOTING](docs/TROUBLESHOOTING.md), "A project or clip setting has no effect").
- **Existing projects keep their frozen settings.** Changing your Project defaults affects new projects only.

Code: `apps/server/src/pipeline/settings.ts` (project), `resolveStyle` in `packages/shared/src/index.ts` (style), `apps/server/src/pipeline/render.ts` (framing), `apps/server/src/fonts.ts` (fonts), `apps/server/src/ai/models.ts` (models), `apps/server/src/quota.ts` (quotas).

## Architecture

```
apps/web      React 19 + Vite + Tailwind + TanStack Query + tRPC client + Better Auth client
apps/server   Hono + tRPC + Better Auth + Drizzle (Postgres) + pg-boss workers + ffmpeg/yt-dlp
packages/shared  zod schemas and types shared by both
```

Server composition (`apps/server/src/services.ts`): `createServices()` builds `config → media tools → ai → storage → database (+migrations) → events → queue → auth`, checking each one. The resulting `Services` object is injected into the tRPC context, the HTTP app and every pipeline stage (`StageContext`), so nothing reaches for a global. Boot logs one `boot step ok` line per step (JSON, or pretty on a terminal) with the step name and its duration in `ms`: config, data dir, resources, media tools, LLM call capture, AI models, the on-device detectors, storage, database, model settings, event bus, job queue, email, auth. Steps whose feature is switched off say so in their name (`face detector (disabled)`). A failing step stops the process with exit code 78 and a message that names the step and the fix, for example a transcription model that returns no word timestamps or a model server that is unreachable. Some steps depend on the process's role: a process with `RUN_WORKERS=false` only warns when free disk is under `MIN_FREE_DISK_MB` (so a full disk cannot lock out the admin UI that frees it) and skips the face, text and voice detectors; a process with `RUN_HTTP=false` skips the mail server check. The AI-models step checks the environment's models; once the database is up the effective models (after an admin's runtime override) are checked too.

Pipeline (each box is a pg-boss queue; each stage emits events and enqueues the next):

```
project.ingest ─▶ project.transcribe ─┬▶ refine.entities   ─┐
 yt-dlp / upload   audio → chunks       ├▶ refine.disfluency ─┼▶ project.analyze ─▶ clip.render (×N)
 ffprobe           parallel transcribe  └▶ refine.scenes     ─┘  LLM picks moments    layout + captions
 store source      checkpoint per chunk    (fan-out, fan-in       snap to sentences    cuts + crossfades
                                            on the transcript row)                     finalize project
```

The three refine jobs are independent: each writes its result under a row lock on the transcript (entity flags win over overlapping disfluency flags), and the last one to finish enqueues analyze. A refine step that exhausts its retries is marked failed and skipped; it never blocks the project. "Re-run refine" re-queues any subset on the existing transcript, e.g. after editing the vocabulary. Chunk transcription runs `TRANSCRIBE_CONCURRENCY` calls in parallel (auto: 1 for a self-hosted whisper, 3 for cloud vendors).

Durability model:

- `pgboss.job` is the source of truth for "what should run". `projects.status` / `clips.status` is the source of truth for "what happened".
- Each stage checks for existing output first (source file in storage, transcript chunk rows, clip rows, rendered clip in storage) and skips work that is done.
- Queues use `policy: exclusive` + `singletonKey` so a stage can never run twice concurrently for the same project/clip.
- `heartbeatSeconds` (15 s) on every queue: if a worker dies, pg-boss notices the missed heartbeat on its next supervisor pass (every 60 s), fails the job and retries it elsewhere after a 15 s delay that doubles per retry. Budget a minute or two, not seconds; each interruption uses one retry.
- On boot and every 5 minutes a reconciler re-enqueues any in-progress project or clip that has no live job.
- Manual **Retry** resumes from the furthest completed stage; **Re-analyze** keeps the transcript and picks new clips.

## Development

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

Most tests run against the local stack (they create and delete their own users and data); CI runs only the ones that need no stack, so run the ones you touched against yours:

```bash
pnpm --filter @reelsaw/server test
```

## Releases and distribution

Every image is built by the release workflow with an SBOM and SLSA provenance attached, and a
GitHub artifact attestation for its digest. Verify what you are about to run:

```bash
gh attestation verify oci://ghcr.io/osbytes/reelsaw:latest --owner osbytes
docker buildx imagetools inspect ghcr.io/osbytes/reelsaw:latest --format '{{ json .SBOM }}' | head -c 400
```

Users install from a published image. The runtime image contains only
the minified server bundle (`apps/server/scripts/bundle.mjs`; identifiers kept), the web build and production
dependencies, which `scripts/check-image.sh <image>` verifies.

- Tag `vX.Y.Z` → `.github/workflows/release.yml` builds amd64 + arm64, checks the image, pushes
  to GHCR (and Docker Hub when `vars.DOCKERHUB_IMAGE` + `DOCKERHUB_USERNAME`/`DOCKERHUB_TOKEN` are
  set) and attaches `reelsaw-X.Y.Z.zip` (the [`deploy/`](deploy/) folder, image pinned) to the
  release.
- Before tagging: build locally, run `scripts/check-image.sh reelsaw:latest`, and boot `deploy/`
  in a scratch directory with only a `.env` (see the spec's verification section).
- Versions and changelogs come from [changesets](https://github.com/changesets/changesets):
  every PR adds one (`pnpm changeset`), a "Release" PR bumps the version, merging it pushes the
  tag. Full flow, versioning policy, pre-releases and hotfixes: [docs/RELEASING.md](docs/RELEASING.md).

## Issue reports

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
[TROUBLESHOOTING](docs/TROUBLESHOOTING.md#investigating-an-issue-report) before letting an agent
work on one. Spec: [docs/specs/distribution-and-issue-reports.md](docs/specs/distribution-and-issue-reports.md).

## Environment reference

Every variable, with its default and meaning, is in [docs/CONFIG.md](docs/CONFIG.md) (generated from `apps/server/src/config.ts`; `pnpm docs:gen` refreshes it). [`.env.example`](.env.example) and [`deploy/.env.example`](deploy/.env.example) are generated from the same source.

## Observability

**Health.** `GET /api/health` is a readiness check, not a ping. It answers `200 {"ok": true, "checks": {…}}` when
Postgres answers, the event listener is connected, the job queue is started and (in a process that runs workers) its
worker heartbeat is fresh; each check has a 2 s timeout. Otherwise it answers `503 {"ok": false, "checks": {…}}` with a
short reason per failing check (`db`, `events`, `queue`, `workers`), and the log has the detail. The Docker
`HEALTHCHECK` and any load balancer pointed at it restart or drain a process that is up but cannot work.

**Errors and product analytics (optional).** `SENTRY_DSN` turns on Sentry: the server reports
every `error` or `fatal` log line that carries an error, tagged with the line's ids (5xx
responses, unexpected MCP tool errors, a job's final failed attempt, a job the reconciler gave up
on, failed emails and billing syncs, process crashes; a retry still to come is a warning); the web app reports
render errors and unhandled rejections, but not the 4xx refusals it already shows the person. The
worker heartbeat (`heartbeat-<WORKER_ID or role>`), the reconciler and the daily billing reconcile
check in as Sentry cron monitors, so a stopped worker or a loop that no longer runs raises an alert.
`SENTRY_REPLAYS_ON_ERROR_SAMPLE_RATE` (default 0) keeps a fully masked replay of the moments before
a browser error. `SENTRY_PROFILE_SESSION_SAMPLE_RATE` (default 0) has that share of server
processes send continuous CPU profiles (function names and timings only), for Sentry's Profiles view. `POSTHOG_KEY` (and `POSTHOG_HOST`, EU cloud or self-hosted) turns on PostHog: the
server sends sign-ups, approvals, email verification, project created / done / failed / cancelled,
clip done / failed, jobs a person asked for, quota refusals, clip downloads and exports, MCP tool
calls (tool, outcome, client name), and billing and abuse-flag events, each with the surface it came
through (`web`, `api`, `mcp`, `cli`); the web app sends page views and a handful of product events
(`lib/telemetry.ts`). Event properties are ids, counts, durations and names, never a title, an
error message or other free text; people are identified by user id, role and plan only, with no
autocapture and no session recording. `POSTHOG_PROXY=true` has the browser send to the app's
own origin (`/api/relay`), and the server forwards to PostHog without cookies, so ad
blockers that block posthog.com do not drop the events. Both are off unless set, the browser gets the public keys
from `system.status`, and the SDK chunks are only requested when on. Prompts, transcripts and media
never go through either (`apps/server/src/telemetry.ts`). Release images upload their source maps to
Sentry when the release workflow has `SENTRY_AUTH_TOKEN` (`.github/workflows/release.yml`); no map
ships in the image. The server bundle keeps its identifiers, so CPU profiles name the functions
even in a Sentry project that has no maps (stack traces name them either way).


```
OTEL_ENABLED=true
OTEL_EXPORTER_OTLP_ENDPOINT=http://otel-collector:4318   # OTLP/HTTP; traces + metrics
OTEL_SERVICE_NAME=reelsaw
```

Sentry's OTLP endpoint takes traces and logs (`…/integration/otlp`, plus `OTEL_EXPORTER_OTLP_HEADERS`). Each pino line that passes its level is exported to `/v1/logs`, with the active trace id attached; prompt, transcript and address fields stay in the local log. Sentry does not ingest OTLP metrics. With `SENTRY_DSN` set and `OTEL_METRICS_ENABLED` left on, the server sends Node runtime gauges (memory, CPU, event loop) and the metrics below through the DSN instead. Set `OTEL_METRICS_ENABLED=false` to keep traces and logs and drop those metrics.

Metrics. Durations are seconds. Attributes are bounded sets (stage, proxy id, model, outcome), never a project, clip or user id. Work grows with the video, so the stage, download and transcription numbers each come with a *realtime factor*: wall seconds per second of media (0.25 = a 1-hour video takes 15 minutes), comparable across a 30-second clip and a 2-hour talk.

| Metric | Unit | Attributes | What it answers |
| --- | --- | --- | --- |
| `reelsaw.pipeline.stage.duration` | s | `stage`, `outcome` (ok, error, superseded, gone), `encoder` on render | How long each stage job takes and how often it fails |
| `reelsaw.pipeline.media.duration` | s | `stage`, `encoder` | Source length per finished job (clip length for prepare and render) |
| `reelsaw.pipeline.realtime_factor` | 1 | `stage`, `encoder` | Stage seconds per second of media; render excludes the wait for a slot |
| `reelsaw.ytdlp.download.duration` | s | `proxy`, `outcome`, `fallback` | One link download through the pool, fallbacks and waits included |
| `reelsaw.ytdlp.download.realtime_factor` | 1 | `proxy` | Download seconds per second of video, by the proxy that served it |
| `reelsaw.ytdlp.download.throughput` | By/s | `proxy` | Source bytes per second, by proxy |
| `reelsaw.quota.minutes_precheck_skipped` | {download} | `reason` (unannounced, failed) | Links downloaded under a minutes limit before their length was known, so the limit was checked only on the file |
| `reelsaw.ytdlp.attempts` | {attempt} | `proxy`, `outcome` (ok, proxy, content, other, abort, busy, circuit_open), `panic` | Which candidate was tried and why it failed: `proxy` faults count against the exit, `content` against the video |
| `reelsaw.ytdlp.attempt.duration` | s | `proxy`, `outcome` | Wall time of one yt-dlp process through one candidate |
| `reelsaw.ytdlp.proxy.circuit.changes` | {change} | `proxy`, `state` | Circuit opens (cooling), half-opens and closes |
| `reelsaw.ytdlp.proxy.healthy` / `.in_flight` / `.success_rate` | gauge | `proxy` | Circuit closed (1) or cooling (0), running downloads, last-20 success rate |
| `reelsaw.stt.duration` / `.audio.duration` / `.realtime_factor` | s, s, 1 | `provider`, `model`, `outcome` | Transcription time, audio per call, seconds per audio second |
| `gen_ai.client.operation.duration` | s | `gen_ai.request.model`, `reelsaw.stage`, `reelsaw.call`, `outcome` | Language model latency per pipeline step |
| `gen_ai.client.token.usage` | {token} | `gen_ai.request.model`, `gen_ai.token.type`, `reelsaw.stage`, `reelsaw.call` | Tokens per call |
| `reelsaw.llm.cost` | USD | `gen_ai.request.model`, `reelsaw.stage` | Provider-reported cost (AI Gateway) |
| `reelsaw.render.slots` | gauge | `state` (running, limit) | Renders running in a worker and the limit CPU and memory allow |
| `reelsaw.worker.jobs.active` | gauge | `queue` | Jobs a worker process is running |
| `reelsaw.event_loop.delay` | gauge, s | `stat` (p99, max) | How late a process's event loop ran callbacks over the last 10 s; a slow request with a high value waited for the loop |
| `reelsaw.db.pool.connections` | gauge | `state` (used, idle, waiting, max) | A process's main Postgres pool, and callers waiting for a connection |
| `reelsaw.span.duration` | s | `span`, `status` | Every `withSpan`: each stage and each `exec ffmpeg`, `exec ffprobe`, `exec yt-dlp` |

Over OTLP, the auto-instrumentation adds `http.server.request.duration`, and pg-boss adds `messaging.process.duration` and `pgboss.queue.jobs` (backlog by queue and state). A proxy dashboard: `reelsaw.ytdlp.download.realtime_factor` p50/p95 by `proxy`, `reelsaw.ytdlp.attempts` rate by `proxy` and `outcome`, and `reelsaw.ytdlp.proxy.healthy` by `proxy`.

Spans: inbound HTTP named by route (`POST /api/trpc/projects.create`; `/api/health` excluded), Postgres queries, outbound fetch to AI vendors, `pipeline.<stage>` per job with `reelsaw.project_id` / `reelsaw.clip_id` / `reelsaw.attempt`, `exec ffmpeg|ffprobe|yt-dlp`, and the AI SDK's own `ai.generateText` / `ai.transcribe` spans (inputs/outputs not recorded). pg-boss propagates trace context from `send()` into the worker span, so one trace follows a project from the create mutation through every stage. A client span with no parent (an S3 read or a query no request or job is around, such as queue polling) is not recorded unless `OTEL_TRACES_SAMPLER` is set.

The browser exports its own spans as `reelsaw-web` (page load, navigation, fetch, and live subscriptions; not clicks) and sends `traceparent` on API calls, including the subscription stream, so a click and the server work it starts are one trace. `OTEL_TRACES_SAMPLE_RATE` (default `1`) is the fraction kept, on the browser and the server together. The Sentry browser SDK does not trace; those spans would be a second copy.

## Entity-aware transcription

Whisper mishears names ("Copia" → "Copious"). Three layers fix that, all optional:

1. **Vocabulary hints** (`TRANSCRIPT_BIAS=true`): proper nouns pulled from the channel name, title, description, tags and chapters, plus anything typed into "Names & terms" on the project form, are passed to the transcriber (`prompt` for OpenAI/Groq/Speaches, `keyterm` for Deepgram, `wordBoost` for AssemblyAI). Biggest win: in our eval it halves WER and lifts entity recall from 64% to 95% at zero cost.
2. **Constrained LLM correction** (`TRANSCRIPT_CORRECTION=true`): transcript spans that sound like a known entity become candidates; the language model confirms each one in context with a confidence score. Only candidates can change, so the model cannot rewrite the transcript, and word timestamps are kept. Candidates are filtered before the model sees them, because a transcriber that heard an ordinary word was usually right: names made of everyday words ("Steam", "Discord", "Product School"), handles with digits ("b3d") and spelled-out letters ("GCMX") still steer the transcriber but never replace words; web addresses and possessives ("blender.org", "Michelle's") are left alone; and a real word, or a name the transcriber already capitalized, is offered only when it sounds the same as the name (Metaphone: "Monica" → "Monicah" yes, "stop" → "Steam", "Rachel" → "Michelle" no). A fix you rejected is not proposed again in your other projects.
3. **Review in the UI**: corrections at or above `TRANSCRIPT_AUTO_FIX_CONFIDENCE` (0.85) are applied automatically and shown as "auto-fixed", unless the words they replace are everyday English (contractions and casual spellings like "don't" or "gonna" included), which always wait for review and are shown only when the model is at least 0.8 sure; the rest appear under the transcript line with the confidence and accept/reject buttons. A wrong fix that repeats ("Brown" → "Brian" every time) is rejected everywhere in the transcript at once with **Reject all** in its popover (⇧R; `allLikeThis` on `review_transcript_flags`). Applying decisions re-renders only the clips whose captions overlap the change.

> **Language:** every stage asks one registry what it can do for the video's language (`apps/server/src/pipeline/language.ts`), read from the language's profile: its script, direction, capitals, whether it puts spaces between words and how it ends a sentence, all from Unicode and CLDR data, plus whether this server's fonts draw its script. Captions join words without spaces in Japanese, Chinese or Thai and break lines by the width of the text, right-to-left scripts are laid out right to left, and hooks use the language's own capitals (Turkish İ) or none (Hindi, Arabic). Clip edges land on the language's own full stops ("।", "。", "؟"); a transcript the STT model returned without punctuation, as most return Hindi, is split on its pauses instead, which the activity feed says, since pauses are a weaker signal than a full stop. The filler/repeat rules, the sound-alike name search and the CTC cut aligner are English-only: for any other language those steps are skipped with a plain-language event ("not available for German yet: it works for English only") instead of running blind; the language-model checks and the whisper-based cut search still work. What a language gets less of shows next to it in the language picker, `list_languages` and `reelsaw languages` before anything renders, in the activity feed when the transcript is in, and as an event when a clip draws characters no font has. The language set in a project's settings (or Project defaults) is sent to the transcription model instead of being detected, and clip titles, hooks, captions and hashtags are written in the video's language.

### Disfluencies

Fillers ("um"), repetitions ("the the") and false starts ("your pay actual pay dates") are detected after transcription (`DISFLUENCY_REMOVAL=true`): a rule pass with near-certain confidence, then a model pass (`DISFLUENCY_LLM=true`) that rewrites each window cleanly and is diffed against the original so it can only ever delete. A model deletion is kept only when every removed word is a filler or is restated within the next few words; repairs land as pending flags for review. Flags appear inline in the transcript (struck through once applied) with the same accept/reject popover (over MCP: `list_transcript_flags`, `review_transcript_flags`, `add_transcript_correction`, `add_transcript_cut`). Captions drop accepted disfluencies, and they are always cut from the audio/video with jump cuts. Long pauses are shortened too (project setting **Pauses**: natural 0.6 s, tight 0.35 s, or keep), detected with Silero VAD on the clip audio. Only quiet gaps count as pauses: a gap of game sound, music or laughter without speech is content and stays, and a clip whose quiet gaps would add up to more than a quarter of it (gameplay, trailers) keeps its timing, with the reason in the clip's Cuts tab. Cut boundaries are not taken from the chunk-level ASR timestamps (they drift by up to a word): every cut is first located by CTC forced alignment (wav2vec2, exact word boundaries at 20 ms from the audio plus the known words, ~0.2 s on CPU) and verified with one transcription of the seam; only if that fails is it re-aligned by transcribing windows around it (`TRANSCRIPT_ALIGN_MODEL`) twice with different offsets (word timings shift with the window), boundaries snap to the quietest 5 ms frame beside the neighbouring words, and a candidate search keeps the first seam that passes verification: both neighbours heard back to back, nothing left between them, and the deleted words gone (or, when the recogniser fills them back in from context, the removed audio on its own is heard as those words). Unverifiable cuts are skipped and listed on the clip. Seams get a 20 ms equal-power crossfade (`acrossfade`) with length-compensated trims so audio and video stay in sync. Substitution repairs between function words ("into between", "a the") are caught by a rule; legitimate compounds ("out of", "up to") are excluded.

### Eval

Regression evals live in one runner with pluggable suites (<!-- generated:suite-names -->`selection`, `framing`, `asr-loops`, `scenes`, `pauses`, `av-sync`, `alignment`, `speakers`, `overlays`, `cuts`, `transcription`, `disfluency`, `decisions`, `selection-model`, `teaser`<!-- /generated -->); fixtures are small and in git, large media is fetched into a gitignored cache, baselines are versioned and a run fails on regressions. See [docs/EVALS.md](docs/EVALS.md), including how to turn a new bug into a case.

```bash
pnpm eval                 # all suites
pnpm eval cuts framing    # some suites
pnpm eval --offline       # skip suites that need models
pnpm eval --update        # accept new numbers as the baseline
```

The transcription suite synthesizes its cases with macOS text-to-speech so the ground truth is exact (`eval/generate-audio.sh`), and reports WER, entity recall and false entity insertions per model × vocabulary bias × LLM correction.

Results on the bundled cases (43 entity mentions, Speaches on CPU, qwen2.5:14b as judge):

| model | vocab bias | LLM correction | WER | entity recall | false insertions |
|---|---|---|---|---|---|
| faster-whisper-small | no | no | 9.0% | 63% | 0 |
| faster-whisper-small | no | yes | 6.6% | 79% | 0 |
| faster-whisper-small | yes | no | 4.3% | 95% | 0 |
| faster-whisper-small | yes | yes | 4.3% | 95% | 0 |
| faster-whisper-medium | yes | no | 3.7% | 95% | 0 |

Takeaway: vocabulary bias is the lever; the model size buys a little WER; the correction pass is the safety net for names the hints did not cover (and the review UI catches the rest).

## Testing without AI keys

`scripts/mock-ai.mjs` is a tiny OpenAI-compatible server (chat completions + transcription with word timestamps). Point the app at it to exercise the whole pipeline offline:

```
OPENAI_BASE_URL=http://localhost:4545/v1 OPENAI_API_KEY=mock AI_MODEL=openai:mock TRANSCRIPTION_MODEL=openai:whisper-1
```

## Troubleshooting

Start with `docker compose exec app reelsaw status <projectId>`; see [docs/TROUBLESHOOTING.md](docs/TROUBLESHOOTING.md) for the CLI, structured logs, diagnostics and evals, including a "setting has no effect" checklist.

## Roadmap

See [docs/RESEARCH.md](docs/RESEARCH.md) for the competitor audit and research review behind these priorities. Top items still open:

- Active speaker: more labelled two-way conversation cases (the learned model passes all seven we have, including a stand-up with the drummer behind); following more than two people in an automatic split (a forced "Follow speaker" crop already follows the talker among up to four people per shot). Faceless shots where nothing moves (a product on a table): YOLOX-nano and U2-Netp were measured and rejected (low recall or precision for the cost, see docs/LAYOUTS.md); a plain-backdrop heuristic is the next thing to try.

## License

Reelsaw is free software under the [GNU Affero General Public License v3.0](LICENSE). You can run
it, change it and host it; if you offer a modified version as a network service you must make
your modifications available under the same licence. The hosted service's additions (billing)
live in `apps/server/src/ee` and `apps/web/src/ee` under the Reelsaw Enterprise License and load
only with `REELSAW_EE=true`; see [LICENSING.md](LICENSING.md). Contributions need a DCO sign-off
(`git commit -s`), see [CONTRIBUTING.md](CONTRIBUTING.md).

Copyright (C) 2026 osbytes
