-- TAN-11025 返修：已运行过 0038 的库把空格分隔的 SQLite datetime 统一成 ISO 8601。
-- 鉴权按解析后的时间戳比较，存储格式同时归一，避免新旧格式混用。
UPDATE mcp_worker_credentials
   SET expires_at = strftime('%Y-%m-%dT%H:%M:%fZ', expires_at)
 WHERE expires_at IS NOT NULL AND expires_at LIKE '% %';
