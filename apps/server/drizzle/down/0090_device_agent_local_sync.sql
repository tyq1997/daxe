-- 回滚 TAN-11181：移除桌面库配置智能体同步字段，并恢复旧的能力快照主键。
DELETE FROM device_agent_capabilities WHERE local_agent_id <> '';

CREATE TABLE device_agent_capabilities_old (
  device_id TEXT NOT NULL REFERENCES devices(id) ON DELETE CASCADE,
  kind TEXT NOT NULL,
  agent_id TEXT REFERENCES agents(id) ON DELETE SET NULL,
  owner_id TEXT,
  team_id TEXT,
  installed INTEGER NOT NULL DEFAULT 0,
  version TEXT,
  login TEXT NOT NULL DEFAULT 'unknown',
  models_json TEXT NOT NULL DEFAULT '[]',
  concurrency INTEGER NOT NULL DEFAULT 1,
  status TEXT NOT NULL DEFAULT 'missing',
  connection_state TEXT NOT NULL DEFAULT 'offline',
  error TEXT,
  observed_at TEXT NOT NULL,
  last_heartbeat_at TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (device_id, kind)
);

INSERT OR IGNORE INTO device_agent_capabilities_old
  (device_id, kind, agent_id, owner_id, team_id, installed, version, login, models_json,
   concurrency, status, connection_state, error, observed_at, last_heartbeat_at, created_at, updated_at)
SELECT device_id, kind, agent_id, owner_id, team_id, installed, version, login, models_json,
       concurrency, status, connection_state, error, observed_at, last_heartbeat_at, created_at, updated_at
  FROM device_agent_capabilities;

DROP TABLE device_agent_capabilities;
ALTER TABLE device_agent_capabilities_old RENAME TO device_agent_capabilities;

DROP INDEX IF EXISTS idx_device_agent_capabilities_local;
CREATE INDEX IF NOT EXISTS idx_device_agent_capabilities_agent
  ON device_agent_capabilities (agent_id);
CREATE INDEX IF NOT EXISTS idx_device_agent_capabilities_team
  ON device_agent_capabilities (team_id, connection_state);

DROP INDEX IF EXISTS idx_agents_device_local_agent;
ALTER TABLE agents DROP COLUMN chat_bridge_ready;
ALTER TABLE agents DROP COLUMN local_agent_id;
