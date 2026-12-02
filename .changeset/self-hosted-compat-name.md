---
"@reelsaw/server": patch
---

A self-hosted model served under a custom `OPENAI_COMPATIBLE_NAME` (vLLM, llama.cpp, LM Studio…) is now treated as local everywhere: it gets the 600 s call time limit, one analyze and transcribe call at a time, one score sample and no pairwise pass, and the longer job expiry, like a model under the default name. Before, only the provider concurrency limit recognised it, so jobs on such a server could time out or flood it with parallel calls.
