-- 只调整 Daxe 配置和能力标识，保持现有 SQLite 记忆、FTS 和向量索引不变。
ALTER TABLE agent_connections RENAME COLUMN honcho_state TO memory_state;
UPDATE agent_connections SET memory_state = 'unverified';

CREATE TABLE memory_engine_settings (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  backend TEXT NOT NULL DEFAULT 'builtin' CHECK (backend = 'builtin'),
  embedding_base_url TEXT NOT NULL DEFAULT '',
  embedding_model TEXT NOT NULL DEFAULT '',
  embedding_api_key_id TEXT,
  deriver_enabled INTEGER NOT NULL DEFAULT 1 CHECK (deriver_enabled IN (0, 1)),
  deriver_base_url TEXT NOT NULL DEFAULT '',
  deriver_model TEXT NOT NULL DEFAULT '',
  deriver_api_key_id TEXT,
  deriver_batch_threshold INTEGER NOT NULL DEFAULT 15 CHECK (deriver_batch_threshold > 0),
  deriver_cooldown_ms INTEGER NOT NULL DEFAULT 600000 CHECK (deriver_cooldown_ms >= 0),
  updated_at TEXT NOT NULL
);
INSERT INTO memory_engine_settings
  SELECT id, 'builtin', embedding_base_url, embedding_model, embedding_api_key_id,
         deriver_enabled, deriver_base_url, deriver_model, deriver_api_key_id,
         deriver_batch_threshold, deriver_cooldown_ms, updated_at
    FROM memory_engine_config;
-- Remove only keys owned by the retired provider, never shared model credentials.
DELETE FROM keys
 WHERE provider = 'memory-engine' AND label = 'honcho'
 AND id NOT IN (SELECT embedding_api_key_id FROM memory_engine_settings WHERE embedding_api_key_id IS NOT NULL)
 AND id NOT IN (SELECT deriver_api_key_id FROM memory_engine_settings WHERE deriver_api_key_id IS NOT NULL);
DROP TABLE memory_engine_config;
ALTER TABLE memory_engine_settings RENAME TO memory_engine_config;

-- 保留既有权限，包括显式关闭的记忆开关。
UPDATE agents SET adapter_config = json_remove(
  json_set(adapter_config, '$.enable.memory',
    coalesce(adapter_config -> '$.enable.memory', adapter_config -> '$.enable.honcho') -> '$'),
  '$.enable.honcho')
 WHERE json_valid(adapter_config) AND json_type(adapter_config, '$.enable.honcho') IN ('false', 'true');
UPDATE agent_worker_registrations
   SET capabilities_json = replace(capabilities_json, '"honcho"', '"memory"')
 WHERE capabilities_json LIKE '%"honcho"%';
UPDATE forum_boards SET description = '共享记忆、项目记忆、检索和 RAG'
 WHERE slug = 'memory' AND description = 'Honcho、项目记忆、检索和 RAG';
