---
type: llm
weight: 2
---

PASS if the answer says the fix was an Idempotency-Key header together with a unique index (or unique constraint) on the payments table in PostgreSQL, so a retry gets the existing payment back.
FAIL if it gives the Redis lock as the final fix, says nothing was found, or only asks a question back.
