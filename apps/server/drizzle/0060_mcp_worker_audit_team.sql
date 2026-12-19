-- Immutable worker ownership at call time. Earlier requests recorded only their
-- target team, so they cannot safely be assigned to a team retrospectively.
ALTER TABLE mcp_call_audit ADD COLUMN worker_team_id TEXT;
CREATE INDEX idx_mcp_audit_worker_team ON mcp_call_audit (worker_team_id, created_at DESC)
  WHERE worker_team_id IS NOT NULL;
