-- Only store a successful native reply timestamp, never a prompt or a session identifier.
CREATE TABLE IF NOT EXISTS agent_native_replies (
  agent_id TEXT PRIMARY KEY REFERENCES agents(id) ON DELETE CASCADE,
  agent_version INTEGER NOT NULL,
  replied_at TEXT NOT NULL
);
