---
"@reelsaw/server": patch
---

Running from source: `pnpm dev` now reads the repo-root `.env`, and the ports are settings (`PORT`, `DEV_WEB_PORT`, `POSTGRES_PORT`) that the server, Vite and compose agree on, so another project holding 3000, 5173 or 5432 no longer leaves you with endless 404s or "Something went wrong" on sign-up. Vite stops with an error on a busy port instead of moving to one the server does not trust. When the AI models fail the startup check, the error now says to fix them in `.env` (Settings → Models cannot open until Reelsaw starts) and points to the fully local preset that needs no keys.
