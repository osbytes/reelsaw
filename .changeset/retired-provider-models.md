---
"@reelsaw/server": patch
---

The installers offer models their providers still serve. Anthropic retired `claude-sonnet-4-5` on November 30, 2026, and Groq and Google list `llama-3.3-70b-versatile` and `gemini-2.5-flash` as shut down, so new installs now get `claude-sonnet-5-6`, `openai/gpt-oss-120b` and `gemini-3.5-flash-lite`. Existing installs keep the model they have: if `AI_MODEL` names a retired one, change it in `.env` or under Settings → System → Models. Groq models are also asked for JSON in the mode that allows optional fields.
