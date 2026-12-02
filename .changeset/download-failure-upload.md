---
"@reelsaw/server": patch
---

A project whose link could not be downloaded (blocked, age-restricted, private, gone) now offers Upload the file on its page, which opens New project on Upload with the title filled in, and Retry becomes the second choice. get_project, list_projects and wait_for_project carry `failure: { cause, uploadInstead }` with a hint to upload the file, and `reelsaw status` says the same. A refused page ("Unable to download webpage: HTTP Error 403") is no longer reported as age-restricted, and checking or creating a project refuses an age-restricted, private or removed video up front when the length lookup runs. TROUBLESHOOTING.md covers setting `YTDLP_COOKIES_FILE` for age-restricted videos.
