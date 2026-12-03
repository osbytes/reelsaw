---
"@reelsaw/server": patch
---

Stack traces and CPU profiles from the published image name the server's functions instead of one-letter minified names. The server bundle is still minified but keeps its identifiers, because V8 names a frame after the declared function name: a profile read `n` wherever Sentry had no source map for the release, which includes every self-hosted Sentry project.
