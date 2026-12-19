-- TAN-11226：记忆引擎配置（单例行，安装级）。密钥只存 SecretVault 的 key id，
-- 本表不落任何明文/密文 API Key；GET 只返回掩码与 configured。
CREATE TABLE IF NOT EXISTS memory_engine_config (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  backend TEXT NOT NULL DEFAULT 'builtin' CHECK (backend IN ('builtin', 'honcho')),
  embedding_base_url TEXT NOT NULL DEFAULT '',
  embedding_model TEXT NOT NULL DEFAULT '',
  embedding_api_key_id TEXT,
  deriver_enabled INTEGER NOT NULL DEFAULT 1 CHECK (deriver_enabled IN (0, 1)),
  deriver_base_url TEXT NOT NULL DEFAULT '',
  deriver_model TEXT NOT NULL DEFAULT '',
  deriver_api_key_id TEXT,
  deriver_batch_threshold INTEGER NOT NULL DEFAULT 15 CHECK (deriver_batch_threshold > 0),
  deriver_cooldown_ms INTEGER NOT NULL DEFAULT 600000 CHECK (deriver_cooldown_ms >= 0),
  honcho_base_url TEXT NOT NULL DEFAULT '',
  honcho_workspace_prefix TEXT NOT NULL DEFAULT 'daxe',
  honcho_api_key_id TEXT,
  updated_at TEXT NOT NULL
);
