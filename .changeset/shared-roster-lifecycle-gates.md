---
"@fro.bot/space-bus": minor
---

Recognize an operator-designated shared v2 target in a roster without treating it as a v1 server. The designation is for an independently managed service; it does not enable v2 task delegation in this release. Stop and uninstall any Space Bus-managed v1 service before changing its roster to shared v2.

For managed v1 rosters, `stopServer` can reject while startup is in progress; retry after startup finishes. `ensureServer` can now retain an unresolved provisional startup record and refuse to spawn a replacement when it cannot verify ownership or termination. Follow the recovery guidance in the error rather than stopping a process by PID alone.
