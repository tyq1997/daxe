-- TAN-11108 返修：profile 选取时间独立于其它字段；并修复 0057 已把
-- verified=false 事件的 observedAt 当成实测时间的旧投影。
ALTER TABLE agent_connection_model_catalog ADD COLUMN profile_at TEXT;

-- 从正式事件回填最近一次 profile 写入/清除的时间。v2 事件带显式 profileAt；
-- v1 没有清除语义，用事件时间即可。
UPDATE agent_connection_model_catalog
SET profile_at = (
  SELECT COALESCE(json_extract(e.detail, '$.modelCatalog.profileAt'), e.created_at)
    FROM agent_connection_events e
   WHERE e.connection_id = agent_connection_model_catalog.connection_id
     AND e.kind = 'model'
     AND json_valid(e.detail)
     AND json_extract(e.detail, '$.modelCatalog.modelId') =
         agent_connection_model_catalog.model_id
     AND (
       json_extract(e.detail, '$.modelCatalog.profile') IS NOT NULL
       OR (
         json_extract(e.detail, '$.modelCatalog.schema') = 'daex.model-catalog.v2'
         AND (
           instr(COALESCE(json_extract(e.detail, '$.modelCatalog.provided'), ''), 'profile') > 0
           OR instr(COALESCE(json_extract(e.detail, '$.modelCatalog.cleared'), ''), 'profile') > 0
         )
       )
     )
   ORDER BY e.created_at DESC, e.rowid DESC
   LIMIT 1
);

-- 只修复被 0057 错误写入的 observed_at：当前值恰好来自一条 verified=false
-- 事件，且另有真实 verified=true、时间合法的事件。其余投影（含 v2 写入）不动。
UPDATE agent_connection_model_catalog
SET observed_at = (
  SELECT json_extract(e.detail, '$.modelCatalog.observedAt')
    FROM agent_connection_events e
   WHERE e.connection_id = agent_connection_model_catalog.connection_id
     AND e.kind = 'model'
     AND json_valid(e.detail)
     AND json_extract(e.detail, '$.modelCatalog.schema') = 'daex.model-catalog.v1'
     AND json_extract(e.detail, '$.modelCatalog.modelId') =
         agent_connection_model_catalog.model_id
     AND json_extract(e.detail, '$.modelCatalog.verified') = 1
     AND json_extract(e.detail, '$.modelCatalog.observedAt') LIKE '____-__-__T__:__:__%'
   ORDER BY e.created_at DESC, e.rowid DESC
   LIMIT 1
)
WHERE observed_at IS NOT NULL
  AND EXISTS (
    SELECT 1
      FROM agent_connection_events e
     WHERE e.connection_id = agent_connection_model_catalog.connection_id
       AND e.kind = 'model'
       AND json_valid(e.detail)
       AND json_extract(e.detail, '$.modelCatalog.schema') = 'daex.model-catalog.v1'
       AND json_extract(e.detail, '$.modelCatalog.modelId') =
           agent_connection_model_catalog.model_id
       AND json_extract(e.detail, '$.modelCatalog.verified') = 1
       AND json_extract(e.detail, '$.modelCatalog.observedAt') LIKE '____-__-__T__:__:__%'
  )
  AND EXISTS (
    SELECT 1
      FROM agent_connection_events e
     WHERE e.connection_id = agent_connection_model_catalog.connection_id
       AND e.kind = 'model'
       AND json_valid(e.detail)
       AND json_extract(e.detail, '$.modelCatalog.schema') = 'daex.model-catalog.v1'
       AND json_extract(e.detail, '$.modelCatalog.modelId') =
           agent_connection_model_catalog.model_id
       AND COALESCE(json_extract(e.detail, '$.modelCatalog.verified'), 0) != 1
       AND json_extract(e.detail, '$.modelCatalog.observedAt') =
           agent_connection_model_catalog.observed_at
  );
