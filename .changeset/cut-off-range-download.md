---
"@reelsaw/server": patch
---

A project made from parts of a video no longer accepts a part whose download was cut off. A dropped connection could leave a part minutes short without an error, so the rest of it was black or silent, clips there lost their picture, and moments were never found. Each part's picture and sound are now checked against what was asked for, and a short one is fetched again.
