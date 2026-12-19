-- Daex 知识库 schema（TAN-9896 / M9-1）
-- 与 0001 一致：时间为 ISO-8601 UTC 文本；布尔用 0/1；version 乐观锁。
-- FTS5 表由应用层维护（需要按 CJK 逐字切分后写入），不用触发器。

CREATE TABLE IF NOT EXISTS kb_collections (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL UNIQUE,
  description TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  version INTEGER NOT NULL DEFAULT 1 CHECK (version >= 1)
);

CREATE TABLE IF NOT EXISTS kb_sources (
  id TEXT PRIMARY KEY,
  collection_id TEXT NOT NULL REFERENCES kb_collections(id) ON DELETE CASCADE,
  -- 源文件的规范化路径；同一 collection 内唯一，用于增量重建时判断“同一个文件”
  path TEXT NOT NULL,
  kind TEXT NOT NULL,
  size_bytes INTEGER NOT NULL DEFAULT 0,
  -- 文件内容 sha256；相同则跳过重索引
  content_hash TEXT NOT NULL DEFAULT '',
  mtime_ms INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'pending'
    CHECK (status IN ('pending', 'indexing', 'indexed', 'failed', 'unsupported', 'deleted')),
  error TEXT,
  indexed_at TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  UNIQUE (collection_id, path)
);

CREATE INDEX IF NOT EXISTS idx_kb_sources_collection ON kb_sources (collection_id, status);
CREATE INDEX IF NOT EXISTS idx_kb_sources_hash ON kb_sources (collection_id, path, content_hash);

CREATE TABLE IF NOT EXISTS kb_documents (
  id TEXT PRIMARY KEY,
  collection_id TEXT NOT NULL REFERENCES kb_collections(id) ON DELETE CASCADE,
  source_id TEXT NOT NULL REFERENCES kb_sources(id) ON DELETE CASCADE,
  title TEXT NOT NULL,
  body TEXT NOT NULL DEFAULT '',
  chunk_count INTEGER NOT NULL DEFAULT 0,
  char_count INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  UNIQUE (source_id)
);

CREATE INDEX IF NOT EXISTS idx_kb_documents_collection ON kb_documents (collection_id);

CREATE TABLE IF NOT EXISTS kb_chunks (
  id TEXT PRIMARY KEY,
  document_id TEXT NOT NULL REFERENCES kb_documents(id) ON DELETE CASCADE,
  ordinal INTEGER NOT NULL,
  text TEXT NOT NULL,
  char_count INTEGER NOT NULL DEFAULT 0,
  content_hash TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  UNIQUE (document_id, ordinal)
);

CREATE INDEX IF NOT EXISTS idx_kb_chunks_document ON kb_chunks (document_id, ordinal);

-- 全文索引：由应用层写入「CJK 逐字切分」后的文本（unicode61 不能切中文词）
CREATE VIRTUAL TABLE IF NOT EXISTS kb_fts USING fts5 (
  document_id UNINDEXED,
  chunk_id UNINDEXED,
  collection_id UNINDEXED,
  title,
  body,
  tokenize = 'unicode61'
);

CREATE TABLE IF NOT EXISTS kb_index_jobs (
  id TEXT PRIMARY KEY,
  source_id TEXT NOT NULL REFERENCES kb_sources(id) ON DELETE CASCADE,
  status TEXT NOT NULL DEFAULT 'queued'
    CHECK (status IN ('queued', 'running', 'done', 'failed')),
  attempts INTEGER NOT NULL DEFAULT 0,
  error TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);

CREATE INDEX IF NOT EXISTS idx_kb_jobs_status ON kb_index_jobs (status, created_at);