-- TAN-11078 [中转接入 E05]：issue-run-session 绑定、结果与恢复。
-- 一条 issue 同时只允许一个活跃会话（running/recovering），由部分唯一索引兜底；
-- run_id 唯一，重复回执只更新同一行，不新增绑定；撤销/断线后历史仍在，可追溯可恢复。
-- 这里不保存任何令牌：设备、账号、注册记录都只保存 ID / 引用。

CREATE TABLE IF NOT EXISTS dispatch_issue_sessions (
  id TEXT PRIMARY KEY,
  issue_id TEXT NOT NULL REFERENCES issues(id) ON DELETE CASCADE,
  run_id TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
  agent_id TEXT NOT NULL REFERENCES agents(id) ON DELETE CASCADE,
  team_id TEXT NOT NULL,
  connection_id TEXT REFERENCES agent_connections(id) ON DELETE SET NULL,
  session_key TEXT NOT NULL DEFAULT '',
  device_id TEXT NOT NULL DEFAULT '',
  registration_id TEXT REFERENCES agent_worker_registrations(id) ON DELETE SET NULL,
  account_ref TEXT NOT NULL DEFAULT '',
  platform_id TEXT NOT NULL DEFAULT '',
  priority TEXT NOT NULL DEFAULT 'none',
  claim_source TEXT NOT NULL DEFAULT 'worker',
  selection TEXT NOT NULL DEFAULT '{}',
  status TEXT NOT NULL DEFAULT 'running',
  claim_version INTEGER,
  claim_hash TEXT,
  outcome TEXT,
  result TEXT,
  lease_until TEXT,
  recovered_from TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  finished_at TEXT,
  version INTEGER NOT NULL DEFAULT 1
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_dispatch_issue_session_run
  ON dispatch_issue_sessions (run_id);
CREATE UNIQUE INDEX IF NOT EXISTS idx_dispatch_issue_session_active
  ON dispatch_issue_sessions (issue_id) WHERE status IN ('running', 'recovering');
CREATE INDEX IF NOT EXISTS idx_dispatch_issue_session_agent
  ON dispatch_issue_sessions (agent_id, status);
CREATE INDEX IF NOT EXISTS idx_dispatch_issue_session_device
  ON dispatch_issue_sessions (device_id, status);
CREATE INDEX IF NOT EXISTS idx_dispatch_issue_session_team
  ON dispatch_issue_sessions (team_id, status);
