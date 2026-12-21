# Freeze: the clip holds its frame while a banner layer plays

## Job
When I want a banner, an offer card or a sponsor slot in the middle of a clip, a plain overlay is not
enough: the video keeps moving underneath (or a full-frame b-roll swallows seconds of the talk). I want
the layer to **pause the clip**: the frame holds, the banner plays over it (its own sound if it has one),
the speech stays silent for those seconds, and afterwards the clip continues exactly where it stopped —
nothing skipped, nothing lost. The classic TV insert, one layer field away.

## Decisions
1. **A layer field, not a new kind.** `assetLayerSchema.freeze` (boolean, default false) on an asset
   layer: while the layer's window is open the body holds the frame it had when the window opened, and
   the layer plays over the held frame. A picture, an animation or a video all work; a video banner
   plays once at its own pace inside the window (the usual `loop` rules apply). Its sound is the
   layer's own `sound` field (below), not a freeze behaviour.
2. **The banner's sound is a layer choice.** `assetLayerSchema.sound` (boolean, default off): the
   layer's video mixes its own audio over its window, at its own level, after the speech gain and
   before the music bed joins (the peak limiter still guards the master). One switch covers the freeze
   banner (sound over the silent hold) and any video overlay that should be heard, without new
   semantics for b-roll, which stays silent unless asked.
3. **True pause, not a cut.** The window's content is delayed, never dropped: output = body before the
   window + the held frame for the window's length + the body from where it stopped. The rendered clip
   gets exactly the window's length longer (`outDuration` grows), and everything after the window
   (captions, other layers, music, punch-ins) shifts by the same amount. The speech is silent while the
   frame holds and resumes at the same word — mid-word holds are the user's choice, the same way a
   hand-placed jump cut is.
4. **Timing stays in the clip's clock.** The window is `start`/`end` in absolute source seconds like
   every layer; jump cuts inside the window shorten the hold accordingly (the hold is the window's
   post-cut length, at least 0.2 s — a shorter window renders as an ordinary overlay, skipped with a
   reason). Overlapping freeze windows merge into one hold. The held frame is the frame at the window's
   start: a window that starts inside a cut holds the first kept frame after the cut, where the body
   would have resumed.
5. **One graph, the cut path.** The renderer splits the body's pieces at the freeze boundaries and
   inserts a hold piece (one source frame, `tpad=stop_mode=clone`, held for the window's length; its
   audio is silence of the same length). `jumpCutGraph` concats it like any piece, so crossfades,
   framings and the cold open keep working; a clip with a freeze renders through the cut branch even
   with one piece. Everything that reads the output clock (`plan.mapTime` consumers) reads it through a
   shift wrapper: `mapTime(t) + Σ holds started at or before t`.
6. **Music keeps playing through the hold.** The music bed is mixed on the output clock and ducks under
   speech; a silent hold is not speech, so the bed carries the banner seconds — the natural radio move.
7. **The cold open never freezes.** A freeze window that reaches into the teaser span is skipped with a
   warning (the teaser re-plays body pieces on its own clock; a hold inside it would say one thing
   twice). Templates that carry a freeze layer on short clips degrade the same way every template layer
   does: skipped and counted, never a failed render.
8. **Templates get it for free.** Layers are materialised, so a saved template can carry a freeze layer;
   `templateWindow` timing modes (`head` / `tail` / `fill` / `relative`) compose with it. A "mid-clip
   pattern interrupt" template is now a banner with a Proportional window and freeze on.

## What the user sees
- **Clip editor, Layers lane**: an asset layer's inspector has a "Pause the video while it plays"
  toggle (asset layers only) and, on a video, "Play this video's sound".
  When the switch is on but the layer pauses nothing in this clip (`freezeLayerIdle`, shared), a line
  under it says why: its window is under 0.2 s inside the clip, or it reaches into the cold open; both
  render as a plain overlay.
- **Clip editor, preview**: playback holds the frame too. When it reaches a freeze window the source
  stops on the window's first frame while the layer plays (with its sound, when asked), then goes on
  from there; the music keeps playing through the hold. The windows are the render's
  (`freezeWindows`, shared), held for their own length: the preview plays the source, so a jump cut
  inside a window does not shorten its hold there. Paused, a freeze layer shows in its window so it can
  be placed.
- **Length**: a freeze makes the video longer than its source span. Posting checks a platform's length
  limit against the rendered file (`renderedSec`: body with holds, cold open, intro and outro), as the
  export manifest's `renderedDurationSec` does.
- **MCP / CLI**: the fields ride the existing clip-layers shapes (`update_clip { layers }`,
  `save_layer_template`); no new tool, the list keeps its budget. The CLI adds one with
  `reelsaw clip-layers <projectId> <clipId> --add <assetId> --from <sec> --to <sec> --freeze [--sound]`.

## Surfaces
| what | web | tRPC | MCP | CLI |
|---|---|---|---|---|
| set on a layer | layer inspector toggles | `clips.update` layers | `update_clip { layers: [{ …, freeze, sound }] }` | `reelsaw clip-layers … --add <assetId> --freeze [--sound]`, or `--set` JSON |
| on every clip | template editor toggle | layer templates | `save_layer_template` / `apply_layer_template` | `reelsaw templates set --layers` |

## Must-be
- A freeze never fails a render: an unusable window (too short after cuts, inside the teaser, entirely
  cut away) degrades to an ordinary overlay or is skipped with `clip.overlay_skipped`, like every layer.
- The audio stays in sync: the hold's silence is exactly as long as the held video, and the concat seam
  keeps the existing crossfade behaviour. The `av-sync` eval's `freeze-around-cuts` case renders two
  freezes around jump cuts with the render's graph and holds it: output length = cut clip + holds, each
  hold one still and silent frame, and the pieces after it in step with their sound.

## Open
- Snapping a freeze's start to the nearest speech gap (the cut refiner already finds quiet points), so a
  hand-placed freeze never lands mid-word.
- A freeze on a text layer (the frame holds under a text card) — the same graph change, deferred until
  someone asks.
