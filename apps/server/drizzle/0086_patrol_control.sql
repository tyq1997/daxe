-- AND-20: patrol config version, start/pause/resume commands, and single-PC execution lease.
--
-- - automation_patrol_configs.version: increments on every effective config write.
--   Commands carry expectedVersion; idempotent replay returns the original command
--   before checking the version so a retry cannot be overwritten by a newer write.
-- - automation_patrol_commands: durable start/pause/resume history with status
--   (submitted, waiting_computer, claimed, applied, superseded, failed), actor and
--   lease id. This is both the command queue and the audit trail.
-- - automation_patrol_leases: one active lease per team. Heartbeats extend it;
--   expiry or release returns claimed-but-unconfirmed commands to waiting_computer.
ALTER TABLE automation_patrol_configs ADD COLUMN version INTEGER NOT NULL DEFAULT 1;

CREATE TABLE IF NOT EXISTS automation_patrol_commands (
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
CREATE INDEX IF NOT EXISTS idx_automation_patrol_commands_team_seq
  ON automation_patrol_commands (team_id, seq DESC);
CREATE INDEX IF NOT EXISTS idx_automation_patrol_commands_lease
  ON automation_patrol_commands (team_id, lease_id, status);

CREATE TABLE IF NOT EXISTS automation_patrol_leases (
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
CREATE UNIQUE INDEX IF NOT EXISTS idx_automation_patrol_leases_id
  ON automation_patrol_leases (lease_id);
CREATE INDEX IF NOT EXISTS idx_automation_patrol_leases_state
  ON automation_patrol_leases (state, expires_at);
