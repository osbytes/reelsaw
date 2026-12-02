---
"@reelsaw/server": patch
---

After ingest, Reelsaw looks for what a source's creator or platform says about clipping (a Creative Commons licence, the creator's own words in the description or on the channel's About page, a paid clipping campaign) and shows it beside the source when the answer is clear. Hide it per channel with a reason ("this is my channel", "I have permission"). `get_project` returns it as `clipRights`; `update_project { clipRightsDismissed }` hides it. `CLIP_RIGHTS_CAMPAIGNS_ENABLED` turns on a daily index of Content Rewards campaigns.
