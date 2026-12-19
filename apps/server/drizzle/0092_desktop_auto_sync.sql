-- TAN-11178: desktop background auto-sync state and conflict queue.
--
-- The desktop server drives the cloud sync loop itself (no browser tab needs to be
-- open).  `sync_id_map` stays the durable local <-> cloud ID mapping; this migration
-- only adds the worker cursor state and the conflicts that require a human decision.
CREATE TABLE IF NOT EXISTS sync_worker_state (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS sync_worker_conflicts (
  id TEXT PRIMARY KEY,
  team_id TEXT NOT NULL,
  entity_type TEXT NOT NULL,
  entity_id TEXT NOT NULL,
  cloud_entity_id TEXT,
  field TEXT NOT NULL,
  local_value_json TEXT,
  remote_value_json TEXT,
  remote_version INTEGER NOT NULL DEFAULT 0,
  local_seq INTEGER,
  remote_seq INTEGER,
  status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'local', 'cloud', 'dismissed')),
  reason TEXT,
  payload_json TEXT,
  created_at TEXT NOT NULL,
  resolved_at TEXT
);

CREATE INDEX IF NOT EXISTS idx_sync_worker_conflicts_status
  ON sync_worker_conflicts (status, created_at);

CREATE INDEX IF NOT EXISTS idx_sync_worker_conflicts_entity
  ON sync_worker_conflicts (team_id, entity_type, entity_id);
