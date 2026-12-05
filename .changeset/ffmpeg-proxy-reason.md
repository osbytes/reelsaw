---
"@reelsaw/server": patch
---

When a part of a video fails to download through a proxy and yt-dlp only reports "ffmpeg exited with code 1", the proxy failure log now also names ffmpeg's own error (a 407 from the proxy, a 403 on the media URL), so an operator can tell why that proxy fails.
