CREATE TABLE IF NOT EXISTS memory_relay_queue (
  id TEXT PRIMARY KEY,
  token_hash TEXT NOT NULL,
  agent_name TEXT,
  team_id TEXT,
  session_id TEXT,
  role TEXT NOT NULL DEFAULT 'summary',
  content TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_memory_relay_queue_token ON memory_relay_queue (token_hash, created_at);

CREATE TABLE IF NOT EXISTS local_memory_relays (
  agent_id TEXT PRIMARY KEY,
  team_id TEXT NOT NULL,
  relay_origin TEXT NOT NULL,
  relay_token TEXT NOT NULL,
  enabled INTEGER NOT NULL DEFAULT 1,
  last_synced_at TEXT,
  updated_at TEXT NOT NULL
);
