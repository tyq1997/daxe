-- TAN-11016：项目依赖关系（有向边）。
-- 规范方向：project_id 被 depends_on_project_id 阻塞（project_id 依赖 depends_on_project_id）。
-- 反向（blocks）由查询派生，因此同一关系在两端查询时方向天然一致。
CREATE TABLE IF NOT EXISTS project_dependencies (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  depends_on_project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  created_by_id TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  CHECK (project_id <> depends_on_project_id)
);

-- 唯一约束覆盖规范方向；服务层额外拒绝反向重复，避免 A↔B 两条等价边。
CREATE UNIQUE INDEX IF NOT EXISTS project_dependencies_unique
  ON project_dependencies (project_id, depends_on_project_id);
CREATE INDEX IF NOT EXISTS idx_project_dependencies_depends_on
  ON project_dependencies (depends_on_project_id);

-- 时间线：依赖变更写入项目动态流，以 kind 区分普通更新。
ALTER TABLE project_updates ADD COLUMN kind TEXT NOT NULL DEFAULT 'update';
CREATE INDEX IF NOT EXISTS idx_project_updates_kind
  ON project_updates (project_id, kind, created_at);
