-- TAN-9833：评论 @提及、订阅与未读 Inbox。
CREATE TABLE IF NOT EXISTS comment_mentions (
  id TEXT PRIMARY KEY,
  comment_id TEXT NOT NULL REFERENCES comments(id) ON DELETE CASCADE,
  issue_id TEXT NOT NULL REFERENCES issues(id) ON DELETE CASCADE,
  user_id TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_comment_mentions_user ON comment_mentions (user_id, created_at);

CREATE TABLE IF NOT EXISTS issue_subscriptions (
  issue_id TEXT NOT NULL REFERENCES issues(id) ON DELETE CASCADE,
  user_id TEXT NOT NULL,
  created_at TEXT NOT NULL,
  PRIMARY KEY (issue_id, user_id)
);

CREATE TABLE IF NOT EXISTS inbox_items (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  team_id TEXT NOT NULL,
  issue_id TEXT NOT NULL,
  comment_id TEXT,
  kind TEXT NOT NULL DEFAULT 'comment',
  unread INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL,
  read_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_inbox_user_unread ON inbox_items (user_id, unread, created_at);