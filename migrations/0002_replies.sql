ALTER TABLE messages ADD COLUMN token TEXT;
CREATE UNIQUE INDEX IF NOT EXISTS messages_token ON messages (token);
CREATE TABLE IF NOT EXISTS replies (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  message_id INTEGER NOT NULL REFERENCES messages (id),
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  body TEXT NOT NULL,
  email_id TEXT UNIQUE
);
CREATE INDEX IF NOT EXISTS replies_message ON replies (message_id, id);
