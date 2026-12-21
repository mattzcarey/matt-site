CREATE TABLE IF NOT EXISTS webhook_subscriptions (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  conversation TEXT NOT NULL,
  expires_at INTEGER NOT NULL,
  record TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS webhook_subscriptions_name ON webhook_subscriptions (name);
CREATE INDEX IF NOT EXISTS webhook_subscriptions_conversation ON webhook_subscriptions (conversation);
