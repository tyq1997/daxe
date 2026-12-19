-- 多轮巡：轮巡配置改为按轮巡 id 区分（同一团队可并存多条），并支持自定义名称。
-- SQLite 在 DROP 被触发器引用的表时会直接报错，所以先移除 outbox 触发器，重建完再装回去。
DROP TRIGGER IF EXISTS automation_patrol_events_issue_insert;
DROP TRIGGER IF EXISTS automation_patrol_events_issue_state;
DROP TRIGGER IF EXISTS automation_patrol_events_relation_insert;
DROP TRIGGER IF EXISTS automation_patrol_events_relation_delete;
CREATE TABLE automation_patrol_configs_v2 (
  id TEXT PRIMARY KEY,
  team_id TEXT NOT NULL REFERENCES teams(id) ON DELETE CASCADE,
  name TEXT NOT NULL DEFAULT '',
  owner_id TEXT NOT NULL,
  settings TEXT NOT NULL,
  enabled INTEGER NOT NULL DEFAULT 0,
  next_at INTEGER NOT NULL DEFAULT 0
);
INSERT INTO automation_patrol_configs_v2(id, team_id, name, owner_id, settings, enabled, next_at)
  SELECT 'patrol-' || team_id, team_id, '', owner_id, settings, enabled, next_at FROM automation_patrol_configs;
DROP TABLE automation_patrol_configs;
ALTER TABLE automation_patrol_configs_v2 RENAME TO automation_patrol_configs;
CREATE INDEX automation_patrol_configs_team ON automation_patrol_configs(team_id);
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
