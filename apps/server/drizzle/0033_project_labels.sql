-- TAN-11015：项目标签独立作用域（团队 / 工作区）与项目-标签关联，区别于事项标签 labels/issue_labels。
CREATE TABLE IF NOT EXISTS project_labels (
  id          TEXT PRIMARY KEY,
  name        TEXT NOT NULL,
  color       TEXT NOT NULL DEFAULT '#6B6B72',
  description TEXT,
  team_id     TEXT REFERENCES teams(id) ON DELETE CASCADE,
  is_active   INTEGER NOT NULL DEFAULT 1,
  created_at  TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  updated_at  TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  version     INTEGER NOT NULL DEFAULT 1
);
-- 团队内唯一；工作区标签（team_id IS NULL）由服务层按全局判重。
CREATE UNIQUE INDEX IF NOT EXISTS project_labels_team_name_unique ON project_labels(team_id, name);
CREATE INDEX IF NOT EXISTS idx_project_labels_team ON project_labels(team_id, is_active);

CREATE TABLE IF NOT EXISTS project_label_links (
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  label_id   TEXT NOT NULL REFERENCES project_labels(id) ON DELETE CASCADE,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  PRIMARY KEY (project_id, label_id)
);
CREATE INDEX IF NOT EXISTS idx_project_label_links_label ON project_label_links(label_id, project_id);

-- 项目归档（区别于事项 archived_at）；归档项目默认不出现在工作区/团队列表。
ALTER TABLE projects ADD COLUMN archived_at TEXT;
CREATE INDEX IF NOT EXISTS idx_projects_archived ON projects(archived_at);
