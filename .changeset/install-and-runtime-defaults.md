---
"@reelsaw/server": minor
---

Safer defaults for new installs and the runtime. The installers now write `SIGNUP_MODE=approval` (the first account is still the admin), publish the web port on `127.0.0.1` only (`BIND_ADDRESS`, `REELSAW_BIND` when installing; existing installs keep listening as before), leave `LLM_TRACE` off, and require the generated database password instead of falling back to `reelsaw`. The development compose file publishes MinIO on `127.0.0.1`. Postgres connections get a statement timeout (`DB_STATEMENT_TIMEOUT_SECONDS`, default 300 s) and boot migrations a 10 s lock timeout. Hosted models' answers are capped at `LLM_MAX_OUTPUT_TOKENS` (default 16384) tokens.
