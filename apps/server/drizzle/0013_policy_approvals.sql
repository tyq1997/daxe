-- TAN-9848 / M2-11：审批与沙箱策略
--
-- 注意：`audit_log` 已被 TAN-9854（MCP 控制面，0011_mcp_control.sql）占用，
-- 列语义是 tool/decision/detail；策略审计需要 actor/action/target/rule 等字段，
-- 因此单独建 `policy_audit`，避免与 MCP 审计的表结构耦合。
-- approvals：危险操作的待批单，带过期时间（超时默认拒绝）。

CREATE TABLE IF NOT EXISTS policy_audit (
  id TEXT PRIMARY KEY,
  -- 不设外键：审计要能长期保留（run 被删后仍可按 runId 追溯）。
  run_id TEXT,
  actor_type TEXT NOT NULL DEFAULT 'agent' CHECK (actor_type IN ('user', 'agent', 'system')),
  actor_id TEXT NOT NULL,
  action TEXT NOT NULL,
  target TEXT NOT NULL,
  decision TEXT NOT NULL CHECK (decision IN ('allow', 'ask', 'deny', 'approved', 'rejected', 'timeout', 'session_allow')),
  rule_id TEXT,
  reason TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);

CREATE INDEX IF NOT EXISTS idx_policy_audit_run ON policy_audit (run_id, created_at);
CREATE INDEX IF NOT EXISTS idx_policy_audit_decision ON policy_audit (decision, created_at);

CREATE TABLE IF NOT EXISTS approvals (
  id TEXT PRIMARY KEY,
  -- 同 policy_audit：不设外键，避免测试/离线场景必须先造 run 行。
  run_id TEXT,
  action TEXT NOT NULL,
  target TEXT NOT NULL,
  rule_id TEXT,
  reason TEXT,
  status TEXT NOT NULL DEFAULT 'pending'
    CHECK (status IN ('pending', 'approved', 'rejected', 'timeout', 'session_allow')),
  requested_by_type TEXT NOT NULL DEFAULT 'agent',
  requested_by_id TEXT NOT NULL,
  decided_by_type TEXT,
  decided_by_id TEXT,
  decided_at TEXT,
  expires_at TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);

CREATE INDEX IF NOT EXISTS idx_approvals_status ON approvals (status, expires_at);
CREATE INDEX IF NOT EXISTS idx_approvals_run ON approvals (run_id);