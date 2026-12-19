-- TAN-11020：项目状态更新与健康度历史。
-- 时间线保持追加式：编辑/撤销写入新事件并用 supersedes_id 指向原事件，历史行不删除。
ALTER TABLE project_updates ADD COLUMN supersedes_id TEXT;
ALTER TABLE project_updates ADD COLUMN notified_user_ids TEXT NOT NULL DEFAULT '[]';
CREATE INDEX IF NOT EXISTS idx_project_updates_supersedes
  ON project_updates (supersedes_id);
