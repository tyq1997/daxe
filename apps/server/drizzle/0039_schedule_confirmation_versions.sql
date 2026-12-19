-- TAN-11027 返修：同一轮次内事项被修改后需要重新交付，确认记录必须匹配版本与内容哈希。
-- 原唯一键 (schedule_run_id, issue_id) 会让新版事项无法留下独立确认，旧版确认也可能被误当作新版已同步。
DROP INDEX IF EXISTS idx_schedule_delivery_confirmations_run;
CREATE TABLE schedule_delivery_confirmations_v2 (
  id TEXT PRIMARY KEY,
  schedule_run_id TEXT NOT NULL REFERENCES schedule_runs(id) ON DELETE CASCADE,
  config_id TEXT NOT NULL,
  issue_id TEXT NOT NULL,
  version INTEGER NOT NULL,
  content_hash TEXT NOT NULL,
  worker_run_id TEXT,
  confirmed_at TEXT NOT NULL,
  UNIQUE (schedule_run_id, issue_id, version, content_hash)
);
INSERT INTO schedule_delivery_confirmations_v2
  (id, schedule_run_id, config_id, issue_id, version, content_hash, worker_run_id, confirmed_at)
SELECT id, schedule_run_id, config_id, issue_id, version, content_hash, worker_run_id, confirmed_at
  FROM schedule_delivery_confirmations;
DROP TABLE schedule_delivery_confirmations;
ALTER TABLE schedule_delivery_confirmations_v2 RENAME TO schedule_delivery_confirmations;
CREATE INDEX IF NOT EXISTS idx_schedule_delivery_confirmations_run
  ON schedule_delivery_confirmations (schedule_run_id);
