---
"@reelsaw/server": patch
---

The server can send continuous CPU profiles to Sentry: `SENTRY_PROFILE_SESSION_SAMPLE_RATE` (0–1, default 0, used with `SENTRY_DSN`) is the share of processes that profile from boot to shutdown, so Sentry's Profiles view shows the slowest functions. Profiles carry function names, files and timings, never arguments or data. Off, the profiler is not loaded; where its native module cannot load, boot logs a warning and goes on without it.
