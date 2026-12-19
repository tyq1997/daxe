-- TAN-11092 (UX06): append-only 事项状态账本。
-- 每条记录是该事项在发生写入时的真实状态快照（项目/里程碑/工作流类别/归档/删除），
-- 供进度序列按日回放。旧库无法从 activities 回放项目/里程碑归属，因此迁移时只写入
-- 当前状态作为「首个可靠快照」，不推测任何过去数值。
CREATE TABLE IF NOT EXISTS project_progress_events (
  id TEXT PRIMARY KEY,
  issue_id TEXT NOT NULL,
  team_id TEXT NOT NULL,
  project_id TEXT,
  previous_project_id TEXT,
  milestone_id TEXT,
  previous_milestone_id TEXT,
  state_category TEXT NOT NULL,
  archived INTEGER NOT NULL DEFAULT 0,
  deleted INTEGER NOT NULL DEFAULT 0,
  occurred_at TEXT NOT NULL,
  kind TEXT NOT NULL,
  actor_type TEXT,
  actor_id TEXT
);

CREATE INDEX IF NOT EXISTS idx_ppe_issue_time
  ON project_progress_events (issue_id, occurred_at, id);
CREATE INDEX IF NOT EXISTS idx_ppe_project_time
  ON project_progress_events (project_id, milestone_id, occurred_at);

-- 首次可靠快照：时间与当前统计口径（workflow_states.category）保持一致。
INSERT INTO project_progress_events (
  id, issue_id, team_id, project_id, previous_project_id,
  milestone_id, previous_milestone_id,
  state_category, archived, deleted, occurred_at, kind
)
SELECT
  lower(hex(randomblob(4))) || '-' || lower(hex(randomblob(2))) || '-' ||
  lower(hex(randomblob(2))) || '-' || lower(hex(randomblob(2))) || '-' ||
  lower(hex(randomblob(6))),
  i.id, i.team_id, i.project_id, NULL, i.milestone_id, NULL,
  COALESCE(
    ws.category,
    CASE
      WHEN i.state IN ('in_progress', 'in_review') THEN 'started'
      WHEN i.state = 'done' THEN 'completed'
      WHEN i.state = 'canceled' THEN 'canceled'
      ELSE 'unstarted'
    END
  ),
  CASE WHEN i.archived_at IS NULL THEN 0 ELSE 1 END,
  0,
  strftime('%Y-%m-%dT%H:%M:%fZ', 'now'),
  'snapshot'
FROM issues i
LEFT JOIN workflow_states ws ON ws.team_id = i.team_id AND ws.key = i.state;
