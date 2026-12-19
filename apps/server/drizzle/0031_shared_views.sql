-- TAN-11010：可共享自定义视图
-- 旧视图（0004_views.sql）没有所有者/范围概念：升级后按工作区范围处理，
-- 保留 config 不动且允许原设备继续编辑，避免历史保存视图丢失。

ALTER TABLE views ADD COLUMN scope TEXT NOT NULL DEFAULT 'workspace';
ALTER TABLE views ADD COLUMN owner_id TEXT;
ALTER TABLE views ADD COLUMN team_id TEXT;
ALTER TABLE views ADD COLUMN shared INTEGER NOT NULL DEFAULT 0;
ALTER TABLE views ADD COLUMN share_token TEXT;

CREATE UNIQUE INDEX IF NOT EXISTS idx_views_share_token ON views (share_token) WHERE share_token IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_views_scope_team ON views (scope, team_id);
CREATE INDEX IF NOT EXISTS idx_views_owner ON views (owner_id);

CREATE TABLE IF NOT EXISTS view_favorites (
  user_id TEXT NOT NULL,
  view_id TEXT NOT NULL REFERENCES views(id) ON DELETE CASCADE,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  PRIMARY KEY (user_id, view_id)
);

-- 明确旧数据的语义：工作区可见、无专属所有者（本地设备仍可编辑）。
UPDATE views SET scope = 'workspace', owner_id = NULL, shared = 0, share_token = NULL
WHERE owner_id IS NULL AND scope = 'workspace' AND config IS NOT NULL;
