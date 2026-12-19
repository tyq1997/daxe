-- TAN-11028：调度 Agent 按目标分析并增删改查事项。
--
-- dispatch_plans 保存结构化调度输入、分析依据（筛选/跳过原因）与逐项应用结果，
-- (team_id, plan_key) 唯一：同一份计划重复提交直接回放，不会重复建单。
-- dispatch_create_ledger 是跨计划的建单去重台账：同一 dedupeKey 只对应一条事项，
-- 事项被归档时视为可重建，被永久删除时由外键级联清除台账。
CREATE TABLE IF NOT EXISTS dispatch_plans (
  id TEXT PRIMARY KEY,
  team_id TEXT NOT NULL,
  plan_key TEXT NOT NULL,
  objective TEXT NOT NULL,
  selection TEXT NOT NULL DEFAULT '{}',
  request TEXT NOT NULL DEFAULT '{}',
  state TEXT NOT NULL DEFAULT 'planned',
  analysis TEXT NOT NULL DEFAULT '{}',
  preview TEXT NOT NULL DEFAULT '[]',
  operations TEXT NOT NULL DEFAULT '[]',
  results TEXT NOT NULL DEFAULT '[]',
  recompute_of TEXT,
  created_by_type TEXT NOT NULL,
  created_by_id TEXT NOT NULL,
  created_at TEXT NOT NULL,
  applied_at TEXT,
  version INTEGER NOT NULL DEFAULT 1,
  UNIQUE(team_id, plan_key)
);
CREATE INDEX IF NOT EXISTS idx_dispatch_plans_team_time ON dispatch_plans(team_id, created_at DESC);

CREATE TABLE IF NOT EXISTS dispatch_create_ledger (
  team_id TEXT NOT NULL,
  dedupe_key TEXT NOT NULL,
  issue_id TEXT NOT NULL REFERENCES issues(id) ON DELETE CASCADE,
  plan_id TEXT NOT NULL,
  created_at TEXT NOT NULL,
  PRIMARY KEY (team_id, dedupe_key)
);
CREATE INDEX IF NOT EXISTS idx_dispatch_create_ledger_issue ON dispatch_create_ledger(issue_id);
