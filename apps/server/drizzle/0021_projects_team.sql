-- TAN-9837：项目归属团队（用于项目智能体管理 ACL）。
ALTER TABLE projects ADD COLUMN team_id TEXT;

CREATE INDEX IF NOT EXISTS idx_projects_team ON projects (team_id);