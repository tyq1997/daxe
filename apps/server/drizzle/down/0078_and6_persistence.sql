-- AND-6 回滚：删除变更账本与成员角色/软删除字段，恢复到 0077 的 schema。
-- 由 node src/db/migrate.ts --rollback 在事务内执行。

DROP INDEX IF EXISTS idx_entity_changes_project;
DROP INDEX IF EXISTS idx_entity_changes_team;
DROP INDEX IF EXISTS idx_entity_changes_entity;
DROP TABLE IF EXISTS entity_changes;

DROP INDEX IF EXISTS idx_issue_relations_active;
DROP INDEX IF EXISTS idx_comments_issue_active;

ALTER TABLE issue_relations DROP COLUMN version;
ALTER TABLE issue_relations DROP COLUMN updated_at;
ALTER TABLE issue_relations DROP COLUMN deleted_by;
ALTER TABLE issue_relations DROP COLUMN deleted_at;

ALTER TABLE comments DROP COLUMN deleted_by;
ALTER TABLE comments DROP COLUMN deleted_at;

ALTER TABLE project_members DROP COLUMN updated_at;
ALTER TABLE project_members DROP COLUMN version;
ALTER TABLE project_members DROP COLUMN role;
