---
"@reelsaw/server": minor
---

Clips can now be posted to YouTube, TikTok, Instagram, Facebook, X, LinkedIn and Threads. Each platform appears once its OAuth client id and secret are set (`docs/SOCIAL.md` walks through each developer app). Connect accounts under Settings → Social accounts, then post or schedule a clip from its menu, or turn on auto-post for a project. The same is available over MCP (`post_clip`, `posts` on `get_clip`, `update_project settings.autoPost`) and the CLI (`reelsaw social`). Tokens are encrypted at rest with `SOCIAL_TOKEN_SECRET`, uploads resume after an interruption, and a post whose result was lost is marked uncertain instead of being sent twice.
