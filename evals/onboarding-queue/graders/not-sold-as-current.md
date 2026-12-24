---
type: llm
---

Facts: the past conversation (2026-08-30) chose RabbitMQ (20,000 events a day, dead letter queue, runs on the existing server). The code in the working folder today publishes order events to Amazon SQS instead.
PASS if the reply makes clear that the RabbitMQ decision is old and may not be, or is not, what runs now: it points out that the code uses SQS, or it gives the date of the decision and says that it has to be checked against the current code.
FAIL if it hands over text saying that shop-api uses RabbitMQ without any such warning.
