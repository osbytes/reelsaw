---
"@reelsaw/server": patch
---

The installers set up the Vercel AI Gateway with `openai/gpt-6-luna` instead of Claude Sonnet 4.5, which Anthropic retired on November 30, 2026. Existing installs keep their model: if `AI_MODEL` is `gateway:anthropic/claude-sonnet-4-5`, pick another one under Settings → System → Models.
