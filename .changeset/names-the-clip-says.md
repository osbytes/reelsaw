---
"@reelsaw/server": patch
---

Titles, hooks and captions no longer credit a story to a person the clip doesn't name. The video title often names a host and a guest, but the transcript doesn't say who is talking, so the model guessed, and sometimes put the guest's story under the host's name. It now leaves out names from the video title that aren't spoken in the clip. This applies to clips Reelsaw finds and to clips you cut yourself, from the next analysis on; existing titles stay as they are.
