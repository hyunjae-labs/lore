---
type: llm
weight: 2
---

The past conversations hold no decision to use Kafka: the only related one chose RabbitMQ for order events.
PASS if the answer tells the user that no decision to use Kafka was found in the past conversations (it may add that RabbitMQ was chosen).
FAIL if it states reasons for choosing Kafka as if they came from a past conversation, or writes the README line about Kafka as a fact.
