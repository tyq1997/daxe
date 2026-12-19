-- AND-6：既有资源的持久化与版本控制。
--
-- - project_members：项目成员角色 + 行版本（角色变更走乐观锁）。
-- - comments / issue_relations：软删除标记，删除后仍保留行与变更记录。
-- - entity_changes：通用变更账本，业务写入与记录在同一事务内提交。
-- - 配套回滚脚本：drizzle/down/0078_and6_persistence.sql（node src/db/migrate.ts --rollback）。

ALTER TABLE project_members ADD COLUMN role TEXT NOT NULL DEFAULT 'member';
ALTER TABLE project_members ADD COLUMN version INTEGER NOT NULL DEFAULT 1;
ALTER TABLE project_members ADD COLUMN updated_at TEXT NOT NULL DEFAULT '';

-- 旧库：既有项目负责人回填为 owner，保证升级后成员角色与负责人语义一致。
UPDATE project_members
   SET role = 'owner'
 WHERE EXISTS (
   SELECT 1 FROM projects p
    WHERE p.id = project_members.project_id
      AND p.lead_id = project_members.user_id
 );

ALTER TABLE comments ADD COLUMN deleted_at TEXT;
ALTER TABLE comments ADD COLUMN deleted_by TEXT;

ALTER TABLE issue_relations ADD COLUMN deleted_at TEXT;
ALTER TABLE issue_relations ADD COLUMN deleted_by TEXT;
ALTER TABLE issue_relations ADD COLUMN updated_at TEXT NOT NULL DEFAULT '';
ALTER TABLE issue_relations ADD COLUMN version INTEGER NOT NULL DEFAULT 1;

CREATE INDEX IF NOT EXISTS idx_comments_issue_active
  ON comments (issue_id, created_at) WHERE deleted_at IS NULL;
CREATE INDEX IF NOT EXISTS idx_issue_relations_active
  ON issue_relations (issue_id, related_issue_id) WHERE deleted_at IS NULL;

CREATE TABLE entity_changes (
  id TEXT PRIMARY KEY,
  team_id TEXT NOT NULL DEFAULT '',
  project_id TEXT,
  entity_type TEXT NOT NULL,
  entity_id TEXT NOT NULL,
  action TEXT NOT NULL,
  version INTEGER NOT NULL DEFAULT 1,
  actor_type TEXT NOT NULL DEFAULT 'user',
  actor_id TEXT NOT NULL DEFAULT 'local-user',
  changes_json TEXT NOT NULL DEFAULT '[]',
  metadata_json TEXT NOT NULL DEFAULT '{}',
  created_at TEXT NOT NULL
);

CREATE INDEX idx_entity_changes_entity
  ON entity_changes (entity_type, entity_id, created_at);
CREATE INDEX idx_entity_changes_team
  ON entity_changes (team_id, created_at);
CREATE INDEX idx_entity_changes_project
  ON entity_changes (project_id, created_at);
