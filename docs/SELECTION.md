# Clip boundaries

How a clip's start and end are chosen, and where to add a fixture when one is wrong.

## Pipeline

1. The model proposes moments in **seconds** (`startSec`, `endSec`, `analyze.ts` map step). It may
   propose fewer seconds than the minimum; it never sees word timings. Each map call sees a ~3
   minute overlapping window (also capped at 4000 characters), not the whole transcript — a
   structural guard against primacy bias in long prompts, not a request to spread clips evenly.
   A second map pass runs only when that window's first picks leave a long uncovered tail.
   The transcript in the prompt gives its times in seconds too (`promptSec`), so the model copies them;
   see "Times in the prompt" below.
2. `snapCandidate` (`pipeline/analyze.ts`) turns a proposal into a clip: snap to transcript
   segment boundaries, scene cuts, 0.25 s / 0.35 s of breathing room, trim to the maximum, grow to
   the minimum. Every candidate passes through it: the AI picks (`analyze`) and "Re-pick moments"
   inside a selection (`manual.ts`, with the selection as `bounds`).
3. Last step of `snapCandidate`: `finishThought` (`pipeline/thought.ts`, pure, unit tested in
   `test/thought.test.ts`) moves the edges onto sentence boundaries. The editor's manual edits never
   go through it (user decisions are durable).

## Ranges

A project with ranges (docs/specs/range-clipping.md) picks only inside them. Each **find** range is searched with
only its own sentences, plus 15 s of padding on each side (`snapInRanges`, `analyze.ts`): a proposal is cut to its
range and padding before snapping and dropped if it still reaches past them, so a pick never lands in time no range
asked for. An **exact clip** range is the clip, its ends snapped to the nearest sentences inside its padding
(`exactRangeBounds`), then titled and scored by prepare's exact mode. A range is picked from once (`picked_at`);
ranges added later are picked around the clips already there. The `selection` eval holds both bounds on every stored
transcript (`ranges-find`, `ranges-exact`).

## Times in the prompt

The map prompt once showed `[12:30.0 - 12:34.5] text` and asked for seconds back. Converting is where models slip: they
drop the minute (1:20 comes back as 20) or write 12:30 as 12.30. `repairTimestamps` reads some of those back and
`inChunk` drops the rest, so the moments were lost without a trace; in the first window a dropped minute still lands
inside the window, so the clip can show a different moment than its title. Now every time in the prompt is in seconds.

Both prompts on the same windows of the `selection` fixtures (one pass per window, temperature 0.4, clips of 20-60 s,
on a local Ollama, January 2027), after the repair and the filter:

| Model | Windows | Times shown as | Picks kept | On a line | Windows left empty |
| --- | --- | --- | --- | --- | --- |
| `qwen2.5:7b` | 22 | mm:ss.s | 30 of 50 | 26 | 8 |
| `qwen2.5:7b` | 22 | seconds | 59 of 59 | 57 | 0 |
| `qwen2.5:14b` | 4 | mm:ss.s | 7 of 11 | 6 | 0 |
| `qwen2.5:14b` | 4 | seconds | 9 of 9 | 9 | 0 |

"On a line" counts picks whose start and end are both the time of a transcript line (within 0.6 s), which is what the
prompt asks for. It says the times were read correctly, not that the moment is a good one. `selection-model` reports it
as `onLineRate`.

## Scoring candidates

After snapping and pooling, candidates are scored on the rubric in batches of 4 (`scoreSample`, `select.ts`; the one
path for analyze, "Re-pick moments" and the eval). Small self-hosted judges copy what the prompt shows them, so the
prompt's example has one entry per candidate id and placeholders, never numbers (an example scored 7/6/8/5 once put a
third of a pool on the same total, 68). A candidate the answer leaves out is scored again on its own: an unscored
candidate ranks below every scored one. With several samples (`ANALYZE_SCORE_SAMPLES`), sample k reads the batch
rotated by k places, because a judge scores the last place of a batch about 2 points lower. Measured in the
selection eval's creator picks (docs/EVALS.md): `creatorTiedShare` and `creatorMatchPercentile`.

## Names in titles, hooks and captions

The transcript doesn't say who is talking, but the video title names people, so a model credits a guest's story to the
host. Both prompts that write this text (the map step, and `describe` in `manual.ts` for a clip the user cut) carry
`supportedNamesRule` (`select.ts`): no person's name unless the transcript says it, followed by the capitalised words of
the video title that the transcript never says (`unsaidTitleWords`). The list matters: with the rule alone
`qwen2.5:7b` still used the name in most samples of some cases. In a script without capitals only the rule applies. A
person who is never named in the clip is left out even when the title makes it obvious who it is: a missing name
costs less than a wrong one. The `claims` eval measures it (docs/EVALS.md).

## Captions the model leaves out

The map step writes each pick's title, hook, caption and hashtags in one answer, and a model sometimes gives up on an
entry partway: a title and a hook, then score 0, a filler word as the reason, no caption and no hashtags. The schema
accepts that. Of the picks that are kept, any without a caption goes through the `describe` step that a clip the user
cut uses (`completeCaptions` in `select.ts`), which writes the caption, and the hashtags when there are none, from the
clip's own text. The title and hook stay as the map step wrote them, and the filler reason is dropped
(`normalizeCandidate`). If that call fails, the clip is kept without a caption. The `captions/*` cases of the
`selection` eval cover it (docs/EVALS.md).

## Cold open suggestions

