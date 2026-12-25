-- TAN-11268：Daxe Studio 页面元素多点批注队列表（SQLite）。
-- 支持 pending / in_progress / resolved / dismissed 状态流转，供后续 S7 MCP 读取并核销。

CREATE TABLE IF NOT EXISTS studio_annotations (
  id TEXT PRIMARY KEY,
  studio_project_id TEXT NOT NULL REFERENCES studio_projects(id) ON DELETE CASCADE,
  project_id TEXT REFERENCES projects(id) ON DELETE SET NULL,
  team_id TEXT,
  session_id TEXT,
  route TEXT NOT NULL DEFAULT '/',
  status TEXT NOT NULL DEFAULT 'pending'
    CHECK (status IN ('pending', 'in_progress', 'resolved', 'dismissed')),
  severity TEXT NOT NULL DEFAULT 'issue'
    CHECK (severity IN ('info', 'suggestion', 'issue', 'blocker')),
  comment TEXT NOT NULL,
  resolution_note TEXT,
  element_json TEXT NOT NULL,
  screenshot_asset_id TEXT,
  author_type TEXT NOT NULL DEFAULT 'user'
    CHECK (author_type IN ('user', 'agent')),
  author_id TEXT,
  resolved_by TEXT,
  resolved_at TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  version INTEGER NOT NULL DEFAULT 1
);

CREATE INDEX IF NOT EXISTS idx_studio_annotations_project
  ON studio_annotations (studio_project_id, status, updated_at);
CREATE INDEX IF NOT EXISTS idx_studio_annotations_route
  ON studio_annotations (studio_project_id, route, created_at);
CREATE INDEX IF NOT EXISTS idx_studio_annotations_team
  ON studio_annotations (team_id, status, updated_at);
