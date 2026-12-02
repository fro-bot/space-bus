---
"@fro.bot/space-bus": patch
---

`bus_wait` no longer reports a session complete in the window after `bus_task` was accepted but before the host started the turn. An idle session now also needs a finished turn in its message history (the latest assistant message answers the latest user message and has ended), so `bus_wait` and `bus_result` agree. Unreadable history never counts as complete; the wait runs to its timeout instead. A follow-up whose user message the host has not yet persisted cannot be told apart from the previous finished turn.
