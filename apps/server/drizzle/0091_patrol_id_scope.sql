-- TAN-11189: control, lease, report and receipt isolation per patrol.
--
-- Before this migration the control plane was keyed by team id, so a team with
-- two patrols shared one lease, one command id namespace and one report slot.
-- A new patrol could therefore inherit an old lease/command/report. Every row
-- is now keyed by patrol_id; legacy rows are attached to the enabled patrol (or
-- the most recent one) of their team exactly once.

CREATE TABLE automation_patrol_commands_v2 (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  team_id TEXT NOT NULL,
  patrol_id TEXT NOT NULL,
  command_id TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('start', 'pause', 'resume')),
  status TEXT NOT NULL CHECK (status IN ('submitted', 'waiting_computer', 'claimed', 'applied', 'superseded', 'failed')),
  actor_id TEXT NOT NULL,
  base_version INTEGER NOT NULL,
  result_version INTEGER NOT NULL,
  noop INTEGER NOT NULL DEFAULT 0,
  payload TEXT NOT NULL DEFAULT '{}',
  detail TEXT,
  lease_id TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  claimed_at TEXT,
  applied_at TEXT,
  UNIQUE (patrol_id, command_id)
);
INSERT INTO automation_patrol_commands_v2
  (seq, team_id, patrol_id, command_id, kind, status, actor_id, base_version, result_version,
   noop, payload, detail, lease_id, created_at, updated_at, claimed_at, applied_at)
SELECT old.seq, old.team_id,
  COALESCE(
    (SELECT c.id FROM automation_patrol_configs c WHERE c.id = old.team_id),
    (SELECT c.id FROM automation_patrol_configs c WHERE c.team_id = old.team_id
      ORDER BY c.enabled DESC, c.rowid DESC LIMIT 1),
    old.team_id
  ),
  old.command_id, old.kind, old.status, old.actor_id, old.base_version, old.result_version,
  old.noop, old.payload, old.detail, old.lease_id, old.created_at, old.updated_at,
  old.claimed_at, old.applied_at
FROM automation_patrol_commands old ORDER BY old.seq;
DROP TABLE automation_patrol_commands;
ALTER TABLE automation_patrol_commands_v2 RENAME TO automation_patrol_commands;
CREATE INDEX IF NOT EXISTS idx_automation_patrol_commands_patrol_seq
  ON automation_patrol_commands (patrol_id, seq DESC);
CREATE INDEX IF NOT EXISTS idx_automation_patrol_commands_lease
  ON automation_patrol_commands (patrol_id, lease_id, status);
CREATE INDEX IF NOT EXISTS idx_automation_patrol_commands_team_seq
  ON automation_patrol_commands (team_id, seq DESC);

CREATE TABLE automation_patrol_leases_v2 (
  patrol_id TEXT PRIMARY KEY,
  team_id TEXT NOT NULL,
  lease_id TEXT NOT NULL,
  device_id TEXT NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('active', 'released', 'expired')),
  acquired_at TEXT NOT NULL,
  heartbeat_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  released_at TEXT,
  updated_at TEXT NOT NULL
);
INSERT INTO automation_patrol_leases_v2
  (patrol_id, team_id, lease_id, device_id, state, acquired_at, heartbeat_at, expires_at,
   released_at, updated_at)
SELECT
  COALESCE(
    (SELECT c.id FROM automation_patrol_configs c WHERE c.id = old.team_id),
    (SELECT c.id FROM automation_patrol_configs c WHERE c.team_id = old.team_id
      ORDER BY c.enabled DESC, c.rowid DESC LIMIT 1),
    old.team_id
  ),
  old.team_id, old.lease_id, old.device_id, old.state, old.acquired_at, old.heartbeat_at,
  old.expires_at, old.released_at, old.updated_at
FROM automation_patrol_leases old;
DROP TABLE automation_patrol_leases;
ALTER TABLE automation_patrol_leases_v2 RENAME TO automation_patrol_leases;
CREATE UNIQUE INDEX IF NOT EXISTS idx_automation_patrol_leases_id
  ON automation_patrol_leases (lease_id);
CREATE INDEX IF NOT EXISTS idx_automation_patrol_leases_state
  ON automation_patrol_leases (state, expires_at);
