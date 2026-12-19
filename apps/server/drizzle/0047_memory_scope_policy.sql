-- TAN-11076：记忆绑定增加用户/项目/连接作用域、同意与保留策略；新增反馈回执台账。
-- 不修改 agent_connections / runs / agents：长期记忆不得替代 C01 的原会话标识。
ALTER TABLE agent_memory_connections ADD COLUMN user_id TEXT NOT NULL DEFAULT 'local-user';
ALTER TABLE agent_memory_connections ADD COLUMN project_id TEXT;
ALTER TABLE agent_memory_connections ADD COLUMN connection_id TEXT;
ALTER TABLE agent_memory_connections ADD COLUMN consent TEXT NOT NULL DEFAULT 'granted';
ALTER TABLE agent_memory_connections ADD COLUMN consent_at TEXT;
ALTER TABLE agent_memory_connections ADD COLUMN write_policy TEXT NOT NULL DEFAULT 'read_write';
ALTER TABLE agent_memory_connections ADD COLUMN retention_days INTEGER NOT NULL DEFAULT 90;
ALTER TABLE agent_memory_connections ADD COLUMN deactivated_at TEXT;
ALTER TABLE agent_memory_connections ADD COLUMN deleted_at TEXT;

CREATE INDEX IF NOT EXISTS idx_agent_memory_connections_scope
  ON agent_memory_connections (team_id, user_id, project_id);

CREATE TABLE IF NOT EXISTS agent_memory_feedback (
  id TEXT PRIMARY KEY,
  agent_id TEXT NOT NULL REFERENCES agents(id) ON DELETE CASCADE,
  team_id TEXT NOT NULL,
  kind TEXT NOT NULL,
  receipt TEXT NOT NULL UNIQUE,
  detail TEXT NOT NULL DEFAULT '{}',
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_agent_memory_feedback_agent
  ON agent_memory_feedback (agent_id, created_at);
CREATE INDEX IF NOT EXISTS idx_agent_memory_feedback_receipt
  ON agent_memory_feedback (receipt);
