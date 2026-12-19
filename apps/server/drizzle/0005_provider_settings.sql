-- TAN-9862：provider 级设置（非密钥）。
-- 密钥本身在 secret_keys（M4-2）；本表只存 UI 需要的默认标记/模型/备注/最近测试结果，
-- 刷新后可直接从服务端恢复「掩码 + 状态 + 默认」。
CREATE TABLE IF NOT EXISTS provider_settings (
  provider TEXT PRIMARY KEY,
  base_url TEXT NOT NULL DEFAULT '',
  model TEXT NOT NULL DEFAULT '',
  note TEXT NOT NULL DEFAULT '',
  is_default INTEGER NOT NULL DEFAULT 0 CHECK (is_default IN (0, 1)),
  status TEXT NOT NULL DEFAULT 'untested' CHECK (status IN ('untested', 'ok', 'error')),
  latency_ms INTEGER,
  tested_model TEXT,
  error_message TEXT,
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);

CREATE UNIQUE INDEX IF NOT EXISTS provider_settings_single_default
  ON provider_settings (is_default) WHERE is_default = 1;