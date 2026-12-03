---
"@reelsaw/server": minor
---

Retention can now remove whole projects and warn first. `PROJECT_RETENTION_DAYS` moves finished projects idle that long (no change to the project, its clips or its transcript) to Deleted (restorable until `DELETED_RETENTION_DAYS`), next to `SOURCE_RETENTION_DAYS` and `CLIP_RETENTION_DAYS`; all three stay off by default, and a hosted plan can set its own. With `RETENTION_NOTICE_DAYS`, owners get one email per removal day, that many days before anything goes (a `retention` email topic they can turn off) and nothing is removed sooner. Keep on a project (`update_project keep`, `reelsaw update-project --keep`) exempts it. The project header, `get_project` and `reelsaw status` show when each part goes, `reelsaw retention --dry-run` lists what a sweep would do, and every removal is in the project's activity. An upload's source is now removed with its upload, so Retry on such a project says to upload the video again instead of failing later.
