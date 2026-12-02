---
"@reelsaw/server": patch
---

Clips from a project with ranges (`ranges`, or `rangesFrom: { mostReplayed }`) no longer play their picture about a second behind their sound. When the first range did not start the video, the joined source took its frame rate from the black filler before it (one frame a second), and the image's ffmpeg then rendered a clip cut in several layout segments with its video late. The filler now matches the downloaded ranges' frame rate, and every render conforms the source to the clip's frame rate before cutting it, whatever rate a source states. Clips already rendered from such a project are fixed by rendering them again (Re-render, `rerender_clips`); their source does not need downloading again.
