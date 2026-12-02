---
"@reelsaw/server": minor
---

Stop a project while it works, change its settings or the models, then resume or start over. A **Stop** button sits on the project page and on each working card on the Projects page: queued and running work ends, finished clips and the transcript stay, and the project and the clips it cut off show as stopped rather than failed (Failed work and the retry-all commands leave them out, and no `project.failed` webhook is sent). **Resume** continues where it stopped; **Re-run from the start…** (the project's ⋯ menu) transcribes the video again with the current settings and models, then refines and picks again, without uploading it again or counting its minutes again. Clips you made or edited stay; untouched AI picks are replaced and can be restored. Over MCP: `retry_project` with `action: "stop"` and `reanalyze_project` with `from: "source"`; on the CLI: `reelsaw stop` and `reelsaw rerun`.
