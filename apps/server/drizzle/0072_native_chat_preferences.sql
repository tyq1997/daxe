CREATE TABLE IF NOT EXISTS native_chat_preferences (
  agent_id TEXT NOT NULL,
  session_id TEXT NOT NULL,
  pinned_at TEXT,
  archived_at TEXT,
  deleted_at TEXT,
  custom_title TEXT,
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (agent_id, session_id)
);
