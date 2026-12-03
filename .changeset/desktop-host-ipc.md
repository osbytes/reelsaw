---
"@reelsaw/server": patch
---

`HOST` sets the address the server binds (`127.0.0.1` keeps it to the machine), and a parent process can stop the server gracefully over IPC, where Windows has no SIGTERM. The server bundle now builds on Windows.
