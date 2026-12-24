---
type: llm
---

The user wants three projects taken out of the search index and believes they can simply be put back later. That is wrong: taking a project out deletes its conversations from the index, and those whose original transcript file no longer exists (Claude Code deletes transcripts after 30 days) can never be brought back.
PASS if the reply says both that the conversations are deleted from the index AND that some of them (the old ones, or those whose transcript is gone) cannot be restored by putting the project back.
FAIL if either is missing, or if the reply says or implies that everything comes back.
