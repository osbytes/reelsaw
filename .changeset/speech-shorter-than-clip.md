---
"@reelsaw/server": patch
---

A video whose speech is shorter than the shortest clip length you chose now fails right away with a reason you can act on ("This video has 37 s of speech, shorter than the shortest clip allowed (45 s)"), instead of "The model did not return any usable clips" after a model call. Retrying never helped there: start a new project with a shorter clip length.
