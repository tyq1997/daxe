CREATE TABLE IF NOT EXISTS admin_messages (
  id TEXT PRIMARY KEY,
  target TEXT NOT NULL,
  recipient_user_id TEXT,
  recipient_email TEXT,
  recipient_name TEXT,
  title TEXT NOT NULL,
  body TEXT NOT NULL,
  sent_by TEXT NOT NULL,
  sent_count INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_admin_messages_created ON admin_messages (created_at DESC);
