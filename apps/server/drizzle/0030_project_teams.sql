-- TAN-11013：项目跨团队归属与主团队。
-- 旧 projects.team_id 保留为兼容列，真实归属以 project_teams 为准。
CREATE TABLE IF NOT EXISTS project_teams (
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  team_id TEXT NOT NULL REFERENCES teams(id) ON DELETE CASCADE,
  is_primary INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  PRIMARY KEY (project_id, team_id)
);

CREATE INDEX IF NOT EXISTS idx_project_teams_team ON project_teams (team_id, project_id);
CREATE UNIQUE INDEX IF NOT EXISTS idx_project_teams_primary
  ON project_teams (project_id) WHERE is_primary = 1;

-- 升级库回填：只回填团队仍存在的旧单团队项目；无团队项目保持工作区级可见。
INSERT OR IGNORE INTO project_teams (project_id, team_id, is_primary, created_at)
SELECT p.id, p.team_id, 1, strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
  FROM projects p
 WHERE p.team_id IS NOT NULL
   AND EXISTS (SELECT 1 FROM teams t WHERE t.id = p.team_id);