After the pairwise ranking, each pick gets one more prompt (`pipeline/teaser.ts`, docs/specs/cold-open.md): should
the clip open on a short moment from later in it, and which words. The model quotes 4-12 words and gives a reason
from a closed list; `locateQuote` finds the words in the clip's timings (a phrase said twice resolves to the later
one), and `voteTeaser` keeps a span only when a strict majority of the samples want the same moment. The span is
then fitted by `planTeaser` with the picker's rules: 1.2-4.5 s, not in the clip's first 8 s (that is its opening)
and a payoff not on the clip's last word. Anything else is stored as no suggestion with the majority reason
(`opens_strong`, `punchline`, `needs_setup`, `no_peak`), so the editor can say why. A failed call counts as no: a
wrong cold open costs more than a missing one. The project's `coldOpen` setting decides whether a suggestion is
applied (`auto`), only shown (`suggest`) or not made (`off`). The `teaser` eval measures precision, recall, the rate
of cold opens on punchline and needs-setup clips, and span overlap with the label.

## Checkpointed windows

Finding moments is made of *steps* saved in `job_steps` as they finish: one per map window (`map:<i>`), per second look
(`glean:<i>`), per batch of candidates scored (`score:<i>`), plus `scene-cuts`. A retry, a restart or a timeout resumes with the
steps already saved; a project page shows "13 of 43 parts, about 1 h left".

**Keys are content-addressed, not seq-addressed.** A re-analyze with unchanged inputs, model, prompt version and params reuses
the map, glean and score steps; a changed setting misses naturally. The key is the SHA-256 of the unit's content (transcript lines,
candidate texts), the model id, a `*_PROMPT_VERSION` constant and the settings that change the answer (clip lengths, focus,
instructions, samples). So:

- change the model, `AI_MODEL` or `ANALYZE_JUDGE_MODEL`, and only the windows or batches that model answers are asked again;
- change the clip length range, the focus or the instructions and every window is asked again;
- **edit a prompt in `select.ts` and bump its `MAP_PROMPT_VERSION` / `SCORE_PROMPT_VERSION`** (the pairwise prompts are not steps), or old answers to the old text are reused;
- a re-analyze that changes nothing gets the same moments back (map answers are not re-sampled). To force fresh picks, change the
  instructions, or wait out `STEP_RETENTION_DAYS` (default 14, 0 keeps them).

Aborts and timeouts are never skipped: a second look that *fails* (the model answered nonsense) keeps the window's first picks, one
that *times out* ends the attempt and is resumed. Time limits: docs/TROUBLESHOOTING.md, "Long videos on a slow model".

## Why segment boundaries are not enough

Stored `transcripts.segments` are `toSentences(words)` (`transcript.ts`): split at terminal
punctuation, at a 1.2 s gap, or after **28 words**. Most STT models used here return no
punctuation, so the 28-word cap decides, and a boundary lands mid-sentence ("…you're now so |
different that…"). Growing a too-short proposal "to the first segment end that reaches the
minimum" then ends the clip there.

## The rule: a clip ends on a complete thought

A sentence ends after a word when, in order:

1. the word has terminal punctuation (`. ! ? …`);
2. otherwise it is **not a connector** (`CONNECTOR_WORDS` in `packages/shared`: "and", "so", "the",
   "to", "of", "you're", …) and either a pause of at least 0.6 s follows, or the next word starts with
   a capital letter (not "I") after a gap of at least 0.05 s. Capitalised sentence starts are the only
   signal when the STT gives no punctuation; a name right after a word with no gap does not count.

In a punctuated transcript a word with a comma (any clause mark, in any script) never ends a sentence,
however long the pause after it: speakers stop for seconds in the middle of one. In 70 such pauses labelled
from the transcript text, 53 were mid-sentence, and the share was no lower for the longer ones, so no pause
length separates them.

When the clip end is inside a sentence: extend to the next sentence end if it is within +8 s and keeps
the clip under the maximum; otherwise pull back to the previous sentence end if that keeps 70% of the
clip (and the minimum); otherwise do the same search for a pause of 0.6 s after a comma, a clean cut if not
the end of the thought; otherwise leave it and log `clip end left inside a sentence` with the reason. An
edge already in such a pause moves only to an end the transcript marks, not to a pause without punctuation.
The start mirrors it: the nearest sentence start within 3 s (earlier first), else left. A move is logged
at debug as `clip end moved to finish the sentence` with `from`, `to`, `action` and `reason`
(`punctuation`, `pause`, `capital`, `clause` for the pause after a comma).

The clip then gets breathing room (0.25 s before, 0.35 s after, or out to a scene cut within 0.6 s), but
only inside the gap between words: the padding stops 0.05 s short of the next sentence's first word and
the previous sentence's last (`padWithinGaps` in `analyze.ts`). Without that, a fast talker's next words
("If you", "Does that") came along at the end of clips.

Precision over recall: a missed extension leaves the old boundary, a wrong one cuts a thought. Add a
word to `CONNECTOR_WORDS` only when a real clip ended on it.

## Adding a fixture for a bad boundary

1. Find the clip's original boundaries in the `analyze` `candidates` artifact (`proposed`, `snapped`
   per candidate) and the user's corrected ones on the clip row.
2. Export `transcripts.segments`, `words` and `scene_cuts` for a window around it into
   `eval/fixtures/selection/<name>/transcript.json` (keep it under 1 MB) with a `note`, and a case:
   `{ "id", "propose": [start, end], "expectEnd", "tolerance", "windowStart" }`. See
   `lonely-chapter`.
3. `pnpm eval selection --offline`: the case runs the real `snapCandidate` with the words, so it needs
   no model. It fails when the end is inside a sentence or farther than `tolerance` from the user's end.
4. `selection-model` still tests the proposal side (candidates parse, land in the chunk, snap); it does
   not judge boundaries.
