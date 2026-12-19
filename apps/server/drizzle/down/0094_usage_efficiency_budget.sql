DROP TRIGGER IF EXISTS usage_budget_audit_no_delete;
DROP TRIGGER IF EXISTS usage_budget_audit_no_update;
DROP INDEX IF EXISTS idx_usage_budget_audit_event;
DROP INDEX IF EXISTS idx_usage_budget_audit_scope;
DROP TABLE IF EXISTS usage_budget_audit;
DROP INDEX IF EXISTS idx_usage_budget_approval_team;
DROP INDEX IF EXISTS idx_usage_budget_approval_budget;
DROP TABLE IF EXISTS usage_budget_approvals;
DROP INDEX IF EXISTS idx_usage_budget_agent;
DROP INDEX IF EXISTS idx_usage_budget_project;
DROP INDEX IF EXISTS idx_usage_project;
DROP INDEX IF EXISTS idx_usage_issue;

-- SQLite 3.35+ 支持 DROP COLUMN；旧版本回滚时需重建表，本项目最低 Node 22 自带 3.4x。
ALTER TABLE usage_budgets DROP COLUMN note;
ALTER TABLE usage_budgets DROP COLUMN release_reason;
ALTER TABLE usage_budgets DROP COLUMN release_until;
ALTER TABLE usage_budgets DROP COLUMN threshold_ratio;
ALTER TABLE usage_budgets DROP COLUMN period_end;
ALTER TABLE usage_budgets DROP COLUMN period_start;
ALTER TABLE usage_budgets DROP COLUMN period;
ALTER TABLE usage_budgets DROP COLUMN agent_id;
ALTER TABLE usage_budgets DROP COLUMN project_id;

ALTER TABLE usage_records DROP COLUMN duration_ms;
ALTER TABLE usage_records DROP COLUMN rework_count;
ALTER TABLE usage_records DROP COLUMN issue_id;
