---
"@reelsaw/server": minor
---

MCP has fewer, broader tools. `delete_clips`, `delete_projects`, `retry_projects` and `rerender_clips` take one id or many and replace `delete_clip`, `delete_project`, `retry_project` and `rerender_clip`; `restore_deleted` and `purge_deleted` take any mix of projects, clips, library items and templates and replace the eight per-kind restore and purge tools. The old names are no longer listed but `/api/mcp` still answers them for one more release. `get_project` takes `detail: "concise"` for a status check or a list of clips at a fraction of the size.
