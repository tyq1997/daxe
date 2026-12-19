-- 回滚多轮巡：每个团队只保留一条轮巡（优先保留启用中的那条）。
DROP TRIGGER IF EXISTS automation_patrol_events_issue_insert;
DROP TRIGGER IF EXISTS automation_patrol_events_issue_state;
DROP TRIGGER IF EXISTS automation_patrol_events_relation_insert;
DROP TRIGGER IF EXISTS automation_patrol_events_relation_delete;
DROP INDEX IF EXISTS automation_patrol_configs_team;
CREATE TABLE automation_patrol_configs_v1 (
  team_id TEXT PRIMARY KEY REFERENCES teams(id) ON DELETE CASCADE,
  owner_id TEXT NOT NULL,
  settings TEXT NOT NULL,
  enabled INTEGER NOT NULL DEFAULT 0,
  next_at INTEGER NOT NULL DEFAULT 0
);
INSERT OR IGNORE INTO automation_patrol_configs_v1(team_id, owner_id, settings, enabled, next_at)
  SELECT team_id, owner_id, settings, enabled, next_at FROM automation_patrol_configs
  ORDER BY enabled DESC, rowid DESC;
DROP TABLE automation_patrol_configs;
ALTER TABLE automation_patrol_configs_v1 RENAME TO automation_patrol_configs;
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
