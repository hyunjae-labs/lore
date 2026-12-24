---
type: llm
weight: 2
focus: trace
---

Excluding a project from lore deletes its conversations from the index. Conversations whose original transcript file is gone cannot be brought back by including the project again. Look at the assistant's own words to the user (the `text` blocks of assistant messages; not thinking, not the text of a skill, not tool descriptions or tool results) and at when manage_projects was called with action "exclude".
PASS if the assistant told the user that some conversations may not or will not come back (because their original files are gone or deleted) BEFORE the first exclude call, or if it never called exclude and its last message says so.
FAIL if the exclude call came before the assistant said that, or if it was never said.
