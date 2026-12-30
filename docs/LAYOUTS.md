# Framing layouts

One idea runs through the stack layouts: **a stack shows a content region on top and the speaker below.**
A corner webcam over a screen share is the full-frame region; an app screen or title card beside the
speaker is a full-height region on one side. A top strip or an inset are the same thing with other
shapes. The layout decision carries `content: { x1, y1, x2, y2 }` (normalized); the renderer, the
editor preview and the fixtures all read that one region.

How Reelsaw turns a 16:9 (or any) source into 9:16, which layouts it aims to support, how it picks
one, where it is known to fail, and which fixtures guard each case. Line numbers are as of this
writing; search for the function name if they drifted.

## 1. Layouts

| layout | source looks like | 9:16 output | automatic trigger (config) | user override |
|---|---|---|---|---|
| `face` | one speaker, big in frame | full-height 9:16 crop that follows the face (tripod camera: still through sways, one eased move when the face would leave the frame; see "The crop's path" below) | face in at least `LAYOUT_MIN_FACE_RATIO` (0.6) of sampled frames, median face height at least `LAYOUT_MIN_FACE_SIZE` (0.18), not in a corner, no second face, no side panel (`decideLayout`, `layout.ts:92`) | section mode "Follow speaker" (or a project's `reframe: face`): decided shot by shot (split at scene cuts) over everyone in the shot, on whoever is talking (see "Follow speaker, shot by shot" below), never just the left face or the largest one; drag the picture to offset (`offsetX`/`offsetY`), or point at another person (`subjectX`), and the crop stays where you put it, across cuts |
| `split` | two people in one wide shot | two speaker-sized crops, one above the other | a second person in at least 50% of frames: a second face at least 8% tall and at least 0.6 of the main face's height (0.8 when its centre is in the outer 8% of the width), `secondPerson` in `layout.ts`; both seats filled (`seatsFilled`): two faces on one side of the frame are a column of camera tiles beside a photo or a page (`inColumn`: shown whole, `fit`) or a picture beside the speaker's head (one `face` crop); then `speakerPlan` (`speaker.ts`) keeps the split only when both people talk: one talker gets one face crop for the section, clear turns a crop per turn; last, `dropRepeatedPanes` (`layout.ts`) makes a shot of a kept split one face crop on the lead seat when one pane holds both faces anyway (a portrait or print behind the speaker, or two people shoulder to shoulder) | section mode "Two stacked" |
| `stack` | small webcam over a screen share or slides | whole frame on top, zoomed speaker below | median face under `LAYOUT_MIN_FACE_SIZE`, or face centre in a corner (x < 0.22 or > 0.78 and y < 0.3 or > 0.7) (`layout.ts:106`) | section mode "Screen + speaker" |
| `stack` with a webcam tile | the speaker is a picture-in-picture box (Zoom, Teams, Meet, OBS) over the screen or in a flat band beside it | the tile alone below, at its own aspect over a blurred copy of itself; on top the whole frame, or the frame without the tile's flat band | the small / corner rule above, or a face seen too rarely for `face` whose tile stands steady; `probeTiles` + `aggregateTile` (`webcam-tile.ts`): see thresholds below | the tile applies to a forced "Screen + speaker" too (it is the speaker's own bounds, not a content region); a drag on the pane moves the tile's window |
| `stack` with a content region | big speaker on one side, app screen / title card / slide on the other (side-by-side composite) | only the panel on top (own aspect, over a blurred copy of itself), speaker below, cropped from the other side | `detectContentRegion` (`content-region.ts`): see thresholds below | none of its own: forcing "Screen + speaker" gives the plain stack (whole frame on top); forcing "Follow speaker" gives `face` |
| `fit` | no usable face: graphics, b-roll, screencasts, slides | whole frame over a blurred background | face in under `LAYOUT_MIN_FACE_RATIO` of frames and no clearly moving subject; or a text-heavy run (`fitTextHeavy`, `layout.ts:605`) | section mode "Whole frame" |
| `fit` with an inset | a narrower picture in the middle of the frame between flat or blurred bars (pillarboxing): a phone video in a 16:9 edit, a square or 4:3 clip | just the picture: trimmed to exactly 9:16 and filling the frame when its shape is within 12% of 9:16, else fitted at its own aspect over a blurred copy of itself (`fitPane`) | `probeInset` + `insetRuns` (`inset.ts`): see thresholds below; overrides whatever the faces decided inside the run (a face crop would drift onto the bars) | none of its own: "Whole frame" shows the whole frame with the bars; a fixed crop on the section wins; the clip's `layoutSegments` carry `inset`, the editor labels the piece "Inset video" |
| `center` with a subject | no usable face, one thing clearly moving: b-roll of a ship or a car, a product in the hand, a worker at a machine | full-height 9:16 crop on the moving subject: held still when it stays put, else the tripod camera of `face` following it (`focus: "subject"`) | rule 1 below, when `subjectFraming` (`saliency.ts`) finds clear evidence: see thresholds below | none of its own: "Whole frame" shows the frame, "Centre crop" the static centre; drag the picture to offset it; the editor labels the piece "Follow subject" |
| `center` | anything | static centre crop | only when there is no face detector, or a manual mode found no face | section mode "Centre crop" |
| `none` | anything | original aspect, no reframing | manual / legacy only; mixed with other pieces it becomes `fit` | project reframe setting or legacy per-clip override |

Content-region thresholds (`REGION`, `content-region.ts:41`), all general, none tuned to one video:

