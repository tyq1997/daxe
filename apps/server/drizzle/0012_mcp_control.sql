-- TAN-9854 / TAN-10008：MCP 工具调用审计与服务端幂等键。
-- 独立表 mcp_audit_log（audit_log 归 TAN-9848 policy approvals），迁移号 0012 避开 0011。
CREATE TABLE IF NOT EXISTS mcp_audit_log (
  id TEXT PRIMARY KEY,
  run_id TEXT,
  actor TEXT NOT NULL DEFAULT 'mcp',
  tool TEXT NOT NULL,
  decision TEXT NOT NULL,
  detail TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);
CREATE INDEX IF NOT EXISTS idx_mcp_audit_run ON mcp_audit_log (run_id, created_at);
CREATE INDEX IF NOT EXISTS idx_mcp_audit_tool ON mcp_audit_log (tool, created_at);

CREATE TABLE IF NOT EXISTS idempotency_keys (
  key TEXT PRIMARY KEY,
  method TEXT NOT NULL,
  path TEXT NOT NULL,
  status INTEGER NOT NULL DEFAULT 0,
  body TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);