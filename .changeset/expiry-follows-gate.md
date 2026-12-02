---
"@reelsaw/server": patch
---

Transcription and manual-clip preparation no longer expire while they wait for a self-hosted model: their job time limit now grows with the video's length, as analysis and refinement already did, so a second project transcribing behind the first on a local Speaches no longer uses up a retry.
