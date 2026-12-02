---
"@reelsaw/server": minor
---

New project now says whether you may clip a link: YouTube's Creative Commons (reuse with credit), its Standard License (clip only with the creator's permission or as transformative commentary), another site's own license, or nothing said. `check_source` returns it as `reuse`, `reelsaw check-source` prints it, and a Creative Commons project's export adds the license line next to the credit.
