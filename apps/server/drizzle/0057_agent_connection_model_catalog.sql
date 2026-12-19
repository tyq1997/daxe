-- TAN-11108：按连接 + 模型维护字段级证据投影，避免固定事件视窗把旧模型挤出目录。
-- 旧库无此表；migrateDatabase 会创建并从既有 daex.model-catalog.v1 事件回填。
CREATE TABLE IF NOT EXISTS agent_connection_model_catalog (
  connection_id TEXT NOT NULL REFERENCES agent_connections(id) ON DELETE CASCADE,
  model_id TEXT NOT NULL,
  state TEXT,
  alias TEXT,
  profile TEXT,
  tiers_json TEXT,
  billing_source TEXT,
  price_json TEXT,
  verified INTEGER NOT NULL DEFAULT 0,
  observed_at TEXT,
  event_at TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  PRIMARY KEY (connection_id, model_id)
);

CREATE INDEX IF NOT EXISTS idx_agent_connection_model_catalog_connection
  ON agent_connection_model_catalog (connection_id, model_id);

-- 回填只认正式 schema 的旧行；自由文本和 {state,detail} 不解析成模型证据。
-- 按时间顺序 UPSERT：最新 state 生效；其它字段只在其后有非空证据时更新，
-- 因此后续大量只含 modelId 的记录不会抹掉档位、计费、价目或首次实测时间。
INSERT INTO agent_connection_model_catalog (
  connection_id, model_id, state, alias, profile, tiers_json,
  billing_source, price_json, verified, observed_at, event_at
)
SELECT
  connection_id,
  json_extract(detail, '$.modelCatalog.modelId') AS model_id,
  COALESCE(json_extract(detail, '$.state'), json_extract(detail, '$.modelCatalog.state')) AS state,
  json_extract(detail, '$.modelCatalog.alias') AS alias,
  json_extract(detail, '$.modelCatalog.profile') AS profile,
  CASE
    WHEN json_array_length(json_extract(detail, '$.modelCatalog.tiers')) > 0
      THEN json_extract(detail, '$.modelCatalog.tiers')
    ELSE NULL
  END AS tiers_json,
  json_extract(detail, '$.modelCatalog.billingSource') AS billing_source,
  CASE
    WHEN json_extract(detail, '$.modelCatalog.price.inputPerMTok') IS NOT NULL
      OR json_extract(detail, '$.modelCatalog.price.outputPerMTok') IS NOT NULL
      THEN json_extract(detail, '$.modelCatalog.price')
    ELSE NULL
  END AS price_json,
  CASE
    WHEN json_extract(detail, '$.modelCatalog.verified') = 1
      AND json_extract(detail, '$.modelCatalog.observedAt') IS NOT NULL
      THEN 1 ELSE 0
  END AS verified,
  CASE
    WHEN json_extract(detail, '$.modelCatalog.verified') = 1
      AND json_extract(detail, '$.modelCatalog.observedAt') LIKE '____-__-__T__:__:__%'
      THEN json_extract(detail, '$.modelCatalog.observedAt')
    ELSE NULL
  END AS observed_at,
  created_at AS event_at
FROM agent_connection_events
WHERE kind = 'model'
  AND json_valid(detail)
  AND json_extract(detail, '$.modelCatalog.schema') = 'daex.model-catalog.v1'
  AND json_extract(detail, '$.modelCatalog.modelId') IS NOT NULL
ORDER BY created_at ASC, rowid ASC
ON CONFLICT (connection_id, model_id) DO UPDATE SET
  state = excluded.state,
  alias = COALESCE(excluded.alias, agent_connection_model_catalog.alias),
  profile = COALESCE(excluded.profile, agent_connection_model_catalog.profile),
  tiers_json = COALESCE(excluded.tiers_json, agent_connection_model_catalog.tiers_json),
  billing_source = COALESCE(
    excluded.billing_source,
    agent_connection_model_catalog.billing_source
  ),
  price_json = COALESCE(excluded.price_json, agent_connection_model_catalog.price_json),
  verified = MAX(agent_connection_model_catalog.verified, excluded.verified),
  -- 只有真实 verified=true 且带合法时间的事件才能推进观测时间；
  -- verified=false 的事件不得把旧实测时间改写成自己的时间。
  observed_at = CASE
    WHEN excluded.verified = 1 AND excluded.observed_at IS NOT NULL
      THEN excluded.observed_at
    ELSE agent_connection_model_catalog.observed_at
  END,
  event_at = excluded.event_at,
  updated_at = (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'));