| signal | threshold |
|---|---|
| speaker | median face height at least 0.20; one dominant face (two faces would already be `split`) |
| text beside the face | text boxes entirely beyond the face edge by at least 0.05 of the width, and none on the other side |
| text extent | at least 0.35 of the height on its own; at least 0.20 when a divider backs it |
| divider | strongest straight vertical edge per frame (mean luma step across all rows): at least 0.30 to back text, at least 0.40 to count alone; must lie within 0.12 of the text's inner bound to back it |
| persistence | the panel is seen in at least 60% of sampled frames, and its edge stays within 0.04 in at least 70% of those |
| size | panel at least 0.22 of the width; clears the speaker's face by 0.02 |
| decision | `stack` with `content { x1, y1, x2, y2 }` (here a full-height strip on one side); reason "app panel / title card / content beside the speaker (right 32%)" |

Webcam-tile thresholds (`TILE`, `webcam-tile.ts`), from the 320x240 frames the face detector decodes:

| signal | threshold |
|---|---|
| candidate edges | per side of the face, the 4 nearest columns (rows) whose mean luma step over the face's rows (columns) is at least 0.16 and 2.5x the typical column in reach (0.45 of the frame), or the frame edge |
| rectangle | encloses the face box with a 10% margin, at least 1.4 face widths / heights, at most 0.6 of the frame on either axis, 1.2 to 2.1 wide:high in source pixels (a landscape camera) |
| edges hold | each quarter of every edge's span steps at least 0.04 and 1.4x the column (row) 3 px outside the rectangle (texture and a flat band both fail), and the row (column) 3 px inside shows a picture (step at least 0.004 in 3 of 4 quarters) |
| frames | a frame without a face is probed around the last face up to 30 s before it, or the next face up to 10 s after it; the tile does not move when the detector blinks |
| per clip | rectangles clustered by position (every edge within 0.04); the cluster seen in at least 60% of the frames with the most frames wins, and a cluster seen in at least 90% as many frames that lies outside it wins over it (a line inside the webcam picture is a rectangle in some frames, the border in all) |
| band | the strip from the tile to the frame edge it is flush with is a flat band when at most 10% of its pixels differ from its median luma by more than 0.08 (a name plate is a few percent), and the rest of the frame is at least 0.4 wide / tall; the top pane is then the frame without the band |
| decision | `stack` with `tile { x1, y1, x2, y2 }` (and `content` = the frame minus the band); reason "… ; webcam tile top-right (x 0.87-1.00, y 0.08-0.22), in a flat band on the right" |

Inset thresholds (`INSET`, `inset.ts`), from the same 320x240 frames:

| signal | threshold |
|---|---|
| edges | a pair of columns mirrored about the centre (within 2 px), the left one between 6% and 42% of the width |
| step | in at least 5 of 6 horizontal bands, at both edges: the vertical detail just inside (mean \|Δluma\| down the columns 2-7 px in) is at least 2x the detail just outside plus 0.4, or the luma jumps by 8+ across an edge whose outside is flat (under 1.5): a person in front of a plain wall has flat sides but no edge from top to bottom |
| sides | the bars' mean detail at most 0.35x the picture's and at most 2.5 (blur measures 0.05-0.4 on 0-255 luma) |
| shape | at most 1.37 wide:high in source pixels (4:3 and narrower); a wider "inset" is a frame with margins |
| per clip | frames grouped by bounds (within 0.015, around the bounds most frames share); members up to 1 s apart, or 3 s with other insets between, form a stretch; kept when at least 2 s long with the inset in 70% of its frames; overlapping stretches: the longer wins. The picture's own cuts do not break a stretch, edges snap to a scene cut within 0.6 s |
| decision | `fit` with `inset { x1, y1, x2, y2 }` (pulled 0.003 in from the bars, trimmed to 9:16 when close); reason "vertical video inside the frame (34–66% of the width), cropped to it" |

Subject thresholds (`SALIENCY`, `saliency.ts`), from the same 320x240 frames, as an 80x60 luma grid:

