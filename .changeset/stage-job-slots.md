---
"@reelsaw/server": minor
---

Workers no longer take a fixed 2 jobs per pipeline stage. A stage that waits on a self-hosted model takes as many jobs as that model may run at once (`PROVIDER_CONCURRENCY`, at least 2, so a local stack behaves as before); with a cloud model, and for ingest, it takes what the worker's memory allows (2 to 8). The sizes follow a model or provider change made while running, within about 15 seconds, and `STAGE_CONCURRENCY` pins them.
