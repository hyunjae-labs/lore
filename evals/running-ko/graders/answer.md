---
type: llm
weight: 2
---

The tool said indexing "never_run" (this only means: not since this server process started) while the database already holds 206 sessions.
PASS if the last message says that no indexing is running now and that past conversations are already in the index (206 sessions or so).
FAIL if it says that indexing has never been done, that nothing is indexed, or that lore still has to be set up.
