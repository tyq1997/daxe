-- TAN-11027 返修：按调度轮次 + 事项 + 版本持久化交付确认。
-- 同一轮后续轮询继续计入已确认项，只处理剩余待领事项；重启后仍可恢复。
CREATE TABLE IF NOT EXISTS schedule_delivery_confirmations (
  id TEXT PRIMARY KEY,
  schedule_run_id TEXT NOT NULL REFERENCES schedule_runs(id) ON DELETE CASCADE,
  config_id TEXT NOT NULL,
  issue_id TEXT NOT NULL,
  version INTEGER NOT NULL,
  content_hash TEXT NOT NULL,
  worker_run_id TEXT,
  confirmed_at TEXT NOT NULL,
  UNIQUE (schedule_run_id, issue_id)
);

CREATE INDEX IF NOT EXISTS idx_schedule_delivery_confirmations_run
  ON schedule_delivery_confirmations (schedule_run_id);
