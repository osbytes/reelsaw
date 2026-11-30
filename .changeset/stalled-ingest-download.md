---
"@reelsaw/server": patch
---

A link download that stops making progress while a project is being added is now stopped after 10 minutes and tried again. It used to hold the project until the job timed out, hours later.
