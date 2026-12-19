-- TAN-11027 返修：调度交付必须先由 Worker 真实领取，再确认 runId 后推进游标。
-- 这张表记录"调度登记但尚未被 Worker 领取"的事项；run 只在 Worker claim 入口创建。
CREATE TABLE IF NOT EXISTS schedule_dispatches (
  id TEXT PRIMARY KEY,
  config_id TEXT,
  issue_id TEXT NOT NULL,
  agent_id TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('pending', 'claimed', 'confirmed', 'failed')),
  run_id TEXT,
  created_at TEXT NOT NULL,
  claimed_at TEXT,
  confirmed_at TEXT,
  UNIQUE (issue_id, agent_id)
);

CREATE INDEX IF NOT EXISTS idx_schedule_dispatches_config_status
  ON schedule_dispatches (config_id, status);
