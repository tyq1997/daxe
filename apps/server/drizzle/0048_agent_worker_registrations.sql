-- TAN-11074 [中转接入 E01]：设备级 Worker 注册、授权与撤销。
-- 账号/团队/设备/允许目录/平台能力共同决定授权；设备 ID 精确匹配，同名设备不共用记录。
-- 撤销只改状态与事件，不删除历史；已完成任务的回执继续留在事件表供读取。

CREATE TABLE IF NOT EXISTS agent_worker_registrations (
  id TEXT PRIMARY KEY,
  agent_id TEXT NOT NULL REFERENCES agents(id) ON DELETE CASCADE,
  device_id TEXT NOT NULL REFERENCES devices(id) ON DELETE CASCADE,
  team_id TEXT NOT NULL,
  account_ref TEXT NOT NULL,
  platform_id TEXT NOT NULL,
  allowed_dirs_json TEXT NOT NULL,
  capabilities_json TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'active',
  presence TEXT NOT NULL DEFAULT 'offline',
  last_heartbeat_at TEXT,
  last_seen_at TEXT,
  revoked_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  version INTEGER NOT NULL DEFAULT 1
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_agent_worker_reg_identity
  ON agent_worker_registrations (team_id, agent_id, device_id, account_ref, platform_id);
CREATE INDEX IF NOT EXISTS idx_agent_worker_reg_lookup
  ON agent_worker_registrations (agent_id, status, device_id);
CREATE INDEX IF NOT EXISTS idx_agent_worker_reg_team
  ON agent_worker_registrations (team_id, status, presence);

CREATE TABLE IF NOT EXISTS agent_worker_registration_events (
  id TEXT PRIMARY KEY,
  registration_id TEXT NOT NULL REFERENCES agent_worker_registrations(id) ON DELETE CASCADE,
  run_id TEXT,
  kind TEXT NOT NULL,
  detail_json TEXT NOT NULL DEFAULT '{}',
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_agent_worker_reg_event_list
  ON agent_worker_registration_events (registration_id, created_at);
CREATE INDEX IF NOT EXISTS idx_agent_worker_reg_event_run
  ON agent_worker_registration_events (run_id);
