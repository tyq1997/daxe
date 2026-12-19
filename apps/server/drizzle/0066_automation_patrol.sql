CREATE TABLE automation_patrol_configs (
  team_id TEXT PRIMARY KEY REFERENCES teams(id) ON DELETE CASCADE,
  owner_id TEXT NOT NULL,
  settings TEXT NOT NULL,
  enabled INTEGER NOT NULL DEFAULT 0,
  next_at INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE automation_patrol_tasks (
  issue_id TEXT PRIMARY KEY REFERENCES issues(id) ON DELETE CASCADE,
  team_id TEXT NOT NULL REFERENCES teams(id) ON DELETE CASCADE,
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  phase TEXT NOT NULL,
  data TEXT NOT NULL
);
CREATE INDEX automation_patrol_tasks_team ON automation_patrol_tasks(team_id, phase);

CREATE TABLE automation_patrol_log (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  team_id TEXT NOT NULL REFERENCES teams(id) ON DELETE CASCADE,
  project_id TEXT,
  issue_id TEXT,
  action TEXT NOT NULL,
  detail TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE INDEX automation_patrol_log_team ON automation_patrol_log(team_id, id DESC);
