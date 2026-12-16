---
"@reelsaw/server": patch
---

New installs that pick OpenAI now default to `gpt-6-luna` for the language model, because OpenAI shuts down `gpt-4o-mini` on January 14, 2027. An `AI_MODEL` you set yourself, or a model chosen under Settings → System → Models, is not changed: if yours is still `openai:gpt-4o-mini`, switch it before that date.
