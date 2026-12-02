---
"@reelsaw/server": patch
---

When the server cannot be reached (it is restarting or down, or another program answers on its address), the app no longer fires the same requests in a tight loop: it shows "Couldn't load your account" with the reason and a Try again button. Sign-in, sign-up, password reset and account settings say "Couldn't reach the Reelsaw server (HTTP 502)…" instead of "Something went wrong", lists and panels show that sentence instead of a JSON parse error, and a sign-in from an address the server does not trust says so.
