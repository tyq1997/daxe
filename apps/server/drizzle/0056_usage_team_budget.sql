-- TAN-11096：团队预算归属（可空、向前兼容）。
-- 旧行保持 NULL（无归属/未知），全局预算 id='global'、scope='global' 不变。
ALTER TABLE usage_records ADD COLUMN team_id TEXT;
ALTER TABLE usage_budgets ADD COLUMN team_id TEXT;
CREATE INDEX IF NOT EXISTS idx_usage_records_team_id ON usage_records (team_id);
