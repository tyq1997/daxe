-- TAN-11025 返修：桥接连接各自持有独立 Worker 凭据，互不共享/互不串扰。
-- 一条连接一份凭据； scopes_json 必须与连接选择的 read/write 一致。
CREATE TABLE IF NOT EXISTS mcp_worker_credentials (
  id TEXT PRIMARY KEY,
  connection_id TEXT NOT NULL UNIQUE REFERENCES mcp_connections(id) ON DELETE CASCADE,
  agent_id TEXT NOT NULL REFERENCES agents(id) ON DELETE CASCADE,
  token_hash TEXT NOT NULL UNIQUE,
  scopes_json TEXT NOT NULL DEFAULT '["read"]',
  created_at TEXT NOT NULL,
  rotated_at TEXT,
  revoked_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_mcp_worker_credentials_agent ON mcp_worker_credentials (agent_id, revoked_at);
