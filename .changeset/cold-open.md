---
"@reelsaw/server": minor
---

Clips can open on a cold open: a 1–6 s span of the clip's own best moment, then a flash, dip or cut, then the clip from its start. The picker suggests one per clip when most of its samples agree on the moment, and skips clips whose best moment is a punchline or needs its setup. The project setting `coldOpen` (off, suggest, auto; default suggest) decides whether a suggestion is applied. In the editor, add one from a transcript selection or the timeline menu, preview it, and choose the join under Fades. Over MCP: `teaser` on `update_clip` (a span or `"suggested"`), `teaser` and `teaserSuggestion` on `get_clip`, `settings.coldOpen` on `update_project`, and `teaserJoin` / `teaserJoinSec` in the style.
