-- TAN-11081 (F02)：历史库增量迁移。
--
-- 原则：
-- 1. 只新增派生行，不删除/清空 provider_settings、keys、agents、runs、run_events；
--    旧客户端继续读原表，回滚即恢复快照或删除本文件产生的派生行。
-- 2. 所有目标行使用确定性 ID + INSERT OR IGNORE，可重复执行；新出现的旧行再次迁移会补齐。
-- 3. 凭据只复制 vault key id（引用），不解密、不重加密、不写明文/密文。
-- 4. 个人与团队首次进入均可见：旧 provider 设置派生到 local-user、全部已有用户与全部团队。

CREATE TABLE IF NOT EXISTS legacy_migration_ledger (
  id TEXT PRIMARY KEY,
  kind TEXT NOT NULL,
  source_id TEXT NOT NULL,
  target_id TEXT NOT NULL,
  owner_key TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);
CREATE INDEX IF NOT EXISTS idx_legacy_migration_ledger_kind ON legacy_migration_ledger (kind);

-- 旧模型配置 -> model_connections。credential_ref 直接指向旧 vault key，旧 key 保留。
INSERT OR IGNORE INTO model_connections (
  id, name, scope, owner_key, team_id, protocol, base_url, credential_ref,
  model_aliases, probe_status, probe_latency_ms, probe_model, probe_error, probed_at,
  enabled, created_at, updated_at, version
)
SELECT
  'legacy-model:' || s.provider || ':' || owners.owner_key,
  'legacy-' || s.provider,
  CASE WHEN owners.owner_key LIKE 'team:%' THEN 'team' ELSE 'personal' END,
  owners.owner_key,
  CASE WHEN owners.owner_key LIKE 'team:%' THEN substr(owners.owner_key, 6) ELSE NULL END,
  CASE
    WHEN s.provider = 'anthropic' THEN 'anthropic'
    WHEN s.provider = 'google' THEN 'google'
    WHEN s.provider = 'dashscope' THEN 'dashscope'
    ELSE 'openai-compatible'
  END,
  s.base_url,
  (SELECT k.id FROM keys k WHERE k.provider = s.provider ORDER BY k.created_at ASC, k.rowid ASC LIMIT 1),
  CASE WHEN s.model = '' THEN '{}' ELSE json_object(s.model, s.model) END,
  CASE s.status WHEN 'ok' THEN 'ok' WHEN 'error' THEN 'error' ELSE 'untested' END,
  s.latency_ms,
  s.tested_model,
  s.error_message,
  NULL,
  1,
  s.updated_at,
  s.updated_at,
  1
FROM provider_settings AS s
CROSS JOIN (
  SELECT 'personal:local-user' AS owner_key
  UNION SELECT 'personal:' || id FROM users
  UNION SELECT 'team:' || id FROM teams
) AS owners
WHERE s.base_url <> ''
  AND s.model <> ''
  AND EXISTS (SELECT 1 FROM keys k WHERE k.provider = s.provider);

INSERT OR IGNORE INTO legacy_migration_ledger (id, kind, source_id, target_id, owner_key, created_at)
SELECT
  'model:' || s.provider || ':' || owners.owner_key,
  'model',
  s.provider,
  'legacy-model:' || s.provider || ':' || owners.owner_key,
  owners.owner_key,
  s.updated_at
FROM provider_settings AS s
CROSS JOIN (
  SELECT 'personal:local-user' AS owner_key
  UNION SELECT 'personal:' || id FROM users
  UNION SELECT 'team:' || id FROM teams
) AS owners
WHERE s.base_url <> ''
  AND s.model <> ''
  AND EXISTS (SELECT 1 FROM keys k WHERE k.provider = s.provider);

-- 旧 Agent：只为 NULL 的 platform_id 按 adapter_type 推导已知平台；自建 Agent 行本身保持不变。
-- 先记账（UPDATE 之前），这样逻辑回滚可把推导值精确还原为 NULL，不影响用户手动设置的平台。
INSERT OR IGNORE INTO legacy_migration_ledger (id, kind, source_id, target_id, owner_key, created_at)
SELECT 'agent-platform:' || a.id, 'agent-platform', a.id,
  CASE a.adapter_type
    WHEN 'codex' THEN 'codex'
    WHEN 'workbuddy' THEN 'workbuddy'
    WHEN 'coze' THEN 'coze'
    WHEN 'dsh' THEN 'deepseek-harness'
    WHEN 'antigravity' THEN 'anti-gravity'
    WHEN 'superagent' THEN 'deepseek-superagent'
  END,
  NULL, a.updated_at
