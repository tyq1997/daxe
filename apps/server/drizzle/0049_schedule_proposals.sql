-- TAN-11077：周期快照对应的事项变更/派单提案。
-- (config_id, snapshot_key) 唯一：同一固定快照只生成一份提案，重复生成直接回放。
-- 提案生成只做试运行与预校验，不写事项；人工审批后才应用并推进增量游标。
CREATE TABLE IF NOT EXISTS schedule_proposals (
  id TEXT PRIMARY KEY,
  config_id TEXT NOT NULL,
  scope TEXT NOT NULL,
  ref_id TEXT NOT NULL,
  team_id TEXT NOT NULL,
  snapshot_key TEXT NOT NULL,
  snapshot TEXT NOT NULL DEFAULT '[]',
  plan_id TEXT,
  state TEXT NOT NULL DEFAULT 'pending',
  reason TEXT,
  blocked TEXT NOT NULL DEFAULT '[]',
  analysis TEXT NOT NULL DEFAULT '{}',
  preview TEXT NOT NULL DEFAULT '[]',
  detail TEXT,
  decision_by TEXT,
  decision_note TEXT,
  decision_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  version INTEGER NOT NULL DEFAULT 1,
  UNIQUE (config_id, snapshot_key)
);
CREATE INDEX IF NOT EXISTS idx_schedule_proposals_config_time
  ON schedule_proposals (config_id, created_at DESC);
