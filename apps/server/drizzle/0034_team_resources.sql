-- TAN-11006：团队主页文档与资源关联。
-- 只存“关联”，不复制/删除源文档；kb/project 断链时在读取时提示。
CREATE TABLE IF NOT EXISTS team_resources (
  id TEXT PRIMARY KEY,
  team_id TEXT NOT NULL REFERENCES teams(id) ON DELETE CASCADE,
  kind TEXT NOT NULL CHECK (kind IN ('kb', 'link', 'project')),
  ref_id TEXT NOT NULL,
  title TEXT NOT NULL,
  url TEXT NOT NULL DEFAULT '',
  group_name TEXT NOT NULL DEFAULT '资源',
  sort_order INTEGER NOT NULL DEFAULT 0,
  created_by TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  UNIQUE (team_id, kind, ref_id)
);

CREATE INDEX IF NOT EXISTS idx_team_resources_team_order ON team_resources (team_id, sort_order, created_at);
