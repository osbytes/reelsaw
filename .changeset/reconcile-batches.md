---
"@reelsaw/server": patch
---

The reconciler and the stall watchdog page through active projects in batches with a handful of grouped queries per page, instead of several queries for every project and clip on every 5-minute tick: with a backlog of 300 active projects, a tick where every project has its job went from about 2,000 queries (4 s) to 10 (40 ms) while holding the fleet-wide lock.
