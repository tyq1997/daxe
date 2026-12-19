ALTER TABLE device_leases ADD COLUMN resource_sample TEXT;
CREATE TABLE patrol_capacity_leases (
  issue TEXT PRIMARY KEY, token TEXT NOT NULL, team TEXT NOT NULL, agent TEXT NOT NULL,
  account TEXT NOT NULL, device TEXT NOT NULL, role TEXT NOT NULL, workload TEXT NOT NULL, expires INTEGER NOT NULL
);
CREATE INDEX patrol_capacity_expiry ON patrol_capacity_leases(expires);
