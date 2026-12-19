-- Roll back TAN-11189 isolation. Rows are folded back to one row per team:
-- the newest command per (team, command), lease and report win.
DROP INDEX IF EXISTS idx_automation_patrol_commands_patrol_seq;
DROP INDEX IF EXISTS idx_automation_patrol_commands_lease;
DROP INDEX IF EXISTS idx_automation_patrol_commands_team_seq;
CREATE TABLE automation_patrol_commands_v1 (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  team_id TEXT NOT NULL,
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
  UNIQUE (team_id, command_id)
);
INSERT INTO automation_patrol_commands_v1
  (seq, team_id, command_id, kind, status, actor_id, base_version, result_version,
   noop, payload, detail, lease_id, created_at, updated_at, claimed_at, applied_at)
SELECT seq, team_id, command_id, kind, status, actor_id, base_version, result_version,
  noop, payload, detail, lease_id, created_at, updated_at, claimed_at, applied_at
FROM automation_patrol_commands
WHERE seq IN (SELECT max(seq) FROM automation_patrol_commands GROUP BY team_id, command_id)
ORDER BY seq;
DROP TABLE automation_patrol_commands;
ALTER TABLE automation_patrol_commands_v1 RENAME TO automation_patrol_commands;
CREATE INDEX IF NOT EXISTS idx_automation_patrol_commands_team_seq
  ON automation_patrol_commands (team_id, seq DESC);
CREATE INDEX IF NOT EXISTS idx_automation_patrol_commands_lease
  ON automation_patrol_commands (team_id, lease_id, status);

DROP INDEX IF EXISTS idx_automation_patrol_leases_id;
DROP INDEX IF EXISTS idx_automation_patrol_leases_state;
DROP INDEX IF EXISTS idx_automation_patrol_leases_team;
CREATE TABLE automation_patrol_leases_v1 (
  team_id TEXT PRIMARY KEY,
  lease_id TEXT NOT NULL,
  device_id TEXT NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('active', 'released', 'expired')),
  acquired_at TEXT NOT NULL,
  heartbeat_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  released_at TEXT,
  updated_at TEXT NOT NULL
);
INSERT INTO automation_patrol_leases_v1
  (team_id, lease_id, device_id, state, acquired_at, heartbeat_at, expires_at, released_at, updated_at)
SELECT team_id, lease_id, device_id, state, acquired_at, heartbeat_at, expires_at, released_at, updated_at
FROM automation_patrol_leases
WHERE patrol_id IN (
  SELECT patrol_id FROM automation_patrol_leases l
  WHERE l.updated_at = (SELECT max(x.updated_at) FROM automation_patrol_leases x WHERE x.team_id = l.team_id)
);
DROP TABLE automation_patrol_leases;
ALTER TABLE automation_patrol_leases_v1 RENAME TO automation_patrol_leases;
CREATE UNIQUE INDEX IF NOT EXISTS idx_automation_patrol_leases_id
  ON automation_patrol_leases (lease_id);
CREATE INDEX IF NOT EXISTS idx_automation_patrol_leases_state
  ON automation_patrol_leases (state, expires_at);

DROP INDEX IF EXISTS idx_automation_patrol_reports_device;
DROP INDEX IF EXISTS idx_automation_patrol_reports_team;
CREATE TABLE automation_patrol_reports_v1 (
  team_id TEXT PRIMARY KEY REFERENCES teams(id) ON DELETE CASCADE,
  patrol_id TEXT NOT NULL,
  device_id TEXT NOT NULL,
  state TEXT NOT NULL,
  next_at INTEGER,
  roles TEXT NOT NULL DEFAULT '[]',
  tasks TEXT NOT NULL DEFAULT '[]',
  sessions TEXT NOT NULL DEFAULT '[]',
  last_log_id INTEGER NOT NULL DEFAULT 0,
  updated_at TEXT NOT NULL
);
INSERT INTO automation_patrol_reports_v1
  (team_id, patrol_id, device_id, state, next_at, roles, tasks, sessions, last_log_id, updated_at)
SELECT team_id, patrol_id, device_id, state, next_at, roles, tasks, sessions, last_log_id, updated_at
FROM automation_patrol_reports
WHERE patrol_id IN (
  SELECT patrol_id FROM automation_patrol_reports r
  WHERE r.updated_at = (SELECT max(x.updated_at) FROM automation_patrol_reports x WHERE x.team_id = r.team_id)
);
DROP TABLE automation_patrol_reports;
ALTER TABLE automation_patrol_reports_v1 RENAME TO automation_patrol_reports;
CREATE INDEX IF NOT EXISTS idx_automation_patrol_reports_device
  ON automation_patrol_reports (device_id, updated_at DESC);

DROP INDEX IF EXISTS idx_automation_patrol_report_logs_page;
CREATE TABLE automation_patrol_report_logs_v1 (
  team_id TEXT NOT NULL REFERENCES teams(id) ON DELETE CASCADE,
  device_id TEXT NOT NULL,
  log_id INTEGER NOT NULL,
  cloud_log_id INTEGER NOT NULL,
  project_id TEXT,
  issue_id TEXT,
  action TEXT NOT NULL,
  detail TEXT NOT NULL,
  created_at TEXT NOT NULL,
  PRIMARY KEY (team_id, device_id, log_id)
);
INSERT INTO automation_patrol_report_logs_v1
  (team_id, device_id, log_id, cloud_log_id, project_id, issue_id, action, detail, created_at)
SELECT team_id, device_id, log_id, cloud_log_id, project_id, issue_id, action, detail, created_at
FROM automation_patrol_report_logs
WHERE (team_id, device_id, log_id) IN (
  SELECT team_id, device_id, max(log_id) FROM automation_patrol_report_logs GROUP BY team_id, device_id
);
DROP TABLE automation_patrol_report_logs;
ALTER TABLE automation_patrol_report_logs_v1 RENAME TO automation_patrol_report_logs;
CREATE INDEX IF NOT EXISTS idx_automation_patrol_report_logs_page
  ON automation_patrol_report_logs (team_id, device_id, log_id DESC);

DROP INDEX IF EXISTS idx_automation_patrol_log_patrol;
ALTER TABLE automation_patrol_log DROP COLUMN patrol_id;
