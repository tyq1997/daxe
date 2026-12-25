-- TAN-11271：Daxe Studio 用户模板市场、模板版本、远程模板市场源与自定义 DESIGN.md 视觉风格（PostgreSQL 对齐）。
-- 模板拥有私有/公开/团队可见性（team_id 可空），属于跨租户共享边界表，租户豁免见 tenant-check.ts。
-- 重复执行安全：CREATE TABLE/INDEX IF NOT EXISTS。

CREATE TABLE IF NOT EXISTS studio_template_registries (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  url TEXT NOT NULL,
  description TEXT,
  homepage TEXT,
  visibility TEXT NOT NULL DEFAULT 'private',
  owner_id TEXT,
  team_id UUID REFERENCES teams(id) ON DELETE SET NULL,
  enabled BOOLEAN NOT NULL DEFAULT true,
  last_synced_at TIMESTAMPTZ,
  last_sync_status TEXT,
  last_sync_error TEXT,
  template_count INTEGER NOT NULL DEFAULT 0,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT studio_template_registries_visibility_check CHECK (visibility IN ('private', 'team', 'public'))
);
CREATE INDEX IF NOT EXISTS idx_studio_template_registries_owner ON studio_template_registries (owner_id, updated_at);
CREATE INDEX IF NOT EXISTS idx_studio_template_registries_team ON studio_template_registries (team_id, updated_at);

CREATE TABLE IF NOT EXISTS studio_templates (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  version TEXT NOT NULL DEFAULT '1.0.0',
  project_type TEXT NOT NULL DEFAULT 'web',
  platforms_json JSONB NOT NULL DEFAULT '["web"]'::jsonb,
  adapter TEXT NOT NULL DEFAULT 'vite-web',
  preview_kind TEXT NOT NULL DEFAULT 'web',
  source_type TEXT NOT NULL DEFAULT 'upload_zip',
  visibility TEXT NOT NULL DEFAULT 'private',
  status TEXT NOT NULL DEFAULT 'published',
  category TEXT,
  tags_json JSONB NOT NULL DEFAULT '[]'::jsonb,
  author_json JSONB,
  license TEXT,
  homepage TEXT,
  preview_image TEXT,
  supports_design_preset BOOLEAN NOT NULL DEFAULT true,
  default_design_preset_id TEXT,
  variables_json JSONB NOT NULL DEFAULT '[]'::jsonb,
  files_root TEXT NOT NULL DEFAULT 'files',
  ignore_patterns_json JSONB NOT NULL DEFAULT '[]'::jsonb,
  post_scaffold_commands_json JSONB NOT NULL DEFAULT '[]'::jsonb,
  declarations_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  min_node_version TEXT,
  manifest_json JSONB NOT NULL,
  owner_id TEXT,
  team_id UUID REFERENCES teams(id) ON DELETE SET NULL,
  registry_id TEXT,
  external_id TEXT,
  usage_count INTEGER NOT NULL DEFAULT 0,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  revision INTEGER NOT NULL DEFAULT 1,
  CONSTRAINT studio_templates_project_type_check CHECK (project_type IN ('web', 'app', 'game', 'server', 'ai', 'custom')),
  CONSTRAINT studio_templates_preview_kind_check CHECK (preview_kind IN ('web', 'device-stream', 'window-capture', 'api-console')),
  CONSTRAINT studio_templates_source_type_check CHECK (source_type IN ('builtin', 'upload_zip', 'local_project', 'git_repo', 'registry_remote')),
  CONSTRAINT studio_templates_visibility_check CHECK (visibility IN ('private', 'team', 'public')),
  CONSTRAINT studio_templates_status_check CHECK (status IN ('draft', 'published', 'archived', 'disabled'))
);
CREATE INDEX IF NOT EXISTS idx_studio_templates_owner ON studio_templates (owner_id, updated_at);
CREATE INDEX IF NOT EXISTS idx_studio_templates_team ON studio_templates (team_id, updated_at);
CREATE INDEX IF NOT EXISTS idx_studio_templates_type ON studio_templates (project_type, visibility, updated_at);
CREATE INDEX IF NOT EXISTS idx_studio_templates_source ON studio_templates (source_type, updated_at);
CREATE INDEX IF NOT EXISTS idx_studio_templates_usage ON studio_templates (usage_count, updated_at);
CREATE INDEX IF NOT EXISTS idx_studio_templates_registry ON studio_templates (registry_id, external_id);

CREATE TABLE IF NOT EXISTS studio_template_versions (
  id TEXT PRIMARY KEY,
  template_id TEXT NOT NULL REFERENCES studio_templates(id) ON DELETE CASCADE,
  version TEXT NOT NULL,
  changelog TEXT,
  source_type TEXT NOT NULL,
  source_json JSONB NOT NULL,
  manifest_json JSONB NOT NULL,
  archive_id TEXT,
  sha256 TEXT,
  size_bytes INTEGER,
  file_count INTEGER,
  created_by TEXT,
  published_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS studio_template_versions_template_version_unique ON studio_template_versions (template_id, version);
CREATE INDEX IF NOT EXISTS idx_studio_template_versions_template ON studio_template_versions (template_id, published_at);

CREATE TABLE IF NOT EXISTS studio_design_presets (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  category TEXT NOT NULL DEFAULT 'custom',
  tags_json JSONB NOT NULL DEFAULT '[]'::jsonb,
  theme_mode TEXT NOT NULL DEFAULT 'both',
  source_type TEXT NOT NULL DEFAULT 'custom',
  visibility TEXT NOT NULL DEFAULT 'private',
  palette_json JSONB NOT NULL,
  typography_json JSONB NOT NULL,
  preview_swatches_json JSONB NOT NULL DEFAULT '[]'::jsonb,
  design_markdown TEXT NOT NULL,
  tailwind_theme_css TEXT,
  author TEXT,
  version TEXT NOT NULL DEFAULT '1.0.0',
  owner_id TEXT,
  team_id UUID REFERENCES teams(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT studio_design_presets_theme_mode_check CHECK (theme_mode IN ('light', 'dark', 'both')),
  CONSTRAINT studio_design_presets_visibility_check CHECK (visibility IN ('private', 'team', 'public'))
);
CREATE INDEX IF NOT EXISTS idx_studio_design_presets_owner ON studio_design_presets (owner_id, updated_at);
CREATE INDEX IF NOT EXISTS idx_studio_design_presets_team ON studio_design_presets (team_id, updated_at);
CREATE INDEX IF NOT EXISTS idx_studio_design_presets_visibility ON studio_design_presets (visibility, updated_at);
