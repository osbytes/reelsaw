---
"@reelsaw/server": patch
---

"Follow speaker" framing (a section set to it, or a project's `reframe: face`) now decides shot by shot and stays on the person talking. Before, one choice covered the whole section across camera cuts, so on a stage show the crop could lock onto a panelist at the desk while the comic talked, and over three people it jumped between faces every few seconds. Each shot now looks at everyone in it, not just two faces. When it can't tell who is talking, it takes the person talking in the shot before or after, recognised by their clothes, and otherwise shows the whole shot rather than a bystander near the centre. The crop moves to a new speaker only after they've talked for about 1.5 seconds, and it pans there smoothly.
