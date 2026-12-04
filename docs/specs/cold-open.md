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
  video), too coarse to place a 3 s span.

## Must-be
- **One planner.** `planTeaser` (in `packages/shared`) validates and fits a span: inside the clip, on word
  boundaries, 1-6 s. The editor, `update_clip`, the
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
"Cold open: Off / Suggest / Auto" in the new project's transcript and clip settings and in the account's project
defaults, with one line of help. Default: Suggest.
`set_project_defaults` / `update_project { settings: { coldOpen } }` and the CLI set the same value.

### Clip editor, Details tab
One row under the hook, always present so nothing shifts:
- **Applied:** the span (clip time) and its length, whether it was suggested or yours, with **Play** and **Remove**.
- **Suggested:** the span and the reason, the quote on hover, with **Play** and **Use**.
- **None:** the picker's reason when it decided against one, and how to choose one from the transcript.

The join (Cut / Flash / Dip to black, and its length) sits under Fades, next to the intro and outro join, and is
part of the style.

### Timeline and transcript
- The timeline's context menu: **Cold open from here** (the next 3 s of words, fitted by `planTeaser`).
- The transcript selection bar gets **Cold open** next to Set range: the selected words, fitted the same way, or a
  message with the reason they cannot be one.
- Not built yet: a teaser block on the clip lane and dragging its edges in the words lane.

### Preview
**Play** on the Details row runs the teaser span, the join (a white or black flash over the frame), then the clip
from its start. The hook shows during the teaser, not on the clip's first seconds, as it renders. Paused, the editor
shows the clip's own frame as today.

### Agents and integrations
- `get_clip` returns `teaser` (applied span, source, join) and `teaserSuggestion` (span, quote, reason, agreement),
  each or null.
- `update_clip { teaser: { startSec, endSec } | "suggested" | null }` applies a span, accepts the stored suggestion
  or removes the teaser; `rerender: true` as for bumpers. `reelsaw update-clip --teaser start-end|suggested|none`
  does the same. No new tool. There is no on-demand suggestion: it runs with the analysis and when a clip is made
  (below), and a new queue for one clip's suggestion was not worth it.
- `style.teaserJoin` (`cut` / `flash` / `dip`) and `style.teaserJoinSec` (0.1-0.6, default 0.2) follow style
  precedence like the fades (`update_project_style`, `update_clip { style }`).

## Order of the finished video
**teaser → join → intro → clip → outro.** A TV cold open plays before the title sequence, and the first second is
the one that has to stop the scroll, so it is never spent on a brand intro. The hook text moves onto the teaser:
it starts at t=0 of the finished video for `hookSeconds`, as it does today without a teaser.

## Rules (the planner)
1. Inside `[clip.startSec, clip.endSec]`. It may span the project's cuts and the clip's layout changes: the render
   reuses the body's pieces that fall inside the span, so cut words stay out and the framing matches the clip.
2. Starts and ends on word boundaries, padded by up to 0.15 s, never into a neighbouring word.
3. 1-6 s for a person; 1.2-4.5 s for the picker.
4. Picker only: does not start in the clip's first 8 s (that is the opening, not a teaser) and does not end on the
   clip's last word when the reason is `payoff` (it would show the ending and then repeat it).
5. When the clip's bounds or cuts change and the teaser no longer fits, the teaser is removed with an event
   ("Cold open removed: 0:42-0:45 is now outside the clip") rather than clamped. A stale suggestion is dropped the
   same way.

## The suggestion step
Runs for `suggest` and `auto` projects in two places, before the clip's first render so `auto` applies to it:
- the analysis, after the pairwise ranking, once per pick, sampled like the score pass and checkpointed as a job step;
- a clip a person makes (prepare), with one sample. `auto` applies it only to clips made in `ai` mode; an `exact`
  clip gets the suggestion only, since its bounds are the person's.

It uses one prompt per clip, not the score pass: the score pass sees every pooled candidate before the gate, and
most of them are discarded.

Prompt (`TEASER_PROMPT_VERSION` in `apps/server/src/pipeline/teaser.ts`): the title, the hook, the clip's opening
(its first 8 s) and its whole text. It asks whether opening on a short moment from later in the clip would make a
scrolling viewer stop, returning JSON:

```json
{ "use": true, "quote": "exact words from the clip, 4-12 words", "reason": "payoff" }
```

A quote longer than the picker's maximum keeps its first words (`fitQuote`).

`reason` is closed: `payoff`, `result_first`, `reaction`, `bold_claim` when `use` is true; `opens_strong`,
`punchline`, `needs_setup`, `no_peak` when it is false. The prompt tells the model to tease an outcome without
resolving it, and names the false cases with one line each.

Aggregation (the same sample count as the score pass):
1. Locate each sample's quote in the clip's words (exact match after `normalizeToken`; a phrase said twice resolves
   to the later one). An unlocatable quote counts as `use: false, reason: no_peak`. A failed model call counts as no.
2. A teaser is suggested only when a strict majority of all samples say `use` and want the same moment: the largest
   group of spans that overlap at IoU ≥ 0.5. The span is that group's median start and end, then fitted by
   `planTeaser`. If the fitted span breaks a picker rule, no teaser is suggested.
3. Otherwise the clip stores `teaserSuggestion` with no span and the majority reason, so the editor can say why.
4. Every decision is a `clip.teaser_suggested` event (reason, span, applied), and a teaser dropped by a bounds change
   is a `clip.teaser_removed` event.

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
- `ClipDiagnostics.teaser`: `{ startSec, endSec, sec, join, joinSec, source, reason? }`.

## Render pipeline
The obstacle is time mapping: captions, layers, punch-ins and music go through `cutPlan().mapTime`, which maps each
source second to one output second. A teaser plays a span twice, so it cannot be inside that map.

**Chosen: render the teaser as a separate branch of the same graph and join it like an intro.**
- The teaser's pieces are the body's pieces (after cuts, with their own framing) intersected with the span, run
  through the same jump-cut graph under their own labels. It is always inside the decoded window (rule 1). A teaser
  that comes to under 0.5 s after cuts is skipped with a warning.
- The teaser gets its own ASS, made by `buildAss` from its words on its own timeline, carrying the hook event and the
  watermark. The clip's ASS loses the hook event when a teaser exists. Layers and punch-ins stay on the clip.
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
- **Model runs:** labelled clips in `eval/fixtures/teaser/cases.json` (`{ use, reason, quote }`), with comedy and
  needs-setup clips deliberately included. Metrics: pass rate, precision of `use: true` (a wrong teaser costs more
  than a missing one), recall, the rate of teasers on clips labelled `punchline` / `needs_setup` (`harmfulRate`), and
  span IoU with the label. The seed set is small; grow it from real clips before trusting recall.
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

## Decided
- `auto` applies to picked clips and to `ai`-mode manual clips; `exact` clips only get the suggestion.
- The join defaults to `flash`: without a marker viewers may read the jump back as an editing mistake.

## Later
- A teaser block on the timeline's clip lane, with its edges draggable in the words lane.
- Learning from Use and Remove per reason (`docs/SELF-IMPROVEMENT.md`).
