---
"@reelsaw/server": patch
---

CPU profiles from the published image name the server's functions instead of one-letter minified names. The server bundle is still minified but keeps its identifiers: stack traces already used the `.name` that esbuild's keepNames sets, but a CPU profile names a frame after the declared function identifier, so a profile read `n` wherever Sentry had no source map for the release, which includes every self-hosted Sentry project.
