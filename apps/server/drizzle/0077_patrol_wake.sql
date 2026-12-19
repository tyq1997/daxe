-- TAN-11158：轮巡唤醒事件 outbox。
-- 依赖变化来自任意写入方（HTTP、MCP、调度器、轮巡自己），用触发器把事件按团队落库，
-- 服务端轮询后合并为一次扫描。事件只用于提前唤醒，权威状态仍以 issues / issue_relations 为准。
-- 只为已启用的轮巡团队记账：暂停期间不需要积压事件，恢复时会做一次全量复核。
CREATE TABLE IF NOT EXISTS automation_patrol_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  team_id TEXT NOT NULL,
  issue_id TEXT,
  kind TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_automation_patrol_events_team_id
  ON automation_patrol_events (team_id, id);

CREATE TRIGGER IF NOT EXISTS automation_patrol_events_issue_insert
AFTER INSERT ON issues
WHEN EXISTS (SELECT 1 FROM automation_patrol_configs c WHERE c.team_id = new.team_id AND c.enabled = 1)
BEGIN
  INSERT INTO automation_patrol_events (team_id, issue_id, kind, created_at)
  VALUES (new.team_id, new.id, 'issue.created', strftime('%Y-%m-%dT%H:%M:%fZ', 'now'));
END;

CREATE TRIGGER IF NOT EXISTS automation_patrol_events_issue_state
AFTER UPDATE OF state ON issues
WHEN old.state <> new.state
  AND EXISTS (SELECT 1 FROM automation_patrol_configs c WHERE c.team_id = new.team_id AND c.enabled = 1)
BEGIN
  INSERT INTO automation_patrol_events (team_id, issue_id, kind, created_at)
  VALUES (new.team_id, new.id, 'issue.state', strftime('%Y-%m-%dT%H:%M:%fZ', 'now'));
END;

CREATE TRIGGER IF NOT EXISTS automation_patrol_events_relation_insert
AFTER INSERT ON issue_relations
BEGIN
  INSERT INTO automation_patrol_events (team_id, issue_id, kind, created_at)
  SELECT i.team_id, i.id, 'dependency.changed', strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
    FROM issues i
   WHERE i.id IN (new.issue_id, new.related_issue_id)
     AND EXISTS (SELECT 1 FROM automation_patrol_configs c WHERE c.team_id = i.team_id AND c.enabled = 1);
END;

CREATE TRIGGER IF NOT EXISTS automation_patrol_events_relation_delete
AFTER DELETE ON issue_relations
BEGIN
  INSERT INTO automation_patrol_events (team_id, issue_id, kind, created_at)
  SELECT i.team_id, i.id, 'dependency.changed', strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
    FROM issues i
   WHERE i.id IN (old.issue_id, old.related_issue_id)
     AND EXISTS (SELECT 1 FROM automation_patrol_configs c WHERE c.team_id = i.team_id AND c.enabled = 1);
END;
