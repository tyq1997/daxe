-- TAN-11213：账号接力数据模型（Profile 目录隔离 + 团队/项目级接力策略）。
-- 只存非敏感元数据；OAuth 登录态留在 profile_dir 内由原生 CLI 维护，绝不入库。
-- 所有 DDL 均幂等，可重复执行。

CREATE TABLE IF NOT EXISTS agent_account_profiles (
  id TEXT PRIMARY KEY,
  team_id TEXT NOT NULL,
  agent_id TEXT NOT NULL,
  provider TEXT NOT NULL,
  label TEXT NOT NULL,
  profile_dir TEXT NOT NULL,
  session_share_mode TEXT NOT NULL DEFAULT 'isolated',
  billing_type TEXT NOT NULL DEFAULT 'subscription',
  priority INTEGER NOT NULL DEFAULT 100,
  enabled INTEGER NOT NULL DEFAULT 1,
  state TEXT NOT NULL DEFAULT 'healthy',
  cooldown_until TEXT,
  last_fault_code TEXT,
  last_error_summary TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);

CREATE INDEX IF NOT EXISTS idx_agent_account_profiles_team
  ON agent_account_profiles (team_id, priority);
CREATE INDEX IF NOT EXISTS idx_agent_account_profiles_agent
  ON agent_account_profiles (agent_id);
CREATE INDEX IF NOT EXISTS idx_agent_account_profiles_provider
  ON agent_account_profiles (provider, enabled, state);
-- 两个 Profile 绝不能共用同一个本地目录（否则登录态互相覆盖）。
CREATE UNIQUE INDEX IF NOT EXISTS idx_agent_account_profiles_profile_dir
  ON agent_account_profiles (profile_dir);

CREATE TABLE IF NOT EXISTS relay_policies (
  id TEXT PRIMARY KEY,
  team_id TEXT,
  project_id TEXT,
  ordering_strategy TEXT NOT NULL DEFAULT 'cross-tool-first',
  candidates_json TEXT NOT NULL DEFAULT '[]',
  max_concurrent_per_vendor INTEGER NOT NULL DEFAULT 1,
  allowed_error_codes_json TEXT NOT NULL DEFAULT '["quota-exhausted","rate-limited"]',
  max_relays_per_task INTEGER NOT NULL DEFAULT 3,
  enabled INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);

CREATE INDEX IF NOT EXISTS idx_relay_policies_team ON relay_policies (team_id);
CREATE INDEX IF NOT EXISTS idx_relay_policies_project ON relay_policies (project_id);
