---
"@reelsaw/server": patch
---

A video shorter than the shortest clip length is now caught before it is downloaded and transcribed. The New project page says how long the shortest clip can be for it and holds Start until it fits, a link whose site announces its length is refused when the project is created, and any other video fails right after it is fetched, before its minutes are counted. Before, such a video was transcribed first and then failed with "This video has 12 s of speech, shorter than the shortest clip allowed".
