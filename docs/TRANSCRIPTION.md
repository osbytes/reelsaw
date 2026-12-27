# Transcripts: names, fillers and languages

How Reelsaw gets names right, cuts fillers and repetitions without audible seams, and what each language gets.

Whisper mishears names ("Copia" → "Copious"). Three layers fix that, all optional:

1. **Vocabulary hints** (`TRANSCRIPT_BIAS=true`): proper nouns pulled from the channel name, title, description, tags and chapters, plus anything typed into "Names & terms" on the project form, are passed to the transcriber (`prompt` for OpenAI/Groq/Speaches, `keyterm` for Deepgram, `wordBoost` for AssemblyAI). Biggest win: in our eval it halves WER and lifts entity recall from 64% to 95% at zero cost.
2. **Constrained LLM correction** (`TRANSCRIPT_CORRECTION=true`): transcript spans that sound like a known entity become candidates; the language model confirms each one in context with a confidence score. Only candidates can change, so the model cannot rewrite the transcript, and word timestamps are kept. Candidates are filtered before the model sees them, because a transcriber that heard an ordinary word was usually right: names made of everyday words ("Steam", "Discord", "Product School"), handles with digits ("b3d") and spelled-out letters ("GCMX") still steer the transcriber but never replace words; web addresses and possessives ("blender.org", "Michelle's") are left alone; and a real word, or a name the transcriber already capitalized, is offered only when it sounds the same as the name (Metaphone: "Monica" → "Monicah" yes, "stop" → "Steam", "Rachel" → "Michelle" no). A fix you rejected is not proposed again in your other projects.
3. **Review in the UI**: corrections at or above `TRANSCRIPT_AUTO_FIX_CONFIDENCE` (0.85) are applied automatically and shown as "auto-fixed", unless the words they replace are everyday English (contractions and casual spellings like "don't" or "gonna" included), which always wait for review and are shown only when the model is at least 0.8 sure; the rest appear under the transcript line with the confidence and accept/reject buttons. A wrong fix that repeats ("Brown" → "Brian" every time) is rejected everywhere in the transcript at once with **Reject all** in its popover (⇧R; `allLikeThis` on `review_transcript_flags`). Applying decisions re-renders only the clips whose captions overlap the change.

> **Language:** every stage asks one registry what it can do for the video's language (`apps/server/src/pipeline/language.ts`), read from the language's profile: its script, direction, capitals, whether it puts spaces between words and how it ends a sentence, all from Unicode and CLDR data, plus whether this server's fonts draw its script. Captions join words without spaces in Japanese, Chinese or Thai and break lines by the width of the text, right-to-left scripts are laid out right to left, and hooks use the language's own capitals (Turkish İ) or none (Hindi, Arabic). Clip edges land on the language's own full stops ("।", "。", "؟"); a transcript the STT model returned without punctuation, as most return Hindi, is split on its pauses instead, which the activity feed says, since pauses are a weaker signal than a full stop. The filler/repeat rules, the sound-alike name search and the CTC cut aligner are English-only: for any other language those steps are skipped with a plain-language event ("not available for German yet: it works for English only") instead of running blind; the language-model checks and the whisper-based cut search still work. What a language gets less of shows next to it in the language picker, `list_languages` and `reelsaw languages` before anything renders, in the activity feed when the transcript is in, and as an event when a clip draws characters no font has. The language set in a project's settings (or Project defaults) is sent to the transcription model instead of being detected, and clip titles, hooks, captions and hashtags are written in the video's language.

## Disfluencies

Fillers ("um"), repetitions ("the the") and false starts ("your pay actual pay dates") are detected after transcription (`DISFLUENCY_REMOVAL=true`): a rule pass with near-certain confidence, then a model pass (`DISFLUENCY_LLM=true`) that rewrites each window cleanly and is diffed against the original so it can only ever delete. A model deletion is kept only when every removed word is a filler or is restated within the next few words; repairs land as pending flags for review. Flags appear inline in the transcript (struck through once applied) with the same accept/reject popover (over MCP: `list_transcript_flags`, `review_transcript_flags`, `add_transcript_correction`, `add_transcript_cut`). Captions drop accepted disfluencies, and they are always cut from the audio/video with jump cuts. Long pauses are shortened too (project setting **Pauses**: natural 0.6 s, tight 0.35 s, or keep), detected with Silero VAD on the clip audio. Only quiet gaps count as pauses: a gap of game sound, music or laughter without speech is content and stays, and a clip whose quiet gaps would add up to more than a quarter of it (gameplay, trailers) keeps its timing, with the reason in the clip's Cuts tab. Cut boundaries are not taken from the chunk-level ASR timestamps (they drift by up to a word): every cut is first located by CTC forced alignment (wav2vec2, exact word boundaries at 20 ms from the audio plus the known words, ~0.2 s on CPU) and verified with one transcription of the seam; only if that fails is it re-aligned by transcribing windows around it (`TRANSCRIPT_ALIGN_MODEL`) twice with different offsets (word timings shift with the window), boundaries snap to the quietest 5 ms frame beside the neighbouring words, and a candidate search keeps the first seam that passes verification: both neighbours heard back to back, nothing left between them, and the deleted words gone (or, when the recogniser fills them back in from context, the removed audio on its own is heard as those words). Unverifiable cuts are skipped and listed on the clip. Seams get a 20 ms equal-power crossfade (`acrossfade`) with length-compensated trims so audio and video stay in sync. Substitution repairs between function words ("into between", "a the") are caught by a rule; legitimate compounds ("out of", "up to") are excluded. Doubles that English grammar allows ("had had", "that that") are flagged for review, never cut automatically.

## Eval

Regression evals live in one runner with pluggable suites (<!-- generated:suite-names -->`selection`, `framing`, `asr-loops`, `scenes`, `pauses`, `av-sync`, `alignment`, `speakers`, `overlays`, `cuts`, `transcription`, `disfluency`, `decisions`, `selection-model`, `claims`, `teaser`<!-- /generated -->); fixtures are small and in git, large media is fetched into a gitignored cache, baselines are versioned and a run fails on regressions. See [docs/EVALS.md](EVALS.md), including how to turn a new bug into a case.

```bash
pnpm eval                 # all suites
pnpm eval cuts framing    # some suites
pnpm eval --offline       # skip suites that need models
pnpm eval --update        # accept new numbers as the baseline
```

The transcription suite synthesizes its cases with macOS text-to-speech so the ground truth is exact (`eval/generate-audio.sh`), and reports WER, entity recall and false entity insertions per model × vocabulary bias × LLM correction.

Results on the bundled cases (43 entity mentions, Speaches on CPU, qwen2.5:14b as judge):

| model | vocab bias | LLM correction | WER | entity recall | false insertions |
|---|---|---|---|---|---|
| faster-whisper-small | no | no | 9.0% | 63% | 0 |
| faster-whisper-small | no | yes | 6.6% | 79% | 0 |
| faster-whisper-small | yes | no | 4.3% | 95% | 0 |
| faster-whisper-small | yes | yes | 4.3% | 95% | 0 |
| faster-whisper-medium | yes | no | 3.7% | 95% | 0 |

Takeaway: vocabulary bias is the lever; the model size buys a little WER; the correction pass is the safety net for names the hints did not cover (and the review UI catches the rest).
