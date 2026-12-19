-- TAN-11004：团队工作流状态配置（类别/顺序/默认值/停用替换）
-- workflow_states 原为只写不读的字典表，本迁移补齐团队级配置字段并为所有团队回填默认状态。

ALTER TABLE workflow_states ADD COLUMN is_active INTEGER NOT NULL DEFAULT 1 CHECK (is_active IN (0, 1));
ALTER TABLE workflow_states ADD COLUMN is_default INTEGER NOT NULL DEFAULT 0 CHECK (is_default IN (0, 1));
ALTER TABLE workflow_states ADD COLUMN replaces_key TEXT;

-- 每个团队最多一个默认状态（部分唯一索引）。
CREATE UNIQUE INDEX IF NOT EXISTS workflow_states_team_default_unique
  ON workflow_states(team_id) WHERE is_default = 1;

-- 回填：为尚无状态的团队补齐默认六态（含顺序、类别、颜色）。
INSERT INTO workflow_states
  (id, team_id, key, name, category, position, color, is_active, is_default)
SELECT
  'ws-' || t.id || '-' || s.key,
  t.id,
  s.key,
  s.name,
  s.category,
  s.position,
  s.color,
  1,
  CASE WHEN s.key = 'backlog' THEN 1 ELSE 0 END
FROM teams t
CROSS JOIN (
  SELECT 'backlog' AS key, 'Backlog' AS name, 'backlog' AS category, 0 AS position, '#8A8F98' AS color
  UNION ALL SELECT 'todo', 'Todo', 'unstarted', 1, '#6B6B72'
  UNION ALL SELECT 'in_progress', 'In Progress', 'started', 2, '#F2C94C'
  UNION ALL SELECT 'in_review', 'In Review', 'started', 3, '#5E6AD2'
  UNION ALL SELECT 'done', 'Done', 'completed', 4, '#27AE60'
  UNION ALL SELECT 'canceled', 'Canceled', 'canceled', 5, '#EB5757'
) s
WHERE NOT EXISTS (SELECT 1 FROM workflow_states ws WHERE ws.team_id = t.id);

-- 旧库已有状态但未设置默认值的团队，把 backlog 设为默认。
UPDATE workflow_states
SET is_default = 1
WHERE key = 'backlog'
  AND is_default = 0
  AND team_id NOT IN (SELECT team_id FROM workflow_states WHERE is_default = 1);
