---
"@reelsaw/server": patch
---

When fetching part of a link's video fails, the `yt-dlp proxy failed` log line now says why ffmpeg stopped (a 403 from the media host, a 407 from the proxy) instead of only "ffmpeg exited with code 1". An exit the media host refuses this way is now set aside for a while like any other refused exit, rather than tried first every time.
