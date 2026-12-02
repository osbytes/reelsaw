---
"@reelsaw/server": patch
---

Fix clips from ranges of a video coming out with picture and sound of different lengths. A render that started
just past certain keyframes decoded the first seconds of picture wrongly, so the picture began late, ran past the
clip's end, and in clips with trimmed pauses drifted ahead of the speech. Renders and the face, speaker and text
scans now start decoding a little earlier, and new range downloads are joined so any keyframe decodes on its own.
Re-render affected clips to fix them.