FROM agents AS a
WHERE a.platform_id IS NULL
  AND a.adapter_type IN ('codex', 'workbuddy', 'coze', 'dsh', 'antigravity', 'superagent');

UPDATE agents
SET platform_id = CASE adapter_type
  WHEN 'codex' THEN 'codex'
  WHEN 'workbuddy' THEN 'workbuddy'
  WHEN 'coze' THEN 'coze'
  WHEN 'dsh' THEN 'deepseek-harness'
  WHEN 'antigravity' THEN 'anti-gravity'
  WHEN 'superagent' THEN 'deepseek-superagent'
  ELSE NULL
END
WHERE platform_id IS NULL
  AND adapter_type IN ('codex', 'workbuddy', 'coze', 'dsh', 'antigravity', 'superagent');

-- 旧 Agent -> C01 会话绑定记录（session_key 显式标记来源，不与用户自己绑定的会话冲突）。
INSERT OR IGNORE INTO agent_connections (
  id, agent_id, platform_id, device_id, account_ref, cwd, session_key,
  upstream_session_id, state, last_run_id, last_job_id, probe_status, probe_detail,
  probed_at, model_state, mcp_state, honcho_state,
  created_at, updated_at, version
)
SELECT
  'legacy-agent:' || a.id,
  a.id,
  COALESCE(a.platform_id, ''),
  COALESCE(a.device_id, ''),
  COALESCE((
    SELECT k.id FROM keys k
    WHERE (k.provider = 'agent-connection' AND instr(k.label, a.id) > 0)
       OR (k.provider = 'coze' AND k.label = 'agent:' || a.id)
    ORDER BY CASE WHEN k.provider = 'agent-connection' THEN 0 ELSE 1 END, k.created_at DESC
    LIMIT 1
  ), ''),
  COALESCE(a.cwd, ''),
  'legacy-migration:' || a.id,
  NULL,
  'new',
  NULL,
  NULL,
  'unverified',
  NULL,
  NULL,
  'unverified',
  'unverified',
  'unverified',
  a.created_at,
  a.updated_at,
  1
FROM agents AS a;

INSERT OR IGNORE INTO legacy_migration_ledger (id, kind, source_id, target_id, owner_key, created_at)
SELECT 'agent:' || a.id, 'agent', a.id, 'legacy-agent:' || a.id, NULL, a.created_at
FROM agents AS a;

-- 运行历史 -> agent_connection_events（只读投影；runs/run_events 原样保留）。
INSERT OR IGNORE INTO agent_connection_events (id, connection_id, run_id, job_id, kind, detail, created_at)
SELECT
  'legacy-run:' || r.id,
  'legacy-agent:' || r.agent_id,
  r.id,
  NULL,
  'history',
  json_object(
    'status', r.status,
    'issueId', r.issue_id,
    'exitCode', r.exit_code,
    'inputTokens', r.input_tokens,
    'outputTokens', r.output_tokens,
    'errorCode', r.error_code,
    'errorMessage', r.error_message,
    'startedAt', r.started_at,
    'finishedAt', r.finished_at
  ),
  r.created_at
FROM runs AS r;

INSERT OR IGNORE INTO legacy_migration_ledger (id, kind, source_id, target_id, owner_key, created_at)
SELECT 'run:' || r.id, 'run', r.id, 'legacy-run:' || r.id, NULL, r.created_at
FROM runs AS r;

INSERT OR IGNORE INTO agent_connection_events (id, connection_id, run_id, job_id, kind, detail, created_at)
SELECT
  'legacy-run-event:' || e.id,
  'legacy-agent:' || r.agent_id,
  r.id,
  NULL,
  'history',
  json_object('type', e.type, 'seq', e.seq, 'payload', e.payload),
  e.created_at
FROM run_events AS e
JOIN runs AS r ON r.id = e.run_id;

INSERT OR IGNORE INTO legacy_migration_ledger (id, kind, source_id, target_id, owner_key, created_at)
SELECT 'run-event:' || e.id, 'run-event', e.id, 'legacy-run-event:' || e.id, NULL, e.created_at
FROM run_events AS e;
