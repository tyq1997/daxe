-- 保存的 Issue 视图（TAN-9828）
-- config 用 JSON 文本存整份视图配置（分组/排序/密度/列/筛选），
-- 因为不同客户端的视图字段会演进，拆列反而频繁迁移。

CREATE TABLE IF NOT EXISTS views (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  config TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  version INTEGER NOT NULL DEFAULT 1 CHECK (version >= 1)
);

CREATE INDEX IF NOT EXISTS idx_views_name ON views (name);