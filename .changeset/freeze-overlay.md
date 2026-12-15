---
"@reelsaw/server": minor
---

An image or video layer can now pause the clip while it plays ("Pause the video while it plays" in the layer inspector, `freeze` on the layer): the video holds the frame it had when the layer's window opens, the layer plays over the held frame — a banner with its own motion, an offer card, a sponsor slot — and the clip continues exactly where it stopped, the window's length longer. The speech stays silent while the frame holds and nothing is skipped; captions, other layers and the music bed shift by the hold, and the music keeps playing through it. A video layer can also bring its own sound over its window ("Play this video's sound", `sound` on the layer) — how a freeze banner is heard, and how any overlay video gets audio when asked. Works in layer templates like any layer field, and a window too short after jump cuts (or one reaching into a cold open) renders as an ordinary overlay instead, never failing the render.