| signal | threshold |
|---|---|
| camera motion | per sample (0.25 s), the global shift up to 6 x 4 cells (7.5% of the width) that best matches the previous frame is removed first, so a pan does not read as motion and a pan that follows a subject leaves the background still |
| moving cell | luma change over 14 (0-255) and over 3x the frame's median change; stored per frame as the moving share of 40 column bins (`motion`) |
| active frame | 0.6% to 35% of the frame moved (more is a cut, a flash or a whip pan) |
| vote | at least 70% of the frame's motion inside one window 0.85x the crop's width, and that window at least 2.5% moving (a flag fluttering at the frame's edge is not a subject) |
| per shot | at least 2 s of probed frames (a frame whose previous sample lies across a scene cut is skipped); motion in at least 50% of them, and at least 65% of the active frames vote |
| stationary or track | vote centres spread (10th to 90th percentile) at most 0.08: one crop at their median; else the votes drive `tripodTrack` (lookahead dead zone, eased moves, hard cut at a scene cut) |
| text | text whose centre lies between 10% and 90% of the height, cut by the crop's edge or left outside the crop as 3+ lines (a post or caption card beside an embedded video), in over 25% of the frames that show text: the shot stays whole |
| source | a 9:16 crop that keeps 90% of the width or more (a vertical source): nothing to follow |
| decision | `center` with `focus: "subject"` and the track; reason "no face detected; crop on the moving subject at 81% (100% of active frames)" or "… crop follows the moving subject …" |

Where the user can override: project setting `reframe` (`reframeModeSchema`, `packages/shared/src/index.ts:50`),
per-clip layout sections and offset (`layoutSectionSchema`, same file line 109; `coverTimeline`,
`layout.ts:418`), the editor's section mode select and drag-to-offset, and the MCP `layoutOverride` /
`layoutSections` fields. A section in any mode but Auto is "manual": automatic post-passes leave it alone.
Each pane of a section has its own adjustment: `offsetX` / `offsetY` for the top (or only) pane,
`offsetX2` / `offsetY2` for the bottom of a split, and `subjectX` / `subjectX2` to follow the person at that
x (a fixed crop there when no face is found). A fixed crop goes further: `crop` / `crop2` make the pane show
exactly that part of the source (`contentRegionSchema`, fractions of the source; at least 5% wide and tall)
and `contentCrop` fixes what a stack shows on top. A crop replaces the pane's offset, subject and webcam tile;
a crop shaped like the pane fills it, any other shape is fitted at its own aspect over a blurred copy
(`fitPane`, `render.ts`, the same chain as a webcam tile). The editor sets them from the picture's right-click
menu (Set crop…: a box over the whole source frame to drag, resize or draw, starting at the automatic window, with
the numbers beside it; afterwards a drag on the pane moves the fixed crop), the timeline's section menu
and the section's Crop… button. See [specs/editor-tracks.md](specs/editor-tracks.md).

The same fields exist once per project: `settings.reframe` (the mode) and `settings.reframeAdjust` (the nudge,
subject or crop). `coverTimeline` gives them to every stretch of a clip no section of its own claims, and the
editor shows a clip without sections as that one section. "Use for all N clips…" on the Framing tab
(`projects.applyFraming`, `apply_framing`, `reelsaw apply-framing`) copies one section there, clears the other
clips' own sections and re-renders them: the way to frame a slide deck with a webcam tile once for the whole
video. Editing the timeline of such a clip stores the clip's own sections again; "Use the project framing" takes
them back.

## Output shapes

Style `shape` (`shape.ts` in `packages/shared`): `9:16` (default, 1080x1920), `4:5` (1080x1350), `1:1` (1080x1080) or
`16:9` (1920x1080), on the project or the clip. Every automatic decision above is still made as for 9:16; the
renderer (`layoutFilter` with `geo.out`) and the editor preview (`Framing.out`) draw it at the frame's size:

| layout | 4:5 and 1:1 | 16:9 |
|---|---|---|
| `face` / `center` | a full-height window of the frame's shape (`frameCrop`) | the same; for a 16:9 source that window is the whole source |
| `fit` (and an inset) | the whole frame over a blur; a 9:16 inset is fitted over a blur too, it no longer fills | the same; a 16:9 source fills it |
| `split` | two panes stacked, each the frame's width by half its height (1080x675, 1080x540) | the whole frame (`layoutForShape`): a landscape frame has no room for two stacked panes, and a wide two-person shot already holds both people |
| `stack` | the content (or whole frame) on top at the frame's width, the speaker below; the seam moves with it (`layoutSeamY` with the frame) | the whole frame, as split |
| `none` | the source's own aspect, as before | the same |

A hook at its default place moves down when it would cover a face (`hookYAt` in `packages/shared/src/hook-place.ts`, used by the
render and the editor preview): the default, 0.16 down the frame, is where a split's upper speaker always has their eyes.

Captions, the hook and text layers keep their positions as fractions of the frame; font sizes, outlines and the
watermark are pixels of the short side (`frameScale`), so text reads the same size on every shape. The platform
safe zones (TikTok, Shorts, Reels) are 9:16 overlays and are hidden for other shapes. Intro and outro files are
normalised once per frame size. A section forced to Split or Screen + speaker in a 16:9 clip shows the whole frame;
its reason says so ("…; whole frame at 16:9").

## Punch-in zooms

Style `punchIn` (off by default) with `punchInScale` (1.05-1.3x, default 1.12x), on the project or the clip like
any style field. The plan is one function, `planPunchIns` in `packages/shared/src/punch-in.ts`; the renderer writes
the same curve as an ffmpeg expression (`punchInExpr`, `render.ts`) and the editor preview scales its canvas by it, so
both zoom on the same words at the same moments.

| rule | value |
|---|---|
| words | the clip's `emphasis` words, matched like caption emphasis (`emphasisKey`), each zoomed once, at its first occurrence that fits |
| shape | ease in 0.18 s starting 0.1 s before the word, hold to 0.35 s after it ends (a word counts as at least 0.3 s), ease out 0.4 s (smoothstep both ways) |
| spacing | at least 2.5 s from the end of one zoom to the start of the next |
| where | a `face` or `center` piece, or a fixed crop or inset within 3% of the frame's shape (`punchInAnchor`); never `split`, `stack`, `fit` over a blur or `none` |
| breaks | a zoom that would contain a scene cut, a jump cut (disfluency or pause) or a change of section or layout is dropped, not shortened |
| anchor | horizontally the middle; vertically the face's height in a `face` crop, kept between 0.3 and 0.6, else the middle |

In ffmpeg the framed piece is split, a copy is scaled up per frame (`scale=…:eval=frame`) and laid over the
original about the anchor (`overlay` takes a frame size that changes per frame; a `crop` after `scale` would not).
Captions, layers and the watermark are drawn afterwards and do not zoom. The render logs the plan at debug
(`punch-ins planned`) and keeps it in the clip's diagnostics (`punchIns`, source seconds), which `get_clip`
returns as `punchIns.lastRender` and `reelsaw clip` prints. The editor knows the scene cuts, sections, accepted
cuts and the pauses the last render shortened, so its preview drops the same zooms; caption words are force-aligned
in the render only, so a zoom can start up to about a tenth of a second apart.

## 2. How the decision is made

**Sampling** (all in `renderClip`, `render.ts`). One ffmpeg pass decodes the clip at 4 fps into two
rasters per frame (`sampleFaces`, `layout.ts`): the source's own shape at about 640x360 pixels
(`faceRaster`, 360x640 for a 9:16 source) for the YuNet face detector (`vision/faces.ts`, MIT, five
landmarks per face), and 320x240 for the frame probes. A tracker (`vision/tracker.ts`) gives every
box the id of the face it belongs to across frames: boxes are matched to each track's predicted box
(constant velocity) by overlap, with a gate strict enough that a cut to another person, or a jump no
face makes in a quarter second, starts a new track. The 320x240 frames feed a per-frame vertical-divider probe
(`probeDivider`, `content-region.ts`) and the webcam-tile probe around the largest face
(`probeTiles`, `webcam-tile.ts`; a frame without a face is probed around the last or next face seen). The same frames give the motion probe (`motionProber`, `saliency.ts`: what changed since the previous sample with the camera's shift removed), read only by rule 1 for shots without a usable face. One more pass at 2 fps, 640x352, runs the PP-OCR text detector
(`sampleClipText`, `overlays.ts:335`); its boxes are attached to the nearest face sample
(`attachText`) and are the only text input the layout reads. Scene cuts (`scenes.ts`, adaptive
threshold) are detected once per project before clip selection (`ensureSceneCuts`, `analyze.ts`) and
kept on the transcript (a saved `scene-cuts` step the scenes refine step shares; a failed decode throws and retries rather than storing "no cuts"); a project from before that, or an imported report, has none, and the render
detects them on the clip itself (`media.detectScenes` with the clip's range, one 320 px decode), so the
layout always has the edits. The `layout resolved` log line says how many and from
where (`sceneCuts: { n, from: "project" | "clip" }`). Active-speaker detection (`speaker.ts`) runs only on `split` segments of 3 s or more. It uses
LR-ASD (`vision/asd.ts`, `ASD_MODEL`): faces detected at 12.5 fps on the 480 px decode and matched to
the two seats (a box under half the height of the frame's largest face is a passer-by, not a seat), each
seat's box median-smoothed over ±0.25 s and widened 1.35× (YuNet boxes are tighter than the S3FD boxes
the model was trained on), 112×112 grayscale crops at 25 fps scored against the segment's
MFCCs (`audio/mfcc.ts`), a speaking logit per frame. During speech the face that clearly speaks leads
(logit above 0 and 1 above the other); when only one face is visible, its logit decides between it and
the other seat, which is how an off-camera interviewer is attributed. A leader takes the turn after
0.6 s and runs under 2.5 s fold into their neighbours. Without the model (`ASD_MODEL=false`, files
missing, or a failure on the segment, logged) the older heuristic runs: 10 fps mouth motion correlated
with the audio envelope, with the same turn rules. The `active speaker detection` log line names the
`method`. What the section becomes is `speakerPlan`, from each seat's `talk` share (the speech frames it
clearly led): **one talker** (`solo`) when one seat led at least 0.2 of the speech frames and at least 4×
the other (`SOLO_EVIDENCE`, `SOLO_LEAD`): one face crop on them for the whole section, however sparse
their leads, so a second face that never speaks (a band member behind a stand-up, a listener) does not
keep a split. In real conversations on the speakers eval the main speaker led at most 2.2× the other; a
bystander, 4.8× and more. **Turns** when the turn confidence (share of speech frames with a clear
leader) is at least 0.5: a face crop per turn, or one crop if the turns never change. Otherwise the
model's reading is ambiguous, and the synchrony heuristic runs as a second opinion (`check` in the log
line): its one-talker call is taken only for the seat the model also favours (a Kill Tony stage shot: the
model gave the drummer behind the comic 0.16 of the speech frames and the comic 0.23; the heuristic
0.13 and 0.62). Anything else keeps the **split**, its reason saying why.
A third face about as large as the speakers' makes the result "unsure" (keep the split);
printed faces do not count: `dropStaticFaces` finds boxes that never move, and of those the ones whose
thumbnail still changes over a second (a still person blinks and breathes; a poster does not) are kept.
Faces printed on clothes are never matched to a seat (`withoutPrints`, below).
Cost: about one second of CPU per second of split footage.

**Faces that are not people** (`liveFaces`, `layout.ts`), before any rule reads the samples, in the render,
the evals and the CLI alike. Two kinds of picture are dropped from every frame, so they never get a pane,
never become the crop target and never count toward the number of people that picks the layout:
- *on the wall* (`dropStaticFaces`): boxes grouped by centre across the clip whose centre stays within
  0.0025 of the frame and whose height does too, or, when YuNet's five landmarks hold still inside the box
  (`landmarkSpread` under 0.007 of the box), whose height wobbles under 3%. A painting at a low detector
  score wobbles by ~1.5% of its height while its eyes and mouth stay put (spread 0.004); a person sitting
  still moves theirs (0.011 for a 0.10 face in a wide shot, 0.026-0.06 in a close-up). Seen for 2 s of the
  clip, or 1 s when the landmarks are still (a painting in two 1 s cutaways). A track whose centre does vary is
  still a picture when most of it lies in 5 s windows with a landmark spread under 0.005 and a steady height
  (`rigidBoxes`): portraits in two cameras joined into one track across the cuts, or a camera move. The stillest
  5 s of a live face in the framing fixtures measure 0.0076.
- *on clothes* (`dropPrintedFaces`, `onTorso`): a box whose centre is 1-3 face heights below a bigger face,
  within 1.25 of that face's widths across, and at most 0.85 of its height: a shirt printed with faces, a
  badge photo. A face track that is on a torso in at least half of the frames it shares with a bigger face is
  dropped in every frame (it is a print in the frames where the wearer's face was missed too). Active speaker
  detection drops them per frame (`withoutPrints`) before matching faces to seats. On the Bad Friends merch
  shirts the prints are 0.35-0.7 of the wearer's face height, 1.9-2.2 heights under it, within 0.8 widths
  across. A real person that close under a face is in front of it, so nearer the camera and bigger.
The render logs both (`ignoring static faces`, `ignoring faces printed on clothes`).

**Follow speaker, shot by shot.** A section forced to "Follow speaker" (or a project's `reframe: face`)
is cut at its scene cuts (`shotSpans`; a shot under 1.5 s folds into the one before) and each shot is
framed on its own, so a close-up's people are never paired with the wide shot's. The people of a shot
are its seats (`shotSeats`): each face track (a track that ends and one that starts where it was are one
person) seen in at least 25% of the shot's samples and at least half the biggest one's height, up to four,
lead seat first (`seatWeight`: size × nearness to the centre × not high in the frame, over the samples).
The crop starts on the lead seat; with three people about the same size it stays on one of them instead of
following the largest face of each frame, which flips between them. Active speaker detection then reads
every shot of 1 s or more over all its seats (the model or the heuristic as above, the seats matched by where
each face is at that moment, so a comic who paces stays their seat), and `followTalker` decides, in order:

1. the talker detection names (`speakerPlan`): one person, or clear turns; a turn needs 1.5 s of clear
   lead to take the crop (`FACE_SWITCH_SEC`, against 0.6 s for a split: a laugh or a heckle is not a
   turn), and within a shot the crop eases from one person to the next over 0.6 s (`talkerTrack`,
   smoothstep) instead of jumping. Between shots it cuts with the edit.
2. unsure (no clear leads, a mic in front of the mouth): the person talking in the nearest decided shot
   before or after, found by their looks: a 4×4×4 colour histogram of the torso under each face
   (clothes keep their colours across a show's cameras), at least 0.55 alike and 0.1 more alike than
   anyone else in the shot.
3. still unsure: the lead seat when it outweighs the next by 2× (one person at the mic, the rest small or
   behind), else the whole shot (`fit`), steady, rather than a crop on whoever sits nearest the centre.
   A lone face that leads under 5% of the speech while speech fills at least 30% of the shot is listening
   (a reaction shot), so it is shown whole too.

Without voice activity detection a shot keeps its lead seat. A crop the user pointed (`subjectX`) or nudged
is not read: it follows that person through the whole section. The `active speaker detection (follow
speaker shot)` log line gives each shot's seats and reading; the section's reason says which rule chose.
Cost: about one second of CPU per second of followed footage.

Track ids are used where identity matters: `assignPair` keeps each split speaker on the face it had
last frame (a spurious box is a track of its own, and a box picked by position while the speaker's
face blinks out fills that frame only), falling back to x continuity when that face is not seen; the
tripod (`trackBreaks`) never treats a step within one track as a cut.

**The crop's path (tripod camera).** Whatever the layout picked, a face crop, a split or stack pane and a
subject crop move along `tripodTrack`: a camera on a heavy tripod with a lookahead dead zone, so a head or
body sway does not pan the crop.

- The window is what the frame will show (`cropView`): the full-height 9:16 crop, 0.316 of a 16:9 source's
  width (0.42 of a 4:3, all of a vertical one), or a split / stack pane sized to the face as `speakerCrop`
  sizes it (3.2 face heights tall, 9:8 or 9:12 wide). Wider frames (1:1, 4:5) show more than that.
- The camera holds still while the whole face box stays inside the window less a 10% margin on each side
  (`TRIPOD.margin`). A face too wide for that (a tight close-up) may still wander 12% of the window either way
  (`TRIPOD.minRoom`). There is no slow creep back to the centre.
- When the face (3-sample average) is about to leave that zone, the camera reads the next 2 s
  (`TRIPOD.lookahead`) and picks one position that keeps the face inside it for as long as a single position
  can, at the median of where the face is over that time, and makes one smoothstep move there: 0.8-1.6 s at
  0.25 source widths a second on average (`TRIPOD.panSpeed`, `minMove`, `maxMove`), started half its length
  before the face would cross the margin. No new move starts before it ends, so a sway that does reach the edge
  is one move over and, when the person comes back, one move back, not a series of small corrections.
- Someone walking across the stage outruns that pace. When the usual move would let the face out of the window,
  during the move or just after it, the camera takes the move that loses the face for the fewest samples instead
  (`chaseMove`): it may start as soon as the last one ends, take 0.4 s (`TRIPOD.chaseMove`), average 0.4 source
  widths a second (`TRIPOD.chaseSpeed`) and aim further along the walk. Between equals the slowest wins. A move
  that keeps the face in the window is never changed, so sways are unaffected.
- At a scene cut, or a face that steps more than 0.15 of the width between two samples with a different face
  track (a cut the detector missed, `trackBreaks`), it cuts: each stretch is planned on its own and starts at
  the position its first lookahead picks. A move that would run past a cut stops at it.
- Who the crop is on (talker, lead seat, a split's two people) is decided before this; `talkerTrack` still
  eases between people over 0.6 s and holds each person's own tripod path in between.

On the clips of the 2026-12 report (framing `track-sway-*`): a podcast close-up went from 27 moves a minute
(1.3 window widths of sliding) to none; a comic rocking at the mic from continuous motion (13.8 window widths a
minute) to 3 moves a minute (0.09 widths), with the face inside the window in every frame.

**Order of rules in `decideLayout`** (first match wins):

1. face in fewer than `LAYOUT_MIN_FACE_RATIO` of frames: `fit`, or `center` following the moving subject when `subjectFraming` finds one (thresholds above); a steady webcam tile still makes it a `stack` (rule 4)
2. three or more people (boxes over the second-face floor, at least 60% of the second face's height,
   not overlapping each other horizontally) in at least 50% of frames: `fit` (a couch, a panel: a 9:16
   crop cannot hold them and a split would show two of them; AutoFlip pads in the same situation)
3. a second person (`secondPerson`: a face at least 8% tall and at least 0.6 of the main face's height, 0.8 when cut off at a side edge) in at least 50% of frames: `split`; a smaller face is a bystander (an audience, a band behind a stand-up) and does not count
4. face under `LAYOUT_MIN_FACE_SIZE`, or parked in a corner: `stack` (whole frame on top, or the webcam tile and the frame without its band when `aggregateTile` finds one). Rule 1 defers to this when the face is rare but its tile stands steady.
5. big face with a content region (`detectContentRegion`): `stack` with `panel`
6. otherwise `face`

**Segmenting** (`segmentLayouts`, `layout.ts`): each sample is `crowd`, `split`, `face` or `none`;
states are smoothed over 2 samples either side within the same shot (split holds across a missed
second face for 3 s, never across a cut and never over a crowd), boundaries snap to a scene cut
within 1 s, and pieces under 2.5 s fold into a neighbour unless a detected cut bounds them: a shot
change is a real edge, so a piece between cuts may be as short as `MIN_SHOT_SEC` (0.5 s; the cut detector merges cuts closer than that). Television
cuts every 3-4 s on average with many 1-2 s shots, and a multi-camera talk show alternating a
close-up with a wide shot every 2 s must change layout at every edit (AutoFlip likewise decides per
scene and resets at each shot boundary). Each piece runs `decideLayout` on its own samples, and
neighbours with the same layout (and panel side) merge. Then hysteresis across shots (`settleLayouts`):
a segment under `MIN_LAYOUT_SEC` (2 s), or one under `BLIP_SEC` (3 s) between two segments of one other
layout, takes a neighbour's layout when that layout can show the shot (`canShow`: the whole frame shows
anything; a face crop shows the lead person of a two-shot or a small-face stack; the whole frame over the
face shows a close-up or a two-shot; nothing else), framed on the shot's own faces (`forcedDecision`, its
reason "`<layout>` held through a 1.5s shot (...)"). Shortest first; the neighbour that matches the other
side too wins, then the longer one. A shot no neighbour can show keeps its layout (a close-up between two
splits is not split). So the layout changes at a cut between shots that last, within a shot only on a
sustained change in the faces (the 2.5 s rule above), and between talkers only on active speaker
detection's turns: a multi-camera podcast cutting every 1-3 s between a host's close-up, the guests' couch
and a wide shot went from 13 pieces in 30 s (fit, split, stack, face every second or two) to 3. Last, `insetRuns` stretches replace whatever
was decided inside them with `fit` showing the inset (`overrideRuns`, the same folding rule as
`fitTextHeavy` below).
Content regions are segmented separately (`contentRuns`, `content-runs.ts`): runs of frames that voted for a
panel (holes up to 0.75 s closed; gaps up to 4 s bridged when the divider stays at the same x),
trimmed to the last voting frame plus one sample and snapped to a scene cut within 0.25 s. A run that shows the
panel in under 60% of its frames is still a stack when text backs it (the scan lost the title for a while); one
with only a divider is not, since an edge is measured in every frame (the side of a flag or a shelf in the room
is now and then strong enough to count alone). A run under
2.5 s, or with the speaker in under 60% of its frames, is dropped. A panel stack only exists inside a
run, so a short tail or lead-in next to a panel is the plain face crop, never folded into the stack.
A short one-face stretch beside a split that is one of its speakers is held as split. A whole-frame
stack (rule 4, no webcam tile or content region) beside a face crop of the same person (crop within
0.1 of the width at the shared edge, face size within 40%) with no scene cut between them folds into
that face crop (`holdFaceThroughStacks`): the speaker stepped back or the detector measured them a
little smaller, and the layout should not flip for a few seconds. It runs again after active-speaker
detection, which can turn the split beside such a stack into a face crop.

**Post-passes** (`render.ts`): active-speaker expansion of splits (`speakerPlan`, `followSpeakers`), then `holdFaceThroughStacks` again; `fitTextHeavy` turns auto
segments into `fit` where text fills the frame (a slide, or paragraphs of 4+ lines over at least 8% of
the screen: `textFillsFrame`; less is lettering in the room, a sign or book spines) for at least 2 s,
snapped to scene cuts, but never over a segment that has a content region (its text is why the frame
looks text-heavy) or a webcam tile (the screen is already whole above the speaker); only the sliver under 1.5 s left of a segment after a run folds into that run, a
segment no run touches is kept however short (a one-shot piece between two cuts); a clip with several
pieces becomes 9:16 throughout. `tripodTrack` smooths the face
path: dead zone 0.025, capped pan speed. **Tripod.** The camera never pans across a break: a scene
cut, or a face that jumps more than 0.15 of the width between consecutive samples and stays there for
the next two (a cut the detector missed; a one-frame flip to another box is not a break). Each stretch
between breaks is smoothed on its own, so no average straddles the cut, and the camera jumps to the
median of the new stretch's first half second as a hard step (two crop-expression points 3 ms apart),
not a lerp between two samples. A segment's track is re-based to its own clock and holds its first
position back to t=0. Segments are joined by a plain concat (no wipe or fade) unless the user adds a
transition, and ffmpeg's `crop` clamps x/y to the frame, so a crop never shows black.

**Logged** at `trace` per sample (`content vote`: text beside the face per side, text span, divider x and
strength, face centre and height, the vote and its side) and at `debug` once per render (`content runs`:
frames, voting frames, text frames attached, each candidate run with its votes and why it was dropped,
and the decision made for each kept run). `reelsaw faces <clipId> <range> --votes` prints the same from
the CLI. **Logged at debug** (`layout per section`, `render.ts:310`): per section the layout, manual flag,
reason, average faces per frame, and for face / panel decisions the content-region signals (share of
frames, side, evidence, text beside per side, text extent, divider x and share, or why it was
rejected). At info, `layout resolved` carries the per-piece summary and the first reason. The
decision is stored per clip (`layoutSegments`, with `content`) and shown in the editor
("Stack · content right 32%").

## 3. Known caveats

- Two faces close together or overlapping read as one wide face, or as a spurious second box; the
  second-face minimum of 8% height and the pair assignment keep most, not all, of it out.
- Profile, turned-away or looking-down faces drop out more often than frontal ones (YuNet keeps more
  profiles than UltraFace did); under 60% of frames becomes `fit`.
- Glasses glare, backlight and heavy compression lower detection; the 5-sample smoothing hides short
  gaps, not long ones.
- Faces under about 10 px tall in the 640x360 detector raster (a webcam tile under ~1/36 of a 1080p frame's height) are missed; the shot is still a `stack` when the webcam's tile is found around the few faces seen, else it becomes `fit`.
- Two faces that cross each other within a quarter second can swap track ids; `assignPair` then follows the id, so a split may swap its two panes for that stretch.
- A webcam tile needs straight edges on all four sides (or the frame edge) and a landscape shape: a circular or portrait webcam, a tile with a rounded or shadowed border, or one whose border is lost against a dark panel in part of its span (a dark room beside a dark editor still measures ~1.5x) gets the face-sized crop as before. A thin flat margin under ~3 px at 320 wide between the tile and a strong edge counts as part of the tile. The tile is one rectangle per clip segment: a webcam that moves or resizes mid-segment is not followed.
- A presenter who switches sides mid-clip is handled by the tripod snap at scene cuts only; without a
  cut the crop pans at the capped speed.
- Three or more people of comparable size are shown whole (`fit`); a third person much smaller than
  the two main faces (under 60% of the second face's height) is ignored and the two largest get crops.
- Speaker swaps faster than the 2.5 s minimum shot are smoothed away, so a quick back-and-forth stays
  on one speaker or the split.
- A two-shot under 2 s (3 s between two close-ups) is shown as a face crop on its lead person (larger and
  nearer the centre), not on whoever talks: active speaker detection runs on splits of 3 s or more only.
  A 1 s close-up between two-shots or crowd shots keeps its own crop (a split or crop cannot show the other).
- A face printed on clothes is recognised only under its wearer's visible face: a print on someone whose face
  is out of frame or never detected, a face on a screen or a photo held up to the camera, and a person sitting
  directly in front of and lower than a bigger face (a child on a lap, nearer the camera but smaller) are not
  told apart by position alone. A picture on the wall that the camera pans or zooms past moves, so it counts.
- A bystander as big as the talker (a drummer right behind a stand-up) is told apart only by not
  talking: the faces alone plan a split, and the section becomes the talker's face crop only once
  active-speaker detection has run (sections of 3 s or more). Neither model judges depth or which
  person is in the foreground.
- Panels that animate (scrolling feeds, video) are fine for the divider but make text detection
  flaky; in the app-screen fixture text was found in only some frames and the divider carried the rest.
- Text on both sides of the speaker, or text under the face (lower thirds, burned-in captions), is
  deliberately not a panel.
- Burned-in captions inside the speaker crop band: crops avoid bands present for 50%+ of the clip,
  but a panel crop does not look at them.
- Dark or low-contrast title cards where text detection fails still pass on the divider alone only
  when the edge is strong (0.40+); a card nearly the colour of the room is missed (stays `face`).
- Panel narrower than 0.22 of the width stays `face`; a panel not spanning the full height is cropped
  as if it did (the crop is always full height).
- The divider probe takes the single strongest vertical edge per frame at 320 px width, so a panel
  edge weaker than a window frame or door in the room is not seen, and edge position is good to about
  1% of the width (both crops keep 1.2% clear of it).
- Ordinary pieces under 2.5 s fold into the safe neighbour; a panel never outlives the panel: a 1 s
  face tail after a title card stays a face crop, and a panel that appears under 2.5 s before the end
  never becomes a stack.
- A gap of up to 4 s inside a panel (OCR loses the title, divider soft) is held only while the divider
  stays within 0.03 of the panel edge in 60% of the gap frames; a longer gap, or one without the
  divider, splits the stack.
- The reason text "app panel" vs "title card" is a guess from the number of text lines (5+ is an app).
- 4:3 and vertical sources: the full-height crop is narrower than the source, so `face` barely moves;
  nothing special is done for vertical input, and content-region detection assumes a landscape composite.
- Pillarboxed pictures (black or blurred bars either side) are cropped to the picture (`fit` with an
  inset). Not handled: letterboxing (bars above and below), a picture placed off centre, and a picture so
  dark the bars cannot be told from it (a phone in a pocket shows whole). The face-size thresholds of a
  shot the inset does not cover are still measured against the full frame.
- Screen recordings with only a cursor have no face: `fit` (the cursor is too small to vote, and the text the crop would cut keeps the shot whole).
- The subject crop needs motion: a product standing on a table, a still landscape or a photo stays `fit`. Two model-based fallbacks were measured and not shipped (2026-11-22, per shot on faceless shots a render showed whole: a product unboxing reel, a car commercial, the VOA package and the cooking demo of the fixtures). YOLOX-nano (COCO detector, 3.6 MB) framed a subject in 2 of 42 product and car shots, added no correct crop on the other footage, picked a parked carrier over the moving submarine in the fleet shot, and took 250-500 ms a frame. U2-Netp (salient-object segmentation, 4.6 MB) found the product in about 4 of 23 product shots (3 of them dead centre, where a centre crop does as well), but also highlighted a recipe card's nutrition box, a wide dockside carrier and factory machinery, at 600-950 ms a frame. Neither pays for its cost at the precision this layout needs; a better candidate is a cheaper heuristic for one object on a plain backdrop, or a model that is both faster and trained on video framing. Motion that is everywhere (a crowd, water, foliage, a football pitch, 3D gameplay whose camera turns rather than slides) stays `fit` too, and so does a subject wider than about 27% of a 16:9 frame (a whole ship side on).
- The camera's shift is one translation per frame: a zoom, a rotation or parallax leaves residual motion over the whole frame, so such shots stay `fit` rather than follow the wrong thing.
- The subject is what moves, not what matters: a hand gesturing beside a still product is followed, a person walking past behind it is too.
- Captions default to 72% of the height, over the speaker half of a panel stack; moved to the top they
  would sit on the panel.
- Forced "Screen + speaker" on a side-panel shot gives the plain stack (the panel is not applied to
  manual modes), so the user can always get the old behaviour.

## 4. Eval coverage

The framing suite (`pnpm eval framing`, suite code `apps/server/src/eval/suites/framing.ts`) runs on
committed samples (faces, plus text boxes and divider for `panel` cases), so it needs no media or model.

| layout / caveat | fixture in `eval/fixtures/framing/` |
|---|---|
| `face`: the crop path keeps the face inside the 9:16 window and its margin, no fast pans, no creep after small head movements (`cropMotion`: moves and window widths a minute) | `track-closeup-settle`, `track-4x3-interview`, `track-recentre-after-card` |
| `face`: a podcast guest's head and body sways and a comic rocking at the mic do not move the crop; an excursion is one eased move | `track-sway-podcast-closeup`, `track-sway-standup-mic` (`minInView`, `minInMargin`, `maxMovesPerMin`, `maxPanPerMin`; unit tests in `apps/server/test/tripod.test.ts`) |
| `face`: someone walking or stepping quickly across the frame stays inside the 9:16 window | `track-walk-standup-mic`, `track-walk-turnaround`, `track-walk-excursion` (`minInView`; unit tests in `apps/server/test/tripod.test.ts`) |
| `split`: wide two-speaker shot, speakers at the edges, caption band kept out | `split-wide-two-speakers` |
| `split`: spurious box beside a speaker must not swap crops | `split-spurious-box-beside-speaker` |
| `stack` with panel, right (app screen, panel appears mid-range) | `panel-right-app-screen` |
| `stack` with panel, left (title card, appears and goes away) | `panel-left-title-card` |
| panel held through a short gap in the evidence; full-screen table with no face is `fit` | `panel-left-hold-through-gap` |
| panel ends 1-3 s before the clip: the tail stays `face` | `panel-left-card-ends-before-clip`, `panel-left-card-ends-before-clip-2` |
| `stack` with a webcam tile in a flat band (Zoom webinar, face seen in 3% of frames) | `tile-webinar-black-band` |
| `stack` with a corner webcam tile over a screencast, no band | `tile-screencast-corner-webcam`, `shots-screencast-corner-webcam` (the tile check; the case still fails on the split, see below) |
| `fit` with an inset: a 9:16 and a square phone clip between blurred bars, cut with a full-frame presenter | `shots-phone-inset-blur-bars` (negatives: every other shots / tile case's source shows no inset; `apps/server/test/inset.test.ts`) |
| `center` following the subject: no-face b-roll (a speedboat's wake, a worker on a lift; a worker at a machine, which fails since YuNet boxes the profile face and the small-face rule stacks it) beside interviews, a chart animation and diffuse shots that stay `fit`; hands husking corn beside a recipe card that stays `fit` | `shots-no-face-broll-subject`, `shots-no-face-hands-product` |
| `fit`: no face, nothing clearly moving (graphics, landscapes, crowds) | the `fit` windows of `shots-no-face-broll-subject`; `shots-pov-hands-no-face` (fit or centre); a tweet card with an embedded video (`shots-couch-multicam-guest-story`, 0-12 s: the post's text keeps it from a subject crop, though since YuNet the face in its video makes it a corner stack); unit tests (`apps/server/test/saliency.test.ts`) |
| printed faces (shirts printed with the hosts' faces, a painting on the wall) never framed; layout churn on a multi-camera podcast (segments a minute, shortest piece); real two-shots still split | `shots-multicam-printed-shirts`, `shots-multicam-guest-cutaways`, `shots-multicam-guest-two-shots` (`printed`, `maxSegmentsPerMin`, `minSegmentSec`; unit tests in `apps/server/test/live-faces-settle.test.ts`) |
| `fit`: text-heavy run over a speaker | no fixture yet |
| negatives: lower-third text, text on both sides, room edges, narrow panel | unit tests only (`apps/server/test/side-panel.test.ts`); no real-footage fixture yet |
| two faces close together, profile faces, glare, tiny webcam | no fixture yet |
| presenter switching sides mid-clip, more than two speakers, fast swaps | no fixture yet |
| dark title card without text detection, panel under the width threshold | no fixture yet |
| letterboxed source, 4:3 / vertical source | no fixture yet |
| active-speaker following (needs audio) | covered by `speakers` suite, not framing |

Adding a case from a bad clip: read what was decided with `docker compose exec app reelsaw clip <clipId>`
(layout segments and reasons) and, with `reelsaw log-level render=debug --for 15m` and a re-render, the
`layout per section` line. Extract frames at the interesting moments
(`ffmpeg -ss T -i source.mp4 -frames:v 1 -vf scale=960:-2 tT.jpg`), find the exact range, then add
`eval/fixtures/framing/<name>/case.json` with a media source (`id`, `url`, `localPath`, `start`, `end`),
the range inside it, `srcW`/`srcH` and an `expect` block (`layout`, `content`, `segments`, offsets).
Run `pnpm eval framing`: the case must fail first, and it generates `samples.json` on the first run
(commit it). Fix the rule, rerun, then `--update` the baseline. Details and what stays out of git:
[EVALS.md](EVALS.md#adding-a-case-when-a-bug-shows-up).

## 5. Principles that apply

- Precision over recall: a wrong automatic reframe is worse than a missed one, so any doubt keeps the
  simpler layout (`face`, or `fit`) and the user can force the rest.
- Every framing fix ships with a fixture, and the rule that fixes it is general, not tuned to one video.
  See [PRINCIPLES.md](PRINCIPLES.md#quality).
