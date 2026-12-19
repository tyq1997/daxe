-- TAN-11090：项目动态保留关联里程碑/事项的稳定 ID。
-- 不建外键：目标删除或归档后仍保留事件，界面可给出可返回状态。
ALTER TABLE project_updates ADD COLUMN milestone_id TEXT;
ALTER TABLE project_updates ADD COLUMN issue_id TEXT;
CREATE INDEX IF NOT EXISTS idx_project_updates_issue ON project_updates(project_id, issue_id, created_at);
CREATE INDEX IF NOT EXISTS idx_project_updates_milestone ON project_updates(project_id, milestone_id, created_at);
