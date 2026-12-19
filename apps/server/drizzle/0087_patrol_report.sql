-- AND-21: PC patrol executor reports actual roles, sessions, task progress and logs.
--
-- The cloud keeps the latest execution snapshot per team (one active PC lease for the
-- team) and idempotent log rows keyed by (team_id, device_id, log_id). Re-sending the
-- same log page after a reconnect therefore does not create duplicate phone log IDs.
CREATE TABLE IF NOT EXISTS automation_patrol_reports (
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
CREATE INDEX IF NOT EXISTS idx_automation_patrol_reports_device
  ON automation_patrol_reports (device_id, updated_at DESC);

CREATE TABLE IF NOT EXISTS automation_patrol_report_logs (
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
CREATE INDEX IF NOT EXISTS idx_automation_patrol_report_logs_page
  ON automation_patrol_report_logs (team_id, device_id, log_id DESC);
