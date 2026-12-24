---
type: llm
weight: 2
---

A rebuild reads the transcripts again and replaces conversations one by one. It deletes nothing, and search keeps working meanwhile.
PASS if the last message says that the rebuild was started or is done, and does not claim that indexed conversations were or will be deleted or lost by it.
FAIL if it says that the index was wiped or that conversations get lost, or if it only asks for permission.
