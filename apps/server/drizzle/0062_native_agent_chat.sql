CREATE TABLE native_agent_chat (
  id TEXT PRIMARY KEY,
  agent_id TEXT NOT NULL REFERENCES agents(id) ON DELETE CASCADE,
  title TEXT NOT NULL,
  cwd TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  messages TEXT NOT NULL DEFAULT '[]'
);
CREATE INDEX idx_native_agent_chat_updated ON native_agent_chat (agent_id, updated_at DESC);
