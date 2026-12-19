-- TAN-11056：Agent 原生会话连接记录与会话事件历史。
-- 这是「连接/绑定」数据，不是 model_connections（模型网关 BYOK），也不是 runs（单次执行）。
-- 只保存账号在 vault 中的引用（account_ref）与上游会话 ID，不保存任何凭据明文。

CREATE TABLE IF NOT EXISTS agent_connections (
  id TEXT PRIMARY KEY,
  agent_id TEXT NOT NULL REFERENCES agents(id) ON DELETE CASCADE,
  platform_id TEXT NOT NULL DEFAULT '',
  device_id TEXT NOT NULL DEFAULT '',
  account_ref TEXT NOT NULL DEFAULT '',
  cwd TEXT NOT NULL DEFAULT '',
  session_key TEXT NOT NULL,
  upstream_session_id TEXT,
  state TEXT NOT NULL DEFAULT 'new',
  last_run_id TEXT,
  last_job_id TEXT,
  probe_status TEXT NOT NULL DEFAULT 'unverified',
  probe_detail TEXT,
  probed_at TEXT,
  model_state TEXT NOT NULL DEFAULT 'unverified',
  mcp_state TEXT NOT NULL DEFAULT 'unverified',
  honcho_state TEXT NOT NULL DEFAULT 'unverified',
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  version INTEGER NOT NULL DEFAULT 1
);

-- 同名 session_key 允许存在，但必须靠完整身份区分，避免误投到同名的其它 Agent/设备/账号/目录。
CREATE UNIQUE INDEX IF NOT EXISTS agent_connections_identity_unique
  ON agent_connections (agent_id, platform_id, device_id, account_ref, cwd, session_key);
CREATE INDEX IF NOT EXISTS idx_agent_connections_agent_state ON agent_connections (agent_id, state);
CREATE INDEX IF NOT EXISTS idx_agent_connections_upstream ON agent_connections (upstream_session_id);
CREATE INDEX IF NOT EXISTS idx_agent_connections_run ON agent_connections (last_run_id);

CREATE TABLE IF NOT EXISTS agent_connection_events (
  id TEXT PRIMARY KEY,
  connection_id TEXT NOT NULL REFERENCES agent_connections(id) ON DELETE CASCADE,
  run_id TEXT,
  job_id TEXT,
  kind TEXT NOT NULL,
  detail TEXT NOT NULL DEFAULT '{}',
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);
CREATE INDEX IF NOT EXISTS idx_agent_connection_events_connection
  ON agent_connection_events (connection_id, created_at);
CREATE INDEX IF NOT EXISTS idx_agent_connection_events_run ON agent_connection_events (run_id);
