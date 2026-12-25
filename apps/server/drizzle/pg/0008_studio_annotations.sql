-- TAN-11268：Daxe Studio 页面元素多点批注队列表（PostgreSQL 对齐）。
-- 遵循 ADR-0006 §3 租户规则：包含 team_id UUID NOT NULL REFERENCES teams(id) 与首列索引。

CREATE TABLE IF NOT EXISTS studio_annotations (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  team_id UUID NOT NULL REFERENCES teams(id) ON DELETE CASCADE,
  studio_project_id UUID NOT NULL REFERENCES studio_projects(id) ON DELETE CASCADE,
  project_id UUID REFERENCES projects(id) ON DELETE SET NULL,
  session_id UUID,
  route TEXT NOT NULL DEFAULT '/',
  status TEXT NOT NULL DEFAULT 'pending',
  severity TEXT NOT NULL DEFAULT 'issue',
  comment TEXT NOT NULL,
  resolution_note TEXT,
  element_json JSONB NOT NULL,
  screenshot_asset_id TEXT,
  author_type TEXT NOT NULL DEFAULT 'user',
  author_id TEXT,
  resolved_by TEXT,
  resolved_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  version INTEGER NOT NULL DEFAULT 1,
  CONSTRAINT studio_annotations_status_check CHECK (status IN ('pending', 'in_progress', 'resolved', 'dismissed')),
  CONSTRAINT studio_annotations_severity_check CHECK (severity IN ('info', 'suggestion', 'issue', 'blocker')),
  CONSTRAINT studio_annotations_author_type_check CHECK (author_type IN ('user', 'agent'))
);

CREATE INDEX IF NOT EXISTS idx_studio_annotations_team ON studio_annotations (team_id, status, updated_at);
CREATE INDEX IF NOT EXISTS idx_studio_annotations_project ON studio_annotations (studio_project_id, status, updated_at);
CREATE INDEX IF NOT EXISTS idx_studio_annotations_route ON studio_annotations (studio_project_id, route, created_at);
