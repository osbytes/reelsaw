---
"@reelsaw/server": patch
---

New project knows a YouTube video's length more often. When YouTube answered the link check with a bot check, Reelsaw read it as "this site does not say how long the video is": a video longer than your remaining minutes was accepted, downloaded and only then failed. The check now tries the next download proxy, like the download itself does, so you see what your minutes cover before the project is created. Private and removed videos are also refused when you add the link instead of failing later.
