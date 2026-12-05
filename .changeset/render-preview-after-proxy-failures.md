---
"@reelsaw/server": patch
---

A clip of a preview-sized source (hosted Free) whose full-quality window still fails on its last render attempt, for example because every `YTDLP_PROXY` exit is down or out of traffic, now renders from the preview copy instead of failing. Section downloads also run yt-dlp's ffmpeg at `-loglevel error`: under `--quiet` (and `--print-json`) yt-dlp ran it at `-loglevel quiet`, so ffmpeg never printed why it stopped, and the "yt-dlp proxy failed" reason and the ffmpeg refusal check had nothing to read.
