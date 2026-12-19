-- TAN-11187 / M7-6：手机智能拆分预览任务队列。
--
-- 只保存预览任务与脱敏结果，不写 projects/milestones/issues/issue_relations：
-- 手机确认后仍复用 smart.ts 的 requestId 原子建单。电脑用设备凭据领取，
-- 因此 device token、MCP key、模型密钥都不进入请求体或回执。
-- IF NOT EXISTS：本迁移在合入 dev 时顺延为 0093。已经应用过旧编号
-- 0091/0092_smart_preview_jobs 的本地库会保留同名表，重跑新编号时必须幂等。
CREATE TABLE IF NOT EXISTS smart_preview_jobs (
  id TEXT PRIMARY KEY,
  team_id TEXT NOT NULL REFERENCES teams(id) ON DELETE CASCADE,
  actor_id TEXT NOT NULL,
  device_id TEXT NOT NULL REFERENCES devices(id) ON DELETE CASCADE,
  agent_id TEXT NOT NULL,
  local_agent_id TEXT,
  model TEXT NOT NULL,
  project_id TEXT,
  project_name TEXT NOT NULL,
  new_project_json TEXT,
  request_hash TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'queued'
    CHECK (status IN ('queued', 'claimed', 'succeeded', 'failed', 'cancelled', 'timeout')),
  prompt TEXT NOT NULL,
  size TEXT NOT NULL DEFAULT 'auto',
  strategy TEXT NOT NULL DEFAULT 'standard',
  candidates_json TEXT NOT NULL DEFAULT '[]',
  milestones_json TEXT NOT NULL DEFAULT '[]',
  plan_json TEXT,
  result_json TEXT,
  error_code TEXT,
  error_message TEXT,
  claim_id TEXT,
  claimed_at TEXT,
  lease_expires_at TEXT,
  expires_at TEXT NOT NULL,
  cancel_requested_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  completed_at TEXT
);

CREATE INDEX IF NOT EXISTS idx_smart_preview_device_queue
  ON smart_preview_jobs (device_id, status, created_at);
CREATE INDEX IF NOT EXISTS idx_smart_preview_actor
  ON smart_preview_jobs (team_id, actor_id, created_at);
CREATE INDEX IF NOT EXISTS idx_smart_preview_expiry
  ON smart_preview_jobs (status, expires_at);
