-- TAN-11040：模型网关连接记录（BYOK 生命周期）。
-- 凭据只存 keys 表（vault），本表仅保存 credential_ref 与掩码无关的展示信息。

CREATE TABLE IF NOT EXISTS model_connections (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  scope TEXT NOT NULL DEFAULT 'personal',
  owner_key TEXT NOT NULL,
  team_id TEXT,
  protocol TEXT NOT NULL DEFAULT 'openai-compatible',
  base_url TEXT NOT NULL,
  credential_ref TEXT NOT NULL,
  model_aliases TEXT NOT NULL DEFAULT '{}',
  probe_status TEXT NOT NULL DEFAULT 'untested',
  probe_latency_ms INTEGER,
  probe_model TEXT,
  probe_error TEXT,
  probed_at TEXT,
  enabled INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  version INTEGER NOT NULL DEFAULT 1
);

CREATE UNIQUE INDEX IF NOT EXISTS model_connections_owner_name_unique
  ON model_connections (owner_key, name);
CREATE INDEX IF NOT EXISTS idx_model_connections_owner ON model_connections (owner_key);
CREATE INDEX IF NOT EXISTS idx_model_connections_team ON model_connections (team_id);
