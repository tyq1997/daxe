CREATE TABLE IF NOT EXISTS agent_memory_local_sources (
  scope_id TEXT NOT NULL,
  source_key TEXT NOT NULL,
  platform TEXT NOT NULL,
  kind TEXT NOT NULL,
  title TEXT NOT NULL,
  content TEXT NOT NULL,
  revision TEXT NOT NULL,
  indexed_revision TEXT,
  uploaded INTEGER NOT NULL DEFAULT 0,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (scope_id, source_key)
);
CREATE INDEX IF NOT EXISTS idx_memory_sources_scope_date ON agent_memory_local_sources(scope_id, updated_at DESC);
CREATE TABLE IF NOT EXISTS agent_memory_index_cleanup (
  scope_id TEXT NOT NULL, source_key TEXT NOT NULL, revision TEXT NOT NULL,
  PRIMARY KEY (scope_id, source_key, revision)
);
CREATE TABLE IF NOT EXISTS agent_memory_local_jobs (
  scope_id TEXT PRIMARY KEY,
  agent_id TEXT NOT NULL,
  kinds TEXT NOT NULL,
  state TEXT NOT NULL,
  total INTEGER NOT NULL DEFAULT 0,
  processed INTEGER NOT NULL DEFAULT 0,
  imported INTEGER NOT NULL DEFAULT 0,
  unchanged INTEGER NOT NULL DEFAULT 0,
  empty INTEGER NOT NULL DEFAULT 0,
  failed INTEGER NOT NULL DEFAULT 0,
  detail TEXT NOT NULL DEFAULT '',
  updated_at TEXT NOT NULL
);
