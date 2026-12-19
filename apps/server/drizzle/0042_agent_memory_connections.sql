-- TAN-11026：添加 Agent 时绑定统一 Honcho 团队记忆。
-- 只保存绑定关系、连接状态、独立来源身份与检测结果；
-- Honcho 主密钥始终只存在于 Daxe 服务端环境变量，不落库、不下发到平台。
CREATE TABLE IF NOT EXISTS agent_memory_connections (
  agent_id TEXT PRIMARY KEY REFERENCES agents(id) ON DELETE CASCADE,
  team_id TEXT NOT NULL,
  platform_id TEXT,
  state TEXT NOT NULL DEFAULT 'connected',
  source_identity TEXT NOT NULL,
  last_check_at TEXT,
  last_check_status TEXT,
  last_check_detail TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_agent_memory_connections_team
  ON agent_memory_connections (team_id, state);
