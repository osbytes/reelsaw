---
"@reelsaw/server": patch
---

The `reelsaw` command line can now fix transcripts and change an account's project defaults: `review-flags` accepts or rejects suggested fixes, `correct-transcript` changes what captions say for a span, `cut-transcript` cuts words from the video, and `project-defaults` shows or sets what new projects start with. `flags` also shows each fix's id and suggested text. `apply-framing` no longer refuses its own `--at`, `--keep-overrides` and `--no-rerender` options.
