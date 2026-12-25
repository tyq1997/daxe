-- TAN-11265：Daxe Studio 项目配置与运行会话表（SQLite）。
-- 所有 DDL 均幂等，可重复执行；不落盘明文密钥（.daxe/project.yaml 仅允许 secret:// 引用）。

CREATE TABLE IF NOT EXISTS studio_projects (
  id TEXT PRIMARY KEY,
  project_id TEXT REFERENCES projects(id) ON DELETE SET NULL,
  team_id TEXT,
  name TEXT NOT NULL,
  slug TEXT,
  workspace_path TEXT NOT NULL,
  project_type TEXT NOT NULL DEFAULT 'web'
    CHECK (project_type IN ('web', 'app', 'game', 'server', 'ai', 'custom')),
  preview_kind TEXT NOT NULL DEFAULT 'web'
    CHECK (preview_kind IN ('web', 'device-stream', 'window-capture', 'api-console')),
  adapter_id TEXT NOT NULL DEFAULT 'vite-web',
  config_summary_json TEXT NOT NULL DEFAULT '{}',
  config_hash TEXT,
  last_opened_at TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  version INTEGER NOT NULL DEFAULT 1
);

CREATE UNIQUE INDEX IF NOT EXISTS studio_projects_workspace_path_unique
  ON studio_projects (workspace_path);
CREATE INDEX IF NOT EXISTS idx_studio_projects_project
  ON studio_projects (project_id);
CREATE INDEX IF NOT EXISTS idx_studio_projects_team
  ON studio_projects (team_id, updated_at);
CREATE INDEX IF NOT EXISTS idx_studio_projects_type
  ON studio_projects (project_type, updated_at);

CREATE TABLE IF NOT EXISTS studio_sessions (
  id TEXT PRIMARY KEY,
  studio_project_id TEXT NOT NULL REFERENCES studio_projects(id) ON DELETE CASCADE,
  project_id TEXT REFERENCES projects(id) ON DELETE SET NULL,
  team_id TEXT,
  service_id TEXT NOT NULL DEFAULT 'web',
  adapter_id TEXT NOT NULL DEFAULT 'vite-web',
  worktree_id TEXT,
  target_device_id TEXT NOT NULL DEFAULT 'local',
  phase TEXT NOT NULL DEFAULT 'idle'
    CHECK (phase IN ('idle', 'preparing', 'installing', 'starting', 'ready', 'reloading', 'building', 'stopping', 'stopped', 'sleeping', 'error')),
  upstream_port INTEGER,
  proxy_port INTEGER,
  preview_url TEXT,
  session_nonce TEXT NOT NULL,
  pid INTEGER,
  last_error TEXT,
  started_at TEXT,
  stopped_at TEXT,
  last_active_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  version INTEGER NOT NULL DEFAULT 1
);

CREATE INDEX IF NOT EXISTS idx_studio_sessions_project
  ON studio_sessions (studio_project_id, service_id, updated_at);
CREATE INDEX IF NOT EXISTS idx_studio_sessions_team
  ON studio_sessions (team_id, phase, last_active_at);
CREATE INDEX IF NOT EXISTS idx_studio_sessions_phase
  ON studio_sessions (phase, last_active_at);
