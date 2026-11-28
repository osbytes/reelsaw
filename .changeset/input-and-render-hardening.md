---
"@reelsaw/server": patch
---

Harder edges for user input. Caption, hook and text-layer text can no longer break out of its subtitle line (every line break becomes a caption line break), and only a well-formed language tag reaches the subtitle header. A source that is a playlist or reference list (concat, HLS, DASH, SDP) is refused at ingest. `/api/trpc` and `/api/mcp` bodies are capped (413), `transcripts.review` takes at most 10,000 decisions, a malformed `x-filename` gets 400 instead of 500, and the source file is served sandboxed. The disfluency preview holds a requested cut to within 2 s of its flag, refuses windows over 60 s, takes a CPU lease and keeps a byte-bounded cache.
