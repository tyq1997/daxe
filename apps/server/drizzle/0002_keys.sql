-- TAN-9861：API Key 保险库。只存 AES-256-GCM 密文与展示元数据，绝不存明文。
-- 主密钥由 server 启动时从 ~/.daex/master.key（0600）加载；数据库/日志不得出现明文。

CREATE TABLE IF NOT EXISTS keys (
  id TEXT PRIMARY KEY,
  provider TEXT NOT NULL,
  label TEXT NOT NULL,
  ciphertext TEXT NOT NULL,
  iv TEXT NOT NULL,
  tag TEXT NOT NULL,
  masked TEXT NOT NULL,
  last4 TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  last_used_at TEXT,
  version INTEGER NOT NULL DEFAULT 1 CHECK (version >= 1),
  UNIQUE (provider, label)
);

CREATE INDEX IF NOT EXISTS idx_keys_provider ON keys (provider);
