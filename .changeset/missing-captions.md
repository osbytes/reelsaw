---
"@reelsaw/server": patch
---

Every clip the AI picks now comes with a caption and hashtags. Sometimes the model stopped partway through describing a moment, and the clip was saved with an empty caption and "placeholder" as the reason it was picked. Reelsaw now writes the missing text from what is said in the clip.
