-- TAN-9890 / M7-3：资源级权限审计。
-- 兼容历史库：先确保表存在，再用 ALTER 补齐列（避免 IF NOT EXISTS 跳过建表导致列缺失）。
CREATE TABLE IF NOT EXISTS audit_log (id TEXT PRIMARY KEY);

ALTER TABLE audit_log ADD COLUMN team_id TEXT NOT NULL DEFAULT '';
ALTER TABLE audit_log ADD COLUMN actor_type TEXT NOT NULL DEFAULT 'user';
ALTER TABLE audit_log ADD COLUMN actor_id TEXT NOT NULL DEFAULT '';
ALTER TABLE audit_log ADD COLUMN action TEXT NOT NULL DEFAULT '';
ALTER TABLE audit_log ADD COLUMN resource_type TEXT NOT NULL DEFAULT '';
ALTER TABLE audit_log ADD COLUMN resource_id TEXT NOT NULL DEFAULT '';
ALTER TABLE audit_log ADD COLUMN before_json TEXT;
ALTER TABLE audit_log ADD COLUMN after_json TEXT;
ALTER TABLE audit_log ADD COLUMN created_at TEXT NOT NULL DEFAULT '';

CREATE INDEX IF NOT EXISTS idx_audit_resource ON audit_log (resource_type, resource_id, created_at);
CREATE INDEX IF NOT EXISTS idx_audit_team ON audit_log (team_id, created_at);
CREATE INDEX IF NOT EXISTS idx_audit_actor ON audit_log (actor_id, created_at);