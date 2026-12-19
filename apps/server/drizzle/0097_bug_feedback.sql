CREATE TABLE IF NOT EXISTS bug_feedback (
  id TEXT PRIMARY KEY,
  user_id TEXT REFERENCES users(id) ON DELETE SET NULL,
  title TEXT NOT NULL,
  description TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'open' CHECK(status IN ('open', 'reviewing', 'resolved')),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_bug_feedback_by_user ON bug_feedback(user_id, created_at);
CREATE INDEX IF NOT EXISTS idx_bug_feedback_recent ON bug_feedback(created_at DESC);
