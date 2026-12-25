-- TAN-11265：Daxe Studio 项目配置与运行会话表（PostgreSQL 对齐）。
-- 遵循 ADR-0006 §3 租户规则：所有业务表含 team_id UUID NOT NULL REFERENCES teams(id) 与首列索引。
-- 重复执行安全：CREATE TABLE/INDEX IF NOT EXISTS。

CREATE TABLE IF NOT EXISTS studio_projects (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  team_id UUID NOT NULL REFERENCES teams(id) ON DELETE CASCADE,
  project_id UUID REFERENCES projects(id) ON DELETE SET NULL,
  name TEXT NOT NULL,
  slug TEXT,
  workspace_path TEXT NOT NULL,
  project_type TEXT NOT NULL DEFAULT 'web',
  preview_kind TEXT NOT NULL DEFAULT 'web',
  adapter_id TEXT NOT NULL DEFAULT 'vite-web',
  config_summary_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  config_hash TEXT,
  last_opened_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  version INTEGER NOT NULL DEFAULT 1,
  CONSTRAINT studio_projects_type_check CHECK (project_type IN ('web', 'app', 'game', 'server', 'ai', 'custom')),
  CONSTRAINT studio_projects_preview_kind_check CHECK (preview_kind IN ('web', 'device-stream', 'window-capture', 'api-console'))
);
CREATE UNIQUE INDEX IF NOT EXISTS studio_projects_team_workspace_unique ON studio_projects (team_id, workspace_path);
CREATE INDEX IF NOT EXISTS idx_studio_projects_team ON studio_projects (team_id, updated_at);
CREATE INDEX IF NOT EXISTS idx_studio_projects_project ON studio_projects (project_id);
CREATE INDEX IF NOT EXISTS idx_studio_projects_type ON studio_projects (project_type, updated_at);

CREATE TABLE IF NOT EXISTS studio_sessions (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  team_id UUID NOT NULL REFERENCES teams(id) ON DELETE CASCADE,
  studio_project_id UUID NOT NULL REFERENCES studio_projects(id) ON DELETE CASCADE,
  project_id UUID REFERENCES projects(id) ON DELETE SET NULL,
  service_id TEXT NOT NULL DEFAULT 'web',
  adapter_id TEXT NOT NULL DEFAULT 'vite-web',
  worktree_id TEXT,
  target_device_id TEXT NOT NULL DEFAULT 'local',
  phase TEXT NOT NULL DEFAULT 'idle',
  upstream_port INTEGER,
  proxy_port INTEGER,
  preview_url TEXT,
  session_nonce TEXT NOT NULL,
  pid INTEGER,
  last_error TEXT,
  started_at TIMESTAMPTZ,
  stopped_at TIMESTAMPTZ,
  last_active_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  version INTEGER NOT NULL DEFAULT 1,
  CONSTRAINT studio_sessions_phase_check CHECK (phase IN ('idle', 'preparing', 'installing', 'starting', 'ready', 'reloading', 'building', 'stopping', 'stopped', 'sleeping', 'error'))
);
CREATE INDEX IF NOT EXISTS idx_studio_sessions_team ON studio_sessions (team_id, phase, last_active_at);
CREATE INDEX IF NOT EXISTS idx_studio_sessions_project ON studio_sessions (studio_project_id, service_id, updated_at);
CREATE INDEX IF NOT EXISTS idx_studio_sessions_phase ON studio_sessions (phase, last_active_at);
