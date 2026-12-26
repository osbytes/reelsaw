---
"@reelsaw/server": patch
---

A project that failed because of its video or settings (no speech, no sound, shorter than the shortest clip) now offers New project as the way on, with the link already filled in when other settings could help. Before, the main button was Retry, which failed the same way every time. "Transcription returned no words. Is the audio silent?" now says what the video needs: someone talking. `get_project` and `wait_for_project` give agents the same hint, and `reelsaw status` prints it.
