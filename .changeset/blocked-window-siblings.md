---
"@reelsaw/server": patch
---

One blocked download no longer makes every clip of a project soft. On a plan that keeps only a small preview of a link, each clip renders from a full-quality part fetched when it is needed. When the site blocked one of those, every other clip of the project was rendered from the preview for the next 30 minutes without trying. With a proxy that changes its exit IP (`{session}` in `YTDLP_PROXY`), the other clips now ask for their own part, and only three blocks in a row stop them.
