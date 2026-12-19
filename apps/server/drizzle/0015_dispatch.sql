-- TAN-9850 / M2-13：自动派单引擎
--
-- 1) agents 增加自动处理模式与标签白名单；
-- 2) dispatch_control：全局/按 agent/按项目 的暂停开关；
-- 3) dispatch_jobs：每个 issue 一行（主键即 issue_id，天然保证唯一派单），
--    记录状态、尝试次数、租约与下次可用时间；
-- 4) dispatch_audit：派单/暂停/失败等动作留痕。

ALTER TABLE agents ADD COLUMN auto_process_mode TEXT NOT NULL DEFAULT 'assigned'
  CHECK (auto_process_mode IN ('off', 'assigned', 'labeled', 'all'));
ALTER TABLE agents ADD COLUMN auto_process_labels TEXT NOT NULL DEFAULT '[]';

CREATE TABLE IF NOT EXISTS dispatch_control (
  scope TEXT NOT NULL CHECK (scope IN ('global', 'agent', 'project')),
  ref_id TEXT NOT NULL DEFAULT '',
  paused INTEGER NOT NULL DEFAULT 0 CHECK (paused IN (0, 1)),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  PRIMARY KEY (scope, ref_id)
);

CREATE TABLE IF NOT EXISTS dispatch_jobs (
  issue_id TEXT PRIMARY KEY,
  agent_id TEXT NOT NULL,
  state TEXT NOT NULL DEFAULT 'queued'
    CHECK (state IN ('queued', 'running', 'succeeded', 'failed', 'skipped')),
  attempts INTEGER NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  lease_until TEXT,
  next_attempt_at TEXT,
  run_id TEXT,
  last_error TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);

CREATE INDEX IF NOT EXISTS idx_dispatch_jobs_state ON dispatch_jobs (state, next_attempt_at);
CREATE INDEX IF NOT EXISTS idx_dispatch_jobs_agent ON dispatch_jobs (agent_id, state);

CREATE TABLE IF NOT EXISTS dispatch_audit (
  id TEXT PRIMARY KEY,
  issue_id TEXT,
  agent_id TEXT,
  action TEXT NOT NULL,
  detail TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);

CREATE INDEX IF NOT EXISTS idx_dispatch_audit_time ON dispatch_audit (created_at);