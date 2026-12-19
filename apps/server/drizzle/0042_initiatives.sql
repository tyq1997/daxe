-- TAN-11023: 工作区计划目标（Initiatives）与项目组合。
-- 归档只写 archived_at，不删除历史；项目关联随项目删除级联清理，计划本身保留。

CREATE TABLE IF NOT EXISTS initiatives (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  description TEXT,
  owner_id TEXT,
  state TEXT NOT NULL DEFAULT 'planned',
  visibility TEXT NOT NULL DEFAULT 'workspace',
  parent_id TEXT REFERENCES initiatives(id) ON DELETE SET NULL,
  start_at TEXT,
  target_at TEXT,
  archived_at TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  version INTEGER NOT NULL DEFAULT 1
);

CREATE TABLE IF NOT EXISTS initiative_projects (
  initiative_id TEXT NOT NULL REFERENCES initiatives(id) ON DELETE CASCADE,
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  added_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  PRIMARY KEY (initiative_id, project_id)
);

CREATE TABLE IF NOT EXISTS initiative_teams (
  initiative_id TEXT NOT NULL REFERENCES initiatives(id) ON DELETE CASCADE,
  team_id TEXT NOT NULL REFERENCES teams(id) ON DELETE CASCADE,
  PRIMARY KEY (initiative_id, team_id)
);

CREATE INDEX IF NOT EXISTS idx_initiatives_parent ON initiatives(parent_id);
CREATE INDEX IF NOT EXISTS idx_initiatives_state ON initiatives(state);
CREATE INDEX IF NOT EXISTS idx_initiative_projects_project ON initiative_projects(project_id);
CREATE INDEX IF NOT EXISTS idx_initiative_teams_team ON initiative_teams(team_id);
