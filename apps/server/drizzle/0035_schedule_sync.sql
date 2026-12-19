-- TAN-11027：调度 Agent 与周期同步。编号 0033/0034 由并行任务占用，故使用 0035。
CREATE TABLE IF NOT EXISTS schedule_configs (
  id TEXT PRIMARY KEY,
  scope TEXT NOT NULL,
  ref_id TEXT NOT NULL,
  agent_id TEXT NOT NULL,
  goal TEXT,
  conditions TEXT NOT NULL DEFAULT '{}',
  frequency_seconds INTEGER NOT NULL DEFAULT 300,
  paused INTEGER NOT NULL DEFAULT 0,
  next_run_at TEXT,
  lease_until TEXT,
  cursor TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  version INTEGER NOT NULL DEFAULT 1,
  UNIQUE(scope, ref_id)
);
CREATE TABLE IF NOT EXISTS schedule_runs (
  id TEXT PRIMARY KEY,
  config_id TEXT NOT NULL,
  scope TEXT NOT NULL,
  ref_id TEXT NOT NULL,
  state TEXT NOT NULL,
  dedupe_key TEXT NOT NULL UNIQUE,
  changed INTEGER NOT NULL DEFAULT 0,
  delivered INTEGER NOT NULL DEFAULT 0,
  cursor TEXT NOT NULL DEFAULT '',
  detail TEXT,
  started_at TEXT NOT NULL,
  finished_at TEXT
);
CREATE TABLE IF NOT EXISTS schedule_snapshots (
  scope TEXT NOT NULL,
  ref_id TEXT NOT NULL,
  item_key TEXT NOT NULL,
  content_hash TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (scope, ref_id, item_key)
);
CREATE INDEX IF NOT EXISTS idx_schedule_configs_due ON schedule_configs(paused, next_run_at);
