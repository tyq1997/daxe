-- TAN-10998：官方 MCP 的作用域凭据与可追溯调用审计。
-- 令牌只存 sha256；团队快照写入 team_ids_json，调用时仍要复核成员关系。
CREATE TABLE IF NOT EXISTS mcp_credentials (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  token_hash TEXT NOT NULL UNIQUE,
  binding TEXT NOT NULL CHECK (binding IN ('local', 'remote')),
  scopes_json TEXT NOT NULL,
  team_ids_json TEXT NOT NULL,
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  revoked_at TEXT,
  last_used_at TEXT,
  rotated_at TEXT
);

CREATE INDEX IF NOT EXISTS idx_mcp_credentials_user ON mcp_credentials (user_id, created_at);

-- 每次 MCP HTTP 调用一条；detail 只保留白名单字段，绝不写凭据或知识库原文。
CREATE TABLE IF NOT EXISTS mcp_call_audit (
  id TEXT PRIMARY KEY,
  created_at TEXT NOT NULL,
  actor_type TEXT NOT NULL,
  actor_id TEXT NOT NULL,
  credential_id TEXT NOT NULL DEFAULT '',
  auth_method TEXT NOT NULL,
  team_id TEXT NOT NULL DEFAULT '',
  tool TEXT NOT NULL DEFAULT '',
  method TEXT NOT NULL,
  outcome TEXT NOT NULL CHECK (outcome IN ('allowed', 'denied', 'error')),
  status_code INTEGER NOT NULL,
  error_code TEXT NOT NULL DEFAULT '',
  request_id TEXT NOT NULL DEFAULT '',
  detail_json TEXT
);

CREATE INDEX IF NOT EXISTS idx_mcp_call_audit_actor ON mcp_call_audit (actor_id, created_at);
CREATE INDEX IF NOT EXISTS idx_mcp_call_audit_team ON mcp_call_audit (team_id, created_at);
