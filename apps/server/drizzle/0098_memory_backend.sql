-- TAN-11224：内置 SQLite + FTS5 长期记忆层。
-- 全部使用 IF NOT EXISTS，重复执行安全；表结构同时被 SqliteMemoryBackend
-- 在构造时幂等安装，避免旧库/直接调用后端时缺表。

CREATE TABLE IF NOT EXISTS memory_entries (
  id TEXT PRIMARY KEY,
  team_id TEXT NOT NULL,
  scope_type TEXT NOT NULL CHECK (scope_type IN ('team', 'project', 'personal', 'import')),
  scope_id TEXT NOT NULL,
  session_key TEXT NOT NULL,
  author TEXT NOT NULL,
  content TEXT NOT NULL,
  metadata_json TEXT NOT NULL DEFAULT '{}',
  revision INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS memory_entries_scope_session_created_idx
  ON memory_entries (team_id, session_key, created_at);

CREATE INDEX IF NOT EXISTS memory_entries_scope_idx
  ON memory_entries (team_id, scope_type, scope_id, updated_at);

-- FTS5 虚表：content 保留脱敏后的原文（不参与分词），
-- search_text 保存中文 bigram + 英文词元（含 camelCase 拆分）后的检索文本。
CREATE VIRTUAL TABLE IF NOT EXISTS memory_fts USING fts5(
  content UNINDEXED,
  search_text,
  tokenize = 'unicode61 remove_diacritics 2'
);

-- M2 向量混合检索预留：vector_blob 为 Float32Array 的原始字节。
CREATE TABLE IF NOT EXISTS memory_embeddings (
  entry_id TEXT NOT NULL REFERENCES memory_entries(id) ON DELETE CASCADE,
  model TEXT NOT NULL,
  dimensions INTEGER NOT NULL CHECK (dimensions > 0),
  vector_blob BLOB NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (entry_id, model)
);

CREATE INDEX IF NOT EXISTS memory_embeddings_model_idx
  ON memory_embeddings (model, entry_id);

-- M2 轻量 Deriver 预留。
CREATE TABLE IF NOT EXISTS memory_derivations (
  id TEXT PRIMARY KEY,
  team_id TEXT NOT NULL,
  scope_type TEXT NOT NULL CHECK (scope_type IN ('team', 'project', 'personal', 'import')),
  scope_id TEXT NOT NULL,
  category TEXT NOT NULL CHECK (category IN ('fact', 'preference', 'convention', 'conclusion')),
  summary TEXT NOT NULL,
  source_entry_ids_json TEXT NOT NULL DEFAULT '[]',
  confidence REAL NOT NULL DEFAULT 1 CHECK (confidence >= 0 AND confidence <= 1),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS memory_derivations_scope_idx
  ON memory_derivations (team_id, scope_type, scope_id, updated_at);
