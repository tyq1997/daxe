-- TAN-11108 返修：profile 写入/清除在同一毫秒也需要稳定的先后顺序。
-- profile_at 只表示证据时间；profile_seq 保存该连接内“最近一次 profile 变更”的持久顺序，
-- 由写入服务递增，旧库则从审计事件的真实 rowid 回填。
ALTER TABLE agent_connection_model_catalog ADD COLUMN profile_seq INTEGER NOT NULL DEFAULT 0;

UPDATE agent_connection_model_catalog
SET profile_seq = (
  SELECT COALESCE(json_extract(e.detail, '$.modelCatalog.profileSeq'), e.rowid)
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
)
WHERE profile_at IS NOT NULL;
