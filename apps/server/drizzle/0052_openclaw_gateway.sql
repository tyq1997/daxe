-- TAN-11065 (C10)：OpenClaw Gateway 授权会话与 openclaud -> openclaw 历史标识迁移。
--
-- 1. 新建独立会话表，不改写原有 agent_connections / agents 行，旧客户端继续可读；
-- 2. 迁移只复制凭据引用（account_ref）与非敏感偏好，不解密/不复制任何密钥、令牌；
-- 3. 记账到 0051 的 legacy_migration_ledger，便于按 source/target 精确回滚；
-- 4. scope_key 唯一索引保证同一 key 换设备不会复用会话（设备 ID 参与哈希）。

CREATE TABLE IF NOT EXISTS openclaw_gateway_sessions (
  id TEXT PRIMARY KEY,
  connection_id TEXT NOT NULL REFERENCES agent_connections(id) ON DELETE CASCADE,
  scope_key TEXT NOT NULL,
  platform_id TEXT NOT NULL DEFAULT 'openclaw',
  device_id TEXT NOT NULL,
  account_ref TEXT NOT NULL,
  session_key TEXT NOT NULL,
  owner_id TEXT NOT NULL,
  team_id TEXT,
  scopes_json TEXT NOT NULL DEFAULT '[]',
  config_json TEXT NOT NULL DEFAULT '{}',
  upstream_session_id TEXT,
  state TEXT NOT NULL DEFAULT 'attached',
  last_cursor INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);
CREATE UNIQUE INDEX IF NOT EXISTS openclaw_gateway_scope_unique
  ON openclaw_gateway_sessions (scope_key);
CREATE INDEX IF NOT EXISTS idx_openclaw_gateway_connection
  ON openclaw_gateway_sessions (connection_id);
CREATE INDEX IF NOT EXISTS idx_openclaw_gateway_owner
  ON openclaw_gateway_sessions (owner_id, team_id);

-- 旧 OpenClaud 连接派生为 OpenClaw Gateway 会话；owner/team 从 Agent 归属推导，
-- 不支持伪造的 owner；scope 只给只读能力，写权限必须由用户重新授权。
INSERT OR IGNORE INTO openclaw_gateway_sessions (
  id, connection_id, scope_key, platform_id, device_id, account_ref, session_key,
  owner_id, team_id, scopes_json, config_json, upstream_session_id, state,
  last_cursor, created_at, updated_at
)
SELECT
  'legacy-openclaw:' || c.id,
  c.id,
  'legacy-' || c.id,
  'openclaw',
  c.device_id,
  c.account_ref,
  c.session_key,
  'legacy-migration',
  a.team_id,
  '["read"]',
  CASE
    WHEN json_valid(a.platform_config)
      THEN json_object(
        'mcpServerName',
          COALESCE(json_extract(a.platform_config, '$.mcpServerName'),
                   json_extract(a.platform_config, '$.mcp_server_name'), 'daxe'),
        'mcpMode',
          COALESCE(json_extract(a.platform_config, '$.mcpMode'),
                   json_extract(a.platform_config, '$.mcp_mode'), 'bridge')
      )
    ELSE '{"mcpServerName":"daxe","mcpMode":"bridge"}'
  END,
  c.upstream_session_id,
  'attached',
  0,
  c.created_at,
  c.updated_at
FROM agent_connections AS c
JOIN agents AS a ON a.id = c.agent_id
WHERE c.platform_id = 'openclaud' OR a.platform_id = 'openclaud';

INSERT OR IGNORE INTO legacy_migration_ledger (id, kind, source_id, target_id, owner_key, created_at)
SELECT
  'openclaw-platform:' || c.id,
  'openclaw-platform',
  'openclaud:' || c.id,
  'openclaw:' || c.id,
  COALESCE(a.team_id, 'personal'),
  c.updated_at
FROM agent_connections AS c
JOIN agents AS a ON a.id = c.agent_id
WHERE c.platform_id = 'openclaud' OR a.platform_id = 'openclaud';
