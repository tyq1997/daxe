-- TAN-11011：事项标签组与团队继承
-- 旧标签只迁移归属（labels.group_id），保留原 label id 与 issue_labels.label_id，
-- 因此历史事项的标识和筛选条件都不变。全局组（team_id IS NULL）被所有团队继承。

CREATE TABLE IF NOT EXISTS label_groups (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  team_id TEXT REFERENCES teams(id) ON DELETE SET NULL,
  position INTEGER NOT NULL DEFAULT 0,
  is_exclusive INTEGER NOT NULL DEFAULT 0 CHECK (is_exclusive IN (0, 1)),
  is_active INTEGER NOT NULL DEFAULT 1 CHECK (is_active IN (0, 1)),
  replaces_group_id TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  version INTEGER NOT NULL DEFAULT 1
);
CREATE UNIQUE INDEX IF NOT EXISTS label_groups_team_name_unique
  ON label_groups(team_id, name);
CREATE INDEX IF NOT EXISTS idx_label_groups_team ON label_groups(team_id);

ALTER TABLE labels ADD COLUMN group_id TEXT REFERENCES label_groups(id) ON DELETE SET NULL;
CREATE INDEX IF NOT EXISTS idx_labels_group ON labels(group_id);

-- 回填：全局标签与每个团队各建一个「通用」组，旧标签按原作用域挂进去。
INSERT INTO label_groups (id, name, team_id, position, is_exclusive, is_active)
SELECT 'lgrp-' || COALESCE(s.team_id, 'global') || '-general', '通用', s.team_id, 0, 0, 1
FROM (
  SELECT DISTINCT l.team_id AS team_id
  FROM labels l
  LEFT JOIN teams t ON t.id = l.team_id
  WHERE l.team_id IS NULL OR t.id IS NOT NULL
) s
WHERE NOT EXISTS (
  SELECT 1 FROM label_groups g
  WHERE (g.team_id IS NULL AND s.team_id IS NULL) OR g.team_id = s.team_id
);

UPDATE labels
SET group_id = 'lgrp-' || COALESCE(labels.team_id, 'global') || '-general'
WHERE group_id IS NULL;
