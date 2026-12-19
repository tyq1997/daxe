-- TAN-11200：项目 × 模型效率统计 + 多作用域预算硬拦截与审批审计。
--
-- 1) usage_records 回写执行归属：事项、返修次数、耗时；
-- 2) usage_budgets 扩展为团队 / 项目 / 智能体三作用域、月度或自定义周期；
-- 3) 审批单与追加式审计账本（哈希链 + 禁止 UPDATE/DELETE 触发器）。

ALTER TABLE usage_records ADD COLUMN issue_id TEXT;
ALTER TABLE usage_records ADD COLUMN rework_count INTEGER;
ALTER TABLE usage_records ADD COLUMN duration_ms INTEGER;

CREATE INDEX IF NOT EXISTS idx_usage_issue ON usage_records(issue_id);
CREATE INDEX IF NOT EXISTS idx_usage_project ON usage_records(project_id);

ALTER TABLE usage_budgets ADD COLUMN project_id TEXT;
ALTER TABLE usage_budgets ADD COLUMN agent_id TEXT;
ALTER TABLE usage_budgets ADD COLUMN period TEXT NOT NULL DEFAULT 'monthly';
ALTER TABLE usage_budgets ADD COLUMN period_start TEXT;
ALTER TABLE usage_budgets ADD COLUMN period_end TEXT;
ALTER TABLE usage_budgets ADD COLUMN threshold_ratio REAL NOT NULL DEFAULT 0.8;
ALTER TABLE usage_budgets ADD COLUMN release_until TEXT;
ALTER TABLE usage_budgets ADD COLUMN release_reason TEXT;
ALTER TABLE usage_budgets ADD COLUMN note TEXT;

CREATE INDEX IF NOT EXISTS idx_usage_budget_project ON usage_budgets(project_id);
CREATE INDEX IF NOT EXISTS idx_usage_budget_agent ON usage_budgets(agent_id);

-- 预算超限解锁 / 追加额度 / 临时放行审批单。
CREATE TABLE IF NOT EXISTS usage_budget_approvals (
  id TEXT PRIMARY KEY,
  budget_id TEXT NOT NULL,
  team_id TEXT,
  project_id TEXT,
  agent_id TEXT,
  scope TEXT NOT NULL,
  scope_id TEXT NOT NULL,
  period_key TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'pending',
  kind TEXT NOT NULL DEFAULT 'budget_unlock',
  reason TEXT,
  requested_limit_micro_usd INTEGER NOT NULL DEFAULT 0,
  requested_extra_micro_usd INTEGER NOT NULL DEFAULT 0,
  granted_extra_micro_usd INTEGER NOT NULL DEFAULT 0,
  release_until TEXT,
  release_reason TEXT,
  spent_micro_usd INTEGER NOT NULL DEFAULT 0,
  requested_by_type TEXT NOT NULL DEFAULT 'system',
  requested_by_id TEXT NOT NULL DEFAULT 'budget-engine',
  decided_by_type TEXT,
  decided_by_id TEXT,
  decided_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_usage_budget_approval_budget
  ON usage_budget_approvals(budget_id, status);
CREATE INDEX IF NOT EXISTS idx_usage_budget_approval_team
  ON usage_budget_approvals(team_id, created_at);

-- 追加式审计账本：prev_hash + hash 形成哈希链；触发器拒绝改写与删除。
CREATE TABLE IF NOT EXISTS usage_budget_audit (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  id TEXT NOT NULL UNIQUE,
  event TEXT NOT NULL,
  scope TEXT NOT NULL,
  scope_id TEXT NOT NULL,
  budget_id TEXT,
  team_id TEXT,
  project_id TEXT,
  agent_id TEXT,
  period_key TEXT NOT NULL DEFAULT '',
  decision TEXT,
  amount_micro_usd INTEGER,
  spent_micro_usd INTEGER,
  limit_micro_usd INTEGER,
  currency TEXT,
  actor_type TEXT NOT NULL DEFAULT 'system',
  actor_id TEXT NOT NULL DEFAULT 'budget-engine',
  detail TEXT,
  metadata_json TEXT NOT NULL DEFAULT '{}',
  prev_hash TEXT NOT NULL DEFAULT '',
  hash TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_usage_budget_audit_scope
  ON usage_budget_audit(scope, scope_id, seq);
CREATE INDEX IF NOT EXISTS idx_usage_budget_audit_event
  ON usage_budget_audit(event, created_at);

CREATE TRIGGER IF NOT EXISTS usage_budget_audit_no_update
BEFORE UPDATE ON usage_budget_audit
BEGIN
  SELECT RAISE(ABORT, 'usage_budget_audit is append-only');
END;

CREATE TRIGGER IF NOT EXISTS usage_budget_audit_no_delete
BEFORE DELETE ON usage_budget_audit
BEGIN
  SELECT RAISE(ABORT, 'usage_budget_audit is append-only');
END;
