-- TAN-11011：事项标签组与团队继承。
-- 必须作为独立后续迁移：线上库已记录 0001_init.sql，直接改 0001 永远不会执行。
-- 旧标签只迁移归属（labels.group_id），保留原 label id 与 issue_labels.label_id，
-- 因此历史事项的标识和筛选条件都不变。

CREATE TABLE IF NOT EXISTS label_groups (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  name TEXT NOT NULL,
  team_id UUID REFERENCES teams(id) ON DELETE CASCADE,
  position INTEGER NOT NULL DEFAULT 0,
  is_exclusive BOOLEAN NOT NULL DEFAULT false,
  is_active BOOLEAN NOT NULL DEFAULT true,
  replaces_group_id UUID,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT label_groups_team_name_unique UNIQUE (team_id, name)
);
CREATE INDEX IF NOT EXISTS idx_label_groups_team ON label_groups (team_id);

ALTER TABLE labels ADD COLUMN IF NOT EXISTS group_id UUID REFERENCES label_groups(id) ON DELETE SET NULL;
CREATE INDEX IF NOT EXISTS idx_labels_group ON labels (group_id);

-- 回填：每个已有团队建一个「通用」组，旧标签按原团队挂进去。
INSERT INTO label_groups (name, team_id, position, is_exclusive, is_active)
SELECT '通用', s.team_id, 0, false, true
FROM (SELECT DISTINCT team_id FROM labels WHERE team_id IS NOT NULL) s
WHERE NOT EXISTS (
  SELECT 1 FROM label_groups g WHERE g.team_id = s.team_id AND g.name = '通用'
);

UPDATE labels l
SET group_id = g.id
FROM label_groups g
WHERE g.team_id = l.team_id AND g.name = '通用' AND l.group_id IS NULL;
