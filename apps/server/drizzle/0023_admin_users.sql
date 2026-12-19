-- TAN-10097 后台管理：用户平台角色与禁用状态
ALTER TABLE users ADD COLUMN role TEXT NOT NULL DEFAULT 'user';
ALTER TABLE users ADD COLUMN disabled_at TEXT;
ALTER TABLE users ADD COLUMN disabled_reason TEXT;
CREATE INDEX idx_users_role ON users (role);
CREATE INDEX idx_users_disabled ON users (disabled_at);