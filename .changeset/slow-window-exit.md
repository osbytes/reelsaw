---
"@reelsaw/server": patch
---

Clips no longer wait a quarter of an hour behind one slow download. With a rotating proxy, a clip's full-quality video that is still arriving after three times its own length (at least 3 minutes) is fetched again through a fresh exit.
