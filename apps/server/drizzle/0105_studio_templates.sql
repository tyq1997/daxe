-- TAN-11271：Daxe Studio 用户模板市场、模板版本、远程模板市场源与自定义 DESIGN.md 视觉风格（SQLite）。
-- 所有 DDL 均为幂等；模板内容文件落在受控本地目录（archives/<archiveId>.json），数据库只存元数据与来源描述。

CREATE TABLE IF NOT EXISTS studio_templates (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  version TEXT NOT NULL DEFAULT '1.0.0',
  project_type TEXT NOT NULL DEFAULT 'web'
    CHECK (project_type IN ('web', 'app', 'game', 'server', 'ai', 'custom')),
  platforms_json TEXT NOT NULL DEFAULT '["web"]',
  adapter TEXT NOT NULL DEFAULT 'vite-web',
  preview_kind TEXT NOT NULL DEFAULT 'web'
    CHECK (preview_kind IN ('web', 'device-stream', 'window-capture', 'api-console')),
  source_type TEXT NOT NULL DEFAULT 'upload_zip'
    CHECK (source_type IN ('builtin', 'upload_zip', 'local_project', 'git_repo', 'registry_remote')),
  visibility TEXT NOT NULL DEFAULT 'private'
    CHECK (visibility IN ('private', 'team', 'public')),
  status TEXT NOT NULL DEFAULT 'published'
    CHECK (status IN ('draft', 'published', 'archived', 'disabled')),
  category TEXT,
  tags_json TEXT NOT NULL DEFAULT '[]',
  author_json TEXT,
  license TEXT,
  homepage TEXT,
  preview_image TEXT,
  supports_design_preset INTEGER NOT NULL DEFAULT 1,
  default_design_preset_id TEXT,
  variables_json TEXT NOT NULL DEFAULT '[]',
  files_root TEXT NOT NULL DEFAULT 'files',
  ignore_patterns_json TEXT NOT NULL DEFAULT '[]',
  post_scaffold_commands_json TEXT NOT NULL DEFAULT '[]',
  declarations_json TEXT NOT NULL DEFAULT '{}',
  min_node_version TEXT,
  manifest_json TEXT NOT NULL,
  owner_id TEXT,
  team_id TEXT,
  registry_id TEXT,
  external_id TEXT,
  usage_count INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  revision INTEGER NOT NULL DEFAULT 1
);

CREATE INDEX IF NOT EXISTS idx_studio_templates_owner
  ON studio_templates (owner_id, updated_at);
CREATE INDEX IF NOT EXISTS idx_studio_templates_team
  ON studio_templates (team_id, updated_at);
CREATE INDEX IF NOT EXISTS idx_studio_templates_type
  ON studio_templates (project_type, visibility, updated_at);
CREATE INDEX IF NOT EXISTS idx_studio_templates_source
  ON studio_templates (source_type, updated_at);
CREATE INDEX IF NOT EXISTS idx_studio_templates_usage
  ON studio_templates (usage_count, updated_at);
CREATE INDEX IF NOT EXISTS idx_studio_templates_registry
  ON studio_templates (registry_id, external_id);

CREATE TABLE IF NOT EXISTS studio_template_versions (
  id TEXT PRIMARY KEY,
  template_id TEXT NOT NULL REFERENCES studio_templates(id) ON DELETE CASCADE,
  version TEXT NOT NULL,
  changelog TEXT,
  source_type TEXT NOT NULL,
  source_json TEXT NOT NULL,
  manifest_json TEXT NOT NULL,
  archive_id TEXT,
  sha256 TEXT,
  size_bytes INTEGER,
  file_count INTEGER,
  created_by TEXT,
  published_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);

CREATE UNIQUE INDEX IF NOT EXISTS studio_template_versions_template_version_unique
  ON studio_template_versions (template_id, version);
CREATE INDEX IF NOT EXISTS idx_studio_template_versions_template
  ON studio_template_versions (template_id, published_at);

CREATE TABLE IF NOT EXISTS studio_template_registries (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  url TEXT NOT NULL,
  description TEXT,
  homepage TEXT,
  visibility TEXT NOT NULL DEFAULT 'private'
    CHECK (visibility IN ('private', 'team', 'public')),
  owner_id TEXT,
  team_id TEXT,
  enabled INTEGER NOT NULL DEFAULT 1,
  last_synced_at TEXT,
  last_sync_status TEXT,
  last_sync_error TEXT,
  template_count INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);

CREATE INDEX IF NOT EXISTS idx_studio_template_registries_owner
  ON studio_template_registries (owner_id, updated_at);
CREATE INDEX IF NOT EXISTS idx_studio_template_registries_team
  ON studio_template_registries (team_id, updated_at);

CREATE TABLE IF NOT EXISTS studio_design_presets (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  category TEXT NOT NULL DEFAULT 'custom',
  tags_json TEXT NOT NULL DEFAULT '[]',
  theme_mode TEXT NOT NULL DEFAULT 'both'
    CHECK (theme_mode IN ('light', 'dark', 'both')),
  source_type TEXT NOT NULL DEFAULT 'custom',
  visibility TEXT NOT NULL DEFAULT 'private'
    CHECK (visibility IN ('private', 'team', 'public')),
  palette_json TEXT NOT NULL,
  typography_json TEXT NOT NULL,
  preview_swatches_json TEXT NOT NULL DEFAULT '[]',
  design_markdown TEXT NOT NULL,
  tailwind_theme_css TEXT,
  author TEXT,
  version TEXT NOT NULL DEFAULT '1.0.0',
  owner_id TEXT,
  team_id TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);

CREATE INDEX IF NOT EXISTS idx_studio_design_presets_owner
  ON studio_design_presets (owner_id, updated_at);
CREATE INDEX IF NOT EXISTS idx_studio_design_presets_team
  ON studio_design_presets (team_id, updated_at);
CREATE INDEX IF NOT EXISTS idx_studio_design_presets_visibility
  ON studio_design_presets (visibility, updated_at);
