-- 只持久化已同步的来源摘要和版本，不在本地重复存储私密对话。
CREATE TABLE IF NOT EXISTS conversation_memory_progress (
  source_hash TEXT PRIMARY KEY,
  revision TEXT NOT NULL,
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);
