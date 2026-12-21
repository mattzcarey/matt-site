CREATE TABLE IF NOT EXISTS messages (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  name TEXT,
  email TEXT NOT NULL,
  message TEXT NOT NULL,
  user_agent TEXT,
  emailed INTEGER NOT NULL DEFAULT 0
);
