# Cold open (teaser)

## Job
When a clip's best moment comes late, I want the short to open on a few seconds of that moment and then play from
the start, so that a scrolling viewer sees the payoff in the first second and stays for the setup. I want Reelsaw to
suggest it only for clips where it helps, and to let me apply, move or remove it in one step.

Creators call this a cold open, flash-forward or teaser. No major clip tool we checked does it automatically (OpusClip's
"Auto hook" and Submagic's hook generator write a text line; neither moves footage), so there is no shipped
behaviour to copy. There is also no controlled data on its retention effect. Creator guidance agrees on where it
backfires: comedy (it spoils the punchline), clips that already open strong (it delays the opening by repeating it),
payoffs that only make sense after the setup, and using it on every clip. It works best for result-first and
educational clips, reactions and action. Research notes: `docs/RESEARCH.md`.

## Goals
- A clip can have a **teaser**: one span of 1-6 s from inside its own bounds, played first, then a short join, then
  the clip as today.
- The picker **suggests** a teaser per clip, or deliberately none, with a reason from a fixed list. A project
  setting decides whether a suggestion is applied (`auto`), only shown (`suggest`, the default) or never made
  (`off`).
- Applying, moving or removing a teaser is one action in the editor, one field on `update_clip`, and the matching CLI
  call, all through the same service code.
- The teaser renders in the clip's one encode, with its own captions and the hook text on it.

## Non-goals
- Several teasers or a montage of micro-hooks (0.5-2 s flashes). They read as a template and no data supports them.
- A teaser from outside the clip's bounds. The render's source may be only a window around the clip (`windows.ts`).
- Layers, punch-ins and music on the teaser (see Rules).
- A rewind sound at the join. A follow-up once the join has proved useful; for now a person can add a sound
  themselves.
- Placing the teaser with YouTube's Most replayed heatmap. Its bins are about 1% of the video (36 s on a 1-hour
  video), too coarse to place a 3 s span. It is recorded for the eval only.

## Must-be
- **One planner.** `planTeaser` (in `packages/shared`) validates and fits a span: inside the clip, inside one kept
  range (no transcript cut in it) and one layout segment, on word boundaries, 1-6 s. The editor, `update_clip`, the
  picker and the render all call it, so a span the editor accepts is the span that renders, and a span it cannot
  fit is refused with the reason (never quietly moved).
- **The LLM chooses words, code chooses time.** The model quotes words from the clip; code finds them in the
  word timings and builds the span. The model never returns seconds.
- **Nothing is applied silently except in `auto` mode**, and every applied teaser shows in the clip's diagnostics
  with its source (`picker` / `person`) and the picker's reason.
- **Versioned and checkpointed.** The suggestion is a `ctx.step` keyed on the clip's words, bounds, model and
  `TEASER_PROMPT_VERSION`, like every picker call.

## What the user sees

### Project settings and defaults
"Cold open: Off / Suggest / Auto" next to the hook settings, with one line of help: "Opens a clip on a few seconds
of its best moment. Skipped for clips that already open strong or whose payoff needs the setup." Default: Suggest.
`set_project_defaults` / `update_project { settings: { coldOpen } }` and the CLI set the same value.

### Clip editor, Details tab
One row, always present so nothing shifts:
- **Suggested:** `Cold open suggested · 0:42-0:45 · "the payoff"` with **Use**, **Play**, **Dismiss**.
- **Applied:** `Cold open · 0:42-0:45` with **Play**, **Remove**, and the join (Cut / Flash / Dip).
- **None:** `No cold open · opens strong` (the picker's reason) or `No cold open`, with **Suggest** (runs the step
  for this clip).

### Timeline and transcript
- The teaser shows as a block at the head of the clip lane, before the intro block, styled like a bumper, and its
  span is outlined in the words lane. Dragging its edges in the words lane moves the span (snapped by `planTeaser`).
- Right-click on a word or a word selection: **Use as cold open**, next to "Set in/out point here".
- The transcript selection bar gets **Cold open** next to Make clip / Cut / Correct, enabled when the selection is
  inside an open clip.

