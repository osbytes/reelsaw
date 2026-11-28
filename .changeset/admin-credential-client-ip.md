---
"@reelsaw/server": minor
---

Security fixes. An admin's API key made without instance administration, or an MCP connector signed in through OAuth, can no longer restore or permanently delete other accounts' deleted projects and clips, or download instance-wide diagnostics in an issue report; those now need the admin's browser session or a key with instance administration, the same rule the admin tools already followed.

Sign-in and sign-up limits now key on the address of the connection itself, so a client can no longer pick a new address for each attempt by sending `X-Forwarded-For`, and visitors no longer share one limit when the instance is reached directly. `TRUST_PROXY` now defaults to `false`. **If Reelsaw runs behind a reverse proxy, set `TRUST_PROXY=true`** (the app warns once in its log when a request carries a forwarding header while it is off), and optionally `TRUSTED_PROXIES` to the proxy's address or range so only it may name the client. The installers write `TRUST_PROXY=false`, which fits the port they publish.
