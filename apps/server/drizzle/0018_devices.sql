-- TAN-9892 / M8-1：设备注册、配对码、出站 WSS 隧道与会话状态。
--
-- 多租户说明：当前 devices/pairing_codes 记录 owner_id 与 team_id（可为空），
-- 但服务端仍是单租户运行时；接入多租户前按 README 的「全局设备」约定使用。

CREATE TABLE devices (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  public_key TEXT NOT NULL,
  fingerprint TEXT NOT NULL,
  token_hash TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'offline',
  latency_ms INTEGER,
  version TEXT,
  owner_id TEXT,
  team_id TEXT,
  paired_at TEXT NOT NULL,
  last_seen_at TEXT,
  revoked_at TEXT,
  created_at TEXT NOT NULL
);
CREATE UNIQUE INDEX idx_devices_token ON devices (token_hash);
CREATE UNIQUE INDEX idx_devices_fingerprint ON devices (fingerprint);
CREATE INDEX idx_devices_status ON devices (status);
CREATE INDEX idx_devices_owner ON devices (team_id, owner_id);

CREATE TABLE pairing_codes (
  id TEXT PRIMARY KEY,
  code_hash TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  used_at TEXT,
  device_id TEXT REFERENCES devices(id) ON DELETE SET NULL,
  owner_id TEXT,
  team_id TEXT,
  created_at TEXT NOT NULL
);
CREATE UNIQUE INDEX idx_pairing_codes_hash ON pairing_codes (code_hash);
CREATE INDEX idx_pairing_codes_expiry ON pairing_codes (expires_at);