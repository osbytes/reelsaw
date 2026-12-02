---
"@reelsaw/server": patch
---

"Follow speaker" framing (a section set to it, or a project's `reframe: face`) now stays on the person talking when two faces are in the shot. On a stage show it framed whichever face sat on the left, so a comic at the mic could lose the crop to the drummer behind them. It now follows the talker found by active speaker detection, and when that is unsure it keeps the face nearer the centre of the stage, with faces high in the background counting for less. "Screen + speaker" picks the same person for its speaker pane. A crop you pointed at a person or nudged stays where you put it.
