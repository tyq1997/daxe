-- TAN-11012：团队/工作区事项模板（PG 多租户初始 schema 的后续迁移）。
-- workspace_id 是工作区隔离边界；team_id 为 NULL 表示工作区共享模板。
-- 该表按 workspace 查询并显式校验 team 归属，故不套用「所有业务表 team_id NOT NULL」规则。

ALTER TABLE teams ADD COLUMN IF NOT EXISTS template_field_policy JSONB NOT NULL DEFAULT '{"allowedFields":["title","description","state","priority","assigneeType","assigneeId","labelIds","projectId","estimate","dueAt"],"archivedFields":[]}'::jsonb;

CREATE TABLE IF NOT EXISTS issue_templates (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id UUID NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  team_id UUID REFERENCES teams(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  description TEXT,
  values_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  custom_fields_json JSONB NOT NULL DEFAULT '[]'::jsonb,
  is_active BOOLEAN NOT NULL DEFAULT true,
  is_default BOOLEAN NOT NULL DEFAULT false,
  created_by TEXT NOT NULL DEFAULT 'local-user',
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  version INTEGER NOT NULL DEFAULT 1
);
CREATE INDEX IF NOT EXISTS idx_issue_templates_team_active ON issue_templates (team_id, is_active);
CREATE INDEX IF NOT EXISTS idx_issue_templates_workspace ON issue_templates (workspace_id, is_active);
CREATE UNIQUE INDEX IF NOT EXISTS issue_templates_team_name_unique
  ON issue_templates (team_id, name) WHERE team_id IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS issue_templates_workspace_name_unique
  ON issue_templates (name) WHERE team_id IS NULL;
CREATE UNIQUE INDEX IF NOT EXISTS issue_templates_team_default_unique
  ON issue_templates (team_id) WHERE team_id IS NOT NULL AND is_default = true;
CREATE UNIQUE INDEX IF NOT EXISTS issue_templates_workspace_default_unique
  ON issue_templates (is_default) WHERE team_id IS NULL AND is_default = true;