### Preview
Play runs the teaser span, the join (a white or black flash drawn with the same curve as `fadeLevel`), the intro if
there is one, then the clip. "Play start" plays from the teaser. Paused, the editor shows the clip's own frame as
today.

### Agents and integrations
- `get_clip` returns `teaser` (applied span, source, join) and `teaserSuggestion` (span, quote, reason, agreement),
  each or null.
- `update_clip { teaser: { startSec, endSec } | "suggested" | null }` applies a span, accepts the stored suggestion
  or removes the teaser; `rerender: true` as for bumpers. `update_clip { suggestTeaser: true }` queues the
  suggestion step for that clip. No new tool.
- `style.teaserJoin` (`cut` / `flash` / `dip`) and `style.teaserJoinSec` (0.1-0.6, default 0.2) follow style
  precedence like the fades (`update_project_style`, `update_clip { style }`).

## Order of the finished video
**teaser → join → intro → clip → outro.** A TV cold open plays before the title sequence, and the first second is
the one that has to stop the scroll, so it is never spent on a brand intro. The hook text moves onto the teaser:
it starts at t=0 of the finished video for `hookSeconds`, as it does today without a teaser.

## Rules (the planner)
1. Inside `[clip.startSec, clip.endSec]`, inside one kept range of `cutPlan` and one layout segment, so it is one
   piece of the render.
2. Starts and ends on word boundaries, padded by the word gap up to 0.15 s, as clip bounds are.
3. 1-6 s for a person; 1.2-4 s for the picker.
4. Picker only: does not start in the clip's first 5 s (that is the opening, not a teaser) and does not end on the
   clip's last word when the reason is `payoff` (it would show the ending and then repeat it).
5. When the clip's bounds or cuts change and the teaser no longer fits, the teaser is removed with an event
   ("Cold open removed: 0:42-0:45 is now outside the clip") rather than clamped. A stale suggestion is dropped the
   same way.

## The suggestion step
Runs after insert for clips in `suggest` or `auto` projects, and on demand for one clip. It uses one prompt per clip,
not the score pass: the score pass sees every pooled candidate before the gate, and most of them are discarded.

Prompt (`TEASER_PROMPT_VERSION = "teaser-1"`): the clip's text, the title and the hook. It asks whether opening on a
short moment from later in the clip would make a scrolling viewer stop, returning JSON:

```json
{ "use": true, "quote": "exact words from the clip, 4-14 words", "reason": "payoff" }
```

`reason` is closed: `payoff`, `result_first`, `reaction`, `bold_claim` when `use` is true; `opens_strong`,
`punchline`, `needs_setup`, `no_peak` when it is false. The prompt tells the model to tease an outcome without
resolving it, and names the false cases with one line each.

Aggregation (the same sample count as the score pass):
1. Locate each sample's quote in the clip's words (exact match after the normalisation `aggregateScores` uses for
   emphasis words). An unlocatable quote counts as `use: false, reason: no_peak`.
2. A teaser is suggested only when a majority of samples say `use` and their located spans overlap pairwise at
   IoU ≥ 0.5. The span is the median start and end of those samples, then fitted by `planTeaser`. If the fitted span
   breaks a picker rule, no teaser is suggested.
3. Otherwise the clip stores `teaserSuggestion: null` with the majority reason, so the editor can say why.

Learning from edits (`docs/SELF-IMPROVEMENT.md`) can later count Use, Dismiss and Remove per reason. Not in this
change.

## Data model
- `clips.teaser` jsonb, nullable: `{ startSec, endSec, source: "picker" | "person" }`.
- `clips.teaserSuggestion` jsonb, nullable: `{ startSec, endSec, quote, reason, agreement, version }`, or
  `{ reason, version }` when the picker decided against one.
- Project setting `coldOpen: "off" | "suggest" | "auto"` (default `suggest`) in project settings and defaults.
- Style `teaserJoin`, `teaserJoinSec` in `styleSchema`.
- `teaser` and the two style fields join the `burned` map in `clips/service.ts`, so a change marks the clip for
  re-render; `teaserSuggestion` does not.
