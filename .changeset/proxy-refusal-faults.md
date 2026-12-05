---
"@reelsaw/server": patch
---

A download proxy that refuses the connection (a 407 for a wrong login or a used-up traffic plan) now counts as a proxy fault, so the pool cools it and tries the next proxy first, instead of asking the refusing proxy again on every download.
