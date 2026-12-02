---
"@reelsaw/server": patch
---

A link project with many ranges no longer starts its download over on every retry: the ranges an earlier attempt finished are kept, and the retry fetches only the rest, so one refused request no longer throws away minutes of downloading. When a download through a proxy fails, the server log now says why (yt-dlp's error, with the proxy login removed), so an operator can tell a bot check from a refused media URL.