- `ClipDiagnostics.teaser`: `{ startSec, endSec, sec, join, joinSec, source, reason?, heat? }`, where `heat` is the
  Most replayed value at the span when the source has one (eval only).

## Render pipeline
The obstacle is time mapping: captions, layers, punch-ins and music go through `cutPlan().mapTime`, which maps each
source second to one output second. A teaser plays a span twice, so it cannot be inside that map.

**Chosen: render the teaser as a separate branch of the same graph and join it like an intro.**
- `buildGraph` splits the framed source (`split`) and trims the teaser span from the same input. It is always inside
  the decoded window (rule 1). It is framed with that span's own layout decision and track (`layoutFilter` with
  `localTrack`), with no punch-in.
- The teaser gets its own ASS, made by `buildAss` from its words on its own timeline, carrying the hook event. The
  clip's ASS loses the hook event when a teaser exists.
- Audio: the source audio over the span, with the same speech gain, and a 20 ms fade at both ends.
- `bumperConcat` gains a `teaserVideo` / `teaserAudio` slot ahead of the intro. `planTransitions` gains `teaserSec`,
  `teaserJoin` and `teaserJoinSec`. `flash` is `fade` with `color=white` over half the join on each side, and `dip`
  is the same with black. Both keep the length, like the bumper `dip`. `bodyStartSec` and `totalSec` include the
  teaser, so the SRT/VTT export, the thumbnail and the diagnostics read one plan.
- `fadeIn` applies to the teaser's first frame, as it does to an intro's.

Why not the alternatives:
- Prepending a piece in `jumpCutGraph` would put the teaser inside the body, so every `mapTime` user would need a
  non-monotone map, and layers and punch-ins on that span would play twice.
- Pre-rendering the teaser to a file and treating it as a bumper adds a second encode and a storage object per clip,
  for nothing the in-graph branch cannot do.

## Evals
New suite `teaser` in `apps/server/src/eval/suites/`:
- **Offline invariants:** quote locator (exact, punctuation, repeated phrase picks the latest), `planTeaser` rules,
  IoU vote, a stale span after a bounds change.
- **Model runs:** clips from the existing selection fixtures, hand-labelled `{ use, span, reason }` in
  `eval/fixtures/teaser/`, with comedy and needs-setup clips deliberately included. Metrics: precision of
  `use: true` (a wrong teaser costs more than a missing one), the false-positive rate on clips labelled
  `punchline` / `needs_setup`, span IoU with the label, and sample agreement.
- **Gate for changing the default to `auto`:** precision ≥ 0.8 and a false-positive rate on punchline clips ≤ 0.1 on
  the default model. Until then the default stays `suggest`.

## Tests
- `packages/shared`: `planTeaser` and `planTransitions` with a teaser (lengths, `bodyStartSec`, fades on the teaser's
  first frame).
- `apps/server/test/bumpers.test.ts`: a real encode with a teaser, with and without an intro. It checks the total
  length, a white frame at the middle of a `flash` join, the hook drawn in the first second, and the clip's first
  caption at `bodyStartSec` in the SRT.
- Service: `update_clip { teaser }` validation errors, `"suggested"` with no suggestion, and removal on a bounds
  change.
- Web: the Details row in all three states, and the preview's play order.

## Public copy
- `docs/SELECTION.md`: what the suggestion step does and when it says no.
- `website/content/` feature list, plus the competitor pages where they describe hooks as text only.
- `README` feature list.

## Plan
1. Shared: `planTeaser`, the schema fields, the `planTransitions` and `bumperConcat` changes, unit tests.
2. Server: migration, service and `update_clip` / `get_clip` fields, the render branch, the bumpers render test.
3. Picker: the suggestion step, the project setting, the `teaser` eval suite with labelled fixtures.
4. Web: the Details row, the timeline block and menu items, the transcript action, preview playback.
5. Copy: docs, website, README.

Steps 2 and 3 depend on 1. Step 4 needs the fields from 2 but not the picker.

## Open questions
- Should `auto` apply a teaser to manual (`exact`) clips, or only to picked ones?
- Should the join default to `flash` or `cut`? `cut` is the least template-like, but without a marker viewers may
  read the jump back as an editing mistake.
