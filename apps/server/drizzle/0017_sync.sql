-- TAN-9886：离线同步（字段级 LWW、变更日志、幂等 inbox）。
CREATE TABLE IF NOT EXISTS sync_field_versions (
  entity_type TEXT NOT NULL,
  entity_id TEXT NOT NULL,
  field TEXT NOT NULL,
  client_at TEXT NOT NULL,
  device_id TEXT NOT NULL,
  value_json TEXT NOT NULL,
  PRIMARY KEY (entity_type, entity_id, field)
);

CREATE TABLE IF NOT EXISTS sync_changes (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  team_id TEXT,
  entity_type TEXT NOT NULL,
  entity_id TEXT NOT NULL,
  op TEXT NOT NULL,
  fields_json TEXT NOT NULL,
  version INTEGER NOT NULL DEFAULT 1,
  client_id TEXT NOT NULL,
  device_id TEXT NOT NULL,
  client_at TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_sync_changes_seq ON sync_changes(seq);

CREATE TABLE IF NOT EXISTS sync_mutations (
  id TEXT NOT NULL,
  client_id TEXT NOT NULL,
  applied_at TEXT NOT NULL,
  response_json TEXT NOT NULL,
  PRIMARY KEY (client_id, id)
);