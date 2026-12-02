---
"@reelsaw/server": patch
---

The face crop no longer pans left and right every time the person sways their head or body. It holds still while the face stays comfortably inside the 9:16 frame and, when the person would leave it, looks ahead and makes one smooth move that covers where they are going, instead of a string of small corrections. Split and stack panes and subject crops move the same way. Clips pick this up on their next render.
