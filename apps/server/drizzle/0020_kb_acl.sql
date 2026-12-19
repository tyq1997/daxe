-- TAN-9899：知识库集合的团队 ACL（最小权限：无记录即不可读）。
CREATE TABLE IF NOT EXISTS kb_collection_acl (
  collection_id TEXT NOT NULL REFERENCES kb_collections(id) ON DELETE CASCADE,
  team_id TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  PRIMARY KEY (collection_id, team_id)
);
CREATE INDEX IF NOT EXISTS idx_kb_acl_team ON kb_collection_acl (team_id);
