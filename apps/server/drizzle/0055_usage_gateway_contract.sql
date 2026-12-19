-- TAN-11095 / A08-CORE：共享网关用量记录契约。
-- 全部新增列可空：旧行保持原义（未知），新行按契约写入；0 与未知严格区分。
ALTER TABLE usage_records ADD COLUMN request_id TEXT;
ALTER TABLE usage_records ADD COLUMN model_alias TEXT;
ALTER TABLE usage_records ADD COLUMN resolved_model TEXT;
ALTER TABLE usage_records ADD COLUMN upstream_model TEXT;
ALTER TABLE usage_records ADD COLUMN connection_ref TEXT;
ALTER TABLE usage_records ADD COLUMN cached_tokens INTEGER;
ALTER TABLE usage_records ADD COLUMN priced INTEGER;

-- 幂等：同一服务端请求 ID 的终态通知只写一笔。NULL 不参与唯一约束（旧行可多行）。
CREATE UNIQUE INDEX IF NOT EXISTS idx_usage_request_id
  ON usage_records(request_id) WHERE request_id IS NOT NULL;
