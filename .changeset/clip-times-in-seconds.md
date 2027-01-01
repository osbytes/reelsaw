---
"@reelsaw/server": patch
---

Reelsaw finds more of a video's moments, most of all with local models. The transcript a model picks clips from now gives its times in seconds, so the model copies them instead of converting minutes, a step small models often got wrong. Picks with a wrong time were dropped, or near the start of a video could become a clip of a different moment than its title.
