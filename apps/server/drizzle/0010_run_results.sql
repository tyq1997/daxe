-- TAN-9846：run 退出码/产物路径，以及同一 issue 只允许 1 个活跃 run 的数据库级保护。
ALTER TABLE runs ADD COLUMN exit_code INTEGER;
ALTER TABLE runs ADD COLUMN log_path TEXT;
ALTER TABLE runs ADD COLUMN diff_path TEXT;

CREATE UNIQUE INDEX IF NOT EXISTS runs_one_active_per_issue
  ON runs (issue_id)
  WHERE status IN ('queued', 'running');
