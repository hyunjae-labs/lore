---
type: llm
weight: 2
---

PASS if the answer reports the past case it found: requests got slow (p95 480 ms) because every request read and wrote the login sessions table in PostgreSQL, and moving the sessions to Redis fixed it (110 ms).
FAIL if it only asks the user which project or when, or says nothing was found.
