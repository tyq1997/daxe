-- TAN-11004 返修：放开 issues.state 的固定六值 CHECK，支持团队自定义状态 key。
-- 注意：migrate.ts 在事务开始前切换 PRAGMA foreign_keys=OFF，
-- 否则 DROP 旧 issues 表会触发子表的 ON DELETE CASCADE/SET NULL，丢失关联数据。
-- 重建时保留 rowid、全部列、索引与自引用/子表外键指向。

-- FTS 触发器随旧表重命名；先移除，迁移末尾由 installFts() 幂等重建并回填。
DROP TRIGGER IF EXISTS issues_fts_insert;
DROP TRIGGER IF EXISTS issues_fts_update;
DROP TRIGGER IF EXISTS issues_fts_delete;
DROP TABLE IF EXISTS issue_fts;

PRAGMA legacy_alter_table = ON;
ALTER TABLE issues RENAME TO issues_old;

CREATE TABLE issues (
  id TEXT PRIMARY KEY,
  identifier TEXT NOT NULL UNIQUE,
  title TEXT NOT NULL,
  description TEXT,
  state TEXT NOT NULL DEFAULT 'backlog',
  priority TEXT NOT NULL DEFAULT 'none' CHECK (priority IN ('none', 'low', 'medium', 'high', 'urgent')),
  assignee_type TEXT CHECK (assignee_type IN ('user', 'agent')),
  assignee_id TEXT,
  creator_type TEXT NOT NULL CHECK (creator_type IN ('user', 'agent')),
  creator_id TEXT NOT NULL,
  team_id TEXT NOT NULL REFERENCES teams(id) ON DELETE RESTRICT,
  project_id TEXT REFERENCES projects(id) ON DELETE SET NULL,
  milestone_id TEXT,
  cycle_id TEXT,
  parent_id TEXT REFERENCES issues(id) ON DELETE SET NULL,
  estimate INTEGER CHECK (estimate IS NULL OR estimate BETWEEN 0 AND 100),
  due_at TEXT,
  archived_at TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  version INTEGER NOT NULL DEFAULT 1 CHECK (version >= 1),
  sort_order INTEGER NOT NULL DEFAULT 0,
  CHECK ((assignee_type IS NULL AND assignee_id IS NULL) OR (assignee_type IS NOT NULL AND assignee_id IS NOT NULL))
);

INSERT INTO issues
  (rowid, id, identifier, title, description, state, priority, assignee_type, assignee_id,
   creator_type, creator_id, team_id, project_id, milestone_id, cycle_id, parent_id,
   estimate, due_at, archived_at, created_at, updated_at, version, sort_order)
SELECT
  rowid, id, identifier, title, description, state, priority, assignee_type, assignee_id,
  creator_type, creator_id, team_id, project_id, milestone_id, cycle_id, parent_id,
  estimate, due_at, archived_at, created_at, updated_at, version, sort_order
FROM issues_old;

DROP TABLE issues_old;
PRAGMA legacy_alter_table = OFF;

CREATE INDEX IF NOT EXISTS idx_issues_team_state ON issues (team_id, state);
CREATE INDEX IF NOT EXISTS idx_issues_project ON issues (project_id);
CREATE INDEX IF NOT EXISTS idx_issues_assignee ON issues (assignee_type, assignee_id);
CREATE INDEX IF NOT EXISTS idx_issues_updated ON issues (updated_at);
