---
"@reelsaw/server": patch
---

A scheduled or automatic post is not uploaded a second time when the machine sleeps during the upload. After 15 minutes without progress Reelsaw starts the post again, and if the first upload then woke up, both could finish. The first one now stops at its next step.