CREATE INDEX IF NOT EXISTS idx_automation_patrol_leases_team
  ON automation_patrol_leases (team_id, state);

CREATE TABLE automation_patrol_reports_v2 (
  patrol_id TEXT PRIMARY KEY,
  team_id TEXT NOT NULL REFERENCES teams(id) ON DELETE CASCADE,
  device_id TEXT NOT NULL,
  state TEXT NOT NULL,
  next_at INTEGER,
  roles TEXT NOT NULL DEFAULT '[]',
  tasks TEXT NOT NULL DEFAULT '[]',
  sessions TEXT NOT NULL DEFAULT '[]',
  last_log_id INTEGER NOT NULL DEFAULT 0,
  updated_at TEXT NOT NULL
);
INSERT INTO automation_patrol_reports_v2
  (patrol_id, team_id, device_id, state, next_at, roles, tasks, sessions, last_log_id, updated_at)
SELECT
  COALESCE(
    NULLIF(old.patrol_id, ''),
    (SELECT c.id FROM automation_patrol_configs c WHERE c.id = old.patrol_id),
    (SELECT c.id FROM automation_patrol_configs c WHERE c.team_id = old.team_id
      ORDER BY c.enabled DESC, c.rowid DESC LIMIT 1),
    old.team_id
  ),
  old.team_id, old.device_id, old.state, old.next_at, old.roles, old.tasks, old.sessions,
  old.last_log_id, old.updated_at
FROM automation_patrol_reports old;
DROP TABLE automation_patrol_reports;
ALTER TABLE automation_patrol_reports_v2 RENAME TO automation_patrol_reports;
CREATE INDEX IF NOT EXISTS idx_automation_patrol_reports_device
  ON automation_patrol_reports (device_id, updated_at DESC);
CREATE INDEX IF NOT EXISTS idx_automation_patrol_reports_team
  ON automation_patrol_reports (team_id, updated_at DESC);

CREATE TABLE automation_patrol_report_logs_v2 (
  patrol_id TEXT NOT NULL,
  team_id TEXT NOT NULL REFERENCES teams(id) ON DELETE CASCADE,
  device_id TEXT NOT NULL,
  log_id INTEGER NOT NULL,
  cloud_log_id INTEGER NOT NULL,
  project_id TEXT,
  issue_id TEXT,
  action TEXT NOT NULL,
  detail TEXT NOT NULL,
  created_at TEXT NOT NULL,
  PRIMARY KEY (patrol_id, device_id, log_id)
);
INSERT INTO automation_patrol_report_logs_v2
  (patrol_id, team_id, device_id, log_id, cloud_log_id, project_id, issue_id, action, detail, created_at)
SELECT
  COALESCE(
    (SELECT r.patrol_id FROM automation_patrol_reports r
      WHERE r.team_id = old.team_id AND r.device_id = old.device_id),
    (SELECT c.id FROM automation_patrol_configs c WHERE c.team_id = old.team_id
      ORDER BY c.enabled DESC, c.rowid DESC LIMIT 1),
    old.team_id
  ),
  old.team_id, old.device_id, old.log_id, old.cloud_log_id, old.project_id, old.issue_id,
  old.action, old.detail, old.created_at
FROM automation_patrol_report_logs old;
DROP TABLE automation_patrol_report_logs;
ALTER TABLE automation_patrol_report_logs_v2 RENAME TO automation_patrol_report_logs;
CREATE INDEX IF NOT EXISTS idx_automation_patrol_report_logs_page
  ON automation_patrol_report_logs (patrol_id, device_id, log_id DESC);

ALTER TABLE automation_patrol_log ADD COLUMN patrol_id TEXT;
UPDATE automation_patrol_log
   SET patrol_id = COALESCE(
     (SELECT c.id FROM automation_patrol_configs c WHERE c.id = automation_patrol_log.team_id),
     (SELECT c.id FROM automation_patrol_configs c WHERE c.team_id = automation_patrol_log.team_id
       ORDER BY c.enabled DESC, c.rowid DESC LIMIT 1),
     automation_patrol_log.team_id
   )
 WHERE patrol_id IS NULL;
CREATE INDEX IF NOT EXISTS idx_automation_patrol_log_patrol
  ON automation_patrol_log (patrol_id, id DESC);
