-- TAN-11025 返修：桥接凭据必须按创建连接时选择的 ttlSeconds 到期。
ALTER TABLE mcp_connections ADD COLUMN ttl_seconds INTEGER NOT NULL DEFAULT 86400;
ALTER TABLE mcp_worker_credentials ADD COLUMN expires_at TEXT;
-- 与运行时 ISO 8601（带 T 与 Z）保持一致，避免按空格时间字符串比较造成提前失效。
UPDATE mcp_worker_credentials
   SET expires_at = strftime('%Y-%m-%dT%H:%M:%fZ', created_at, '+' || COALESCE(
         (SELECT ttl_seconds FROM mcp_connections WHERE id = mcp_worker_credentials.connection_id),
         86400
       ) || ' seconds')
 WHERE expires_at IS NULL;
