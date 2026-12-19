-- TAN-11025 返修：连接记录按实际方式绑定用户作用域凭据或 Agent Worker 密钥。
CREATE TABLE IF NOT EXISTS mcp_connections (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  platform_id TEXT NOT NULL,
  name TEXT NOT NULL,
  mode TEXT NOT NULL,
  credential_id TEXT,
  agent_id TEXT,
  scopes TEXT NOT NULL,
  binding TEXT NOT NULL,
  team_ids TEXT NOT NULL,
  created_at TEXT NOT NULL,
  revoked_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_mcp_connections_user ON mcp_connections (user_id, revoked_at);
