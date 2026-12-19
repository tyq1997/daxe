-- TAN-11181 / M7-1：桌面库已配置智能体同步到云端。
--
-- - agents.local_agent_id 保存桌面库里的稳定 ID；同一账号、同一设备、同一 local_agent_id
--   幂等复用同一行，不因周期同步重复建 Agent；
-- - chat_bridge_ready 保存 external 等远程类型的真实桥接在线依据；
-- - device_agent_capabilities 允许同一设备存在多个同类型（如多个 external）配置智能体，
--   因此主键从 (device_id, kind) 扩展为 (device_id, kind, local_agent_id)；CLI 探针的
--   local_agent_id 为空串，保持一条 kind 快照。

ALTER TABLE agents ADD COLUMN local_agent_id TEXT;
ALTER TABLE agents ADD COLUMN chat_bridge_ready INTEGER NOT NULL DEFAULT 0;
CREATE UNIQUE INDEX IF NOT EXISTS idx_agents_device_local_agent
  ON agents (owner_user_id, device_id, local_agent_id);

CREATE TABLE device_agent_capabilities_new (
  device_id TEXT NOT NULL REFERENCES devices(id) ON DELETE CASCADE,
  kind TEXT NOT NULL,
  local_agent_id TEXT NOT NULL DEFAULT '',
  agent_id TEXT REFERENCES agents(id) ON DELETE SET NULL,
  owner_id TEXT,
  team_id TEXT,
  name TEXT,
  installed INTEGER NOT NULL DEFAULT 0,
  enabled INTEGER NOT NULL DEFAULT 1,
  version TEXT,
  login TEXT NOT NULL DEFAULT 'unknown',
  models_json TEXT NOT NULL DEFAULT '[]',
  default_model TEXT,
  concurrency INTEGER NOT NULL DEFAULT 1,
  status TEXT NOT NULL DEFAULT 'missing',
  connection_state TEXT NOT NULL DEFAULT 'offline',
  chat_bridge_ready INTEGER NOT NULL DEFAULT 0,
  source TEXT NOT NULL DEFAULT 'probe',
  error TEXT,
  observed_at TEXT NOT NULL,
  last_heartbeat_at TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (device_id, kind, local_agent_id)
);

INSERT INTO device_agent_capabilities_new
  (device_id, kind, local_agent_id, agent_id, owner_id, team_id, name, installed, enabled,
   version, login, models_json, default_model, concurrency, status, connection_state,
   chat_bridge_ready, source, error, observed_at, last_heartbeat_at, created_at, updated_at)
SELECT device_id, kind, '', agent_id, owner_id, team_id, NULL, installed, 1,
       version, login, models_json, NULL, concurrency, status, connection_state,
       0, 'probe', error, observed_at, last_heartbeat_at, created_at, updated_at
  FROM device_agent_capabilities;

DROP TABLE device_agent_capabilities;
ALTER TABLE device_agent_capabilities_new RENAME TO device_agent_capabilities;

CREATE INDEX IF NOT EXISTS idx_device_agent_capabilities_agent
  ON device_agent_capabilities (agent_id);
CREATE INDEX IF NOT EXISTS idx_device_agent_capabilities_team
  ON device_agent_capabilities (team_id, connection_state);
CREATE INDEX IF NOT EXISTS idx_device_agent_capabilities_local
  ON device_agent_capabilities (device_id, source, local_agent_id);
