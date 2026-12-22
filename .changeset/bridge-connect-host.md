---
"@reelsaw/server": patch
---

Clips of a link render in full quality through proxies that check the tunnel request strictly. ffmpeg names the proxy instead of the video's host when it opens a tunnel, and such a proxy refused every full-quality window and range download with "Server returned 400 Bad Request".
