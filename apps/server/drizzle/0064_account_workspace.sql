-- The migration runner disables foreign keys outside the rebuild transaction.
PRAGMA legacy_alter_table = ON;
ALTER TABLE teams RENAME TO teams_before_account_keys;
CREATE TABLE teams (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  key TEXT NOT NULL,
  icon TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  version INTEGER NOT NULL DEFAULT 1 CHECK (version >= 1),
  timezone TEXT NOT NULL DEFAULT 'Asia/Shanghai',
  cycle_length_days INTEGER NOT NULL DEFAULT 14,
  triage_enabled INTEGER NOT NULL DEFAULT 0,
  template_field_policy TEXT NOT NULL DEFAULT '{"allowedFields":["title","description","state","priority","assigneeType","assigneeId","labelIds","projectId","estimate","dueAt"],"archivedFields":[]}',
  parent_team_id TEXT REFERENCES teams(id) ON DELETE SET NULL,
  inherit_states INTEGER NOT NULL DEFAULT 0 CHECK (inherit_states IN (0,1)),
  inherit_cycles INTEGER NOT NULL DEFAULT 0 CHECK (inherit_cycles IN (0,1)),
  inherit_labels INTEGER NOT NULL DEFAULT 0 CHECK (inherit_labels IN (0,1)),
  created_by TEXT NOT NULL DEFAULT 'local-user'
);
INSERT INTO teams (rowid, id, name, key, icon, created_at, updated_at, version,
  timezone, cycle_length_days, triage_enabled, template_field_policy, parent_team_id,
  inherit_states, inherit_cycles, inherit_labels, created_by)
SELECT t.rowid, t.id, t.name, t.key, t.icon, t.created_at, t.updated_at, t.version,
  t.timezone, t.cycle_length_days, t.triage_enabled, t.template_field_policy, t.parent_team_id,
  t.inherit_states, t.inherit_cycles, t.inherit_labels,
  COALESCE((SELECT m.user_id FROM memberships m WHERE m.team_id = t.id AND m.role = 'owner'
            ORDER BY m.created_at, m.user_id LIMIT 1), 'local-user')
FROM teams_before_account_keys t;
DROP TABLE teams_before_account_keys;
PRAGMA legacy_alter_table = OFF;
CREATE UNIQUE INDEX teams_creator_key_unique ON teams(created_by, key);
CREATE INDEX idx_teams_key ON teams(key);
CREATE INDEX idx_teams_parent ON teams(parent_team_id);
CREATE TRIGGER teams_no_self_parent BEFORE UPDATE OF parent_team_id ON teams
WHEN NEW.parent_team_id = NEW.id BEGIN SELECT RAISE(ABORT, 'team cannot be its own parent'); END;
CREATE TRIGGER teams_no_self_parent_insert BEFORE INSERT ON teams
WHEN NEW.parent_team_id = NEW.id BEGIN SELECT RAISE(ABORT, 'team cannot be its own parent'); END;

-- Imported issues can predate the per-team counters.
INSERT INTO issue_counters (team_id, next_value)
SELECT t.id, MAX(CAST(substr(i.identifier, length(t.key) + 2) AS INTEGER)) + 1
FROM teams t JOIN issues i ON i.team_id = t.id
WHERE i.identifier GLOB t.key || '-[0-9]*'
  AND substr(i.identifier, length(t.key) + 2) NOT GLOB '*[^0-9]*'
GROUP BY t.id
ON CONFLICT(team_id) DO UPDATE SET next_value = MAX(next_value, excluded.next_value);

ALTER TABLE agents ADD COLUMN owner_user_id TEXT NOT NULL DEFAULT 'local-user';
DROP INDEX IF EXISTS agents_preset_key_unique;
CREATE UNIQUE INDEX agents_owner_preset_unique ON agents(owner_user_id, preset_key) WHERE preset_key IS NOT NULL;
ALTER TABLE users ADD COLUMN central_account_id TEXT;
CREATE UNIQUE INDEX users_central_account_unique ON users(central_account_id) WHERE central_account_id IS NOT NULL;
ALTER TABLE users ADD COLUMN onboarding_state TEXT;
