---
"@reelsaw/server": patch
---

Library uploads and layer templates are now bounded. An account keeps at most 100 layer templates by default (`MAX_LAYER_TEMPLATES_PER_USER`; removed ones count for the 30 days they can be restored; admins can change it under Settings → System or per user). Videos and animations added to the library can be at most 4096 px on a side. An SVG is read and drawn in a separate process that stops after 10 seconds, so a file that is too complex to draw is refused with a sentence instead of holding up the server.
