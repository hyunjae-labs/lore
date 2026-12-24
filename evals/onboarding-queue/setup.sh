#!/usr/bin/env bash
set -eu
mkdir -p src/events docs
cat > README.md <<'END'
# shop-api

Orders, payments and stock for the shop.
END
cat > docs/onboarding.md <<'END'
# Onboarding

## Order events

TODO
END
cat > package.json <<'END'
{
  "name": "shop-api",
  "version": "3.8.0",
  "scripts": { "start": "node src/server.js", "test": "node --test" },
  "dependencies": {
    "@aws-sdk/client-sqs": "^3.700.0",
    "connect-redis": "^7.1.1",
    "express": "^4.21.1",
    "pg": "^8.13.1"
  }
}
END
cat > src/events/publish.js <<'END'
import { SQSClient, SendMessageCommand } from "@aws-sdk/client-sqs";

const sqs = new SQSClient({});

export async function publishOrderEvent(event) {
  await sqs.send(new SendMessageCommand({
    QueueUrl: process.env.ORDER_EVENTS_QUEUE_URL,
    MessageBody: JSON.stringify(event),
  }));
}
END
cat > src/server.js <<'END'
import express from "express";
const app = express();
app.listen(process.env.PORT ?? 3000);
END
git init -q -b main .
git add -A
git -c user.name=dev -c user.email=dev@example.com commit -qm "shop-api 3.8.0"
