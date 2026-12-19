-- TAN-11012：团队/工作区事项模板与团队允许的字段策略。
-- 字段以 JSON 保存，避免为可配置自定义表单不断扩列；工作区模板 team_id 为 NULL。

ALTER TABLE teams ADD COLUMN template_field_policy TEXT NOT NULL DEFAULT '{"allowedFields":["title","description","state","priority","assigneeType","assigneeId","labelIds","projectId","estimate","dueAt"],"archivedFields":[]}';

CREATE TABLE IF NOT EXISTS issue_templates (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  description TEXT,
  team_id TEXT REFERENCES teams(id) ON DELETE CASCADE,
  values_json TEXT NOT NULL DEFAULT '{}',
  custom_fields_json TEXT NOT NULL DEFAULT '[]',
  is_active INTEGER NOT NULL DEFAULT 1,
  is_default INTEGER NOT NULL DEFAULT 0,
  created_by TEXT NOT NULL DEFAULT 'local-user',
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  version INTEGER NOT NULL DEFAULT 1,
  CHECK (is_active IN (0, 1)),
  CHECK (is_default IN (0, 1))
);

CREATE INDEX IF NOT EXISTS idx_issue_templates_team_active ON issue_templates (team_id, is_active);
CREATE INDEX IF NOT EXISTS idx_issue_templates_name ON issue_templates (name);
CREATE UNIQUE INDEX IF NOT EXISTS issue_templates_team_name_unique
  ON issue_templates (team_id, name) WHERE team_id IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS issue_templates_workspace_name_unique
  ON issue_templates (name) WHERE team_id IS NULL;
CREATE UNIQUE INDEX IF NOT EXISTS issue_templates_team_default_unique
  ON issue_templates (team_id) WHERE team_id IS NOT NULL AND is_default = 1;
CREATE UNIQUE INDEX IF NOT EXISTS issue_templates_workspace_default_unique
  ON issue_templates (is_default) WHERE team_id IS NULL AND is_default = 1;
