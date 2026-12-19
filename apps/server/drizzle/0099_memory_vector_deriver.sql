-- TAN-11225：M2 内置记忆引擎的 Deriver 检索索引、已推演台账与作用域调度状态。
-- 与 0098 一样全部使用 IF NOT EXISTS，SqliteMemoryBackend 构造时会幂等安装。

-- 推演结论的会话隔离与同主题去重键；legacy 行可以没有 meta，仍按 scope_type/scope_id 匹配。
CREATE TABLE IF NOT EXISTS memory_derivation_meta (
  derivation_id TEXT PRIMARY KEY REFERENCES memory_derivations(id) ON DELETE CASCADE,
  team_id TEXT NOT NULL,
  session_key TEXT NOT NULL,
  topic_key TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS memory_derivation_meta_scope_idx
  ON memory_derivation_meta (team_id, session_key, updated_at);

-- 推演结论摘要的 FTS5 索引，rowid 与 memory_derivations.rowid 对齐。
CREATE VIRTUAL TABLE IF NOT EXISTS memory_derivation_fts USING fts5(
  summary UNINDEXED,
  search_text,
  tokenize = 'unicode61 remove_diacritics 2'
);

-- 推演结论摘要的 Float32 向量（同一 Embedding 模型下与记忆条目共用余弦检索逻辑）。
CREATE TABLE IF NOT EXISTS memory_derivation_embeddings (
  derivation_id TEXT NOT NULL REFERENCES memory_derivations(id) ON DELETE CASCADE,
  model TEXT NOT NULL,
  dimensions INTEGER NOT NULL CHECK (dimensions > 0),
  vector_blob BLOB NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (derivation_id, model)
);

CREATE INDEX IF NOT EXISTS memory_derivation_embeddings_model_idx
  ON memory_derivation_embeddings (model, derivation_id);

-- 已进入过推演批次（无论是否产出结论）的原文台账，避免重复烧 Token；
-- 条目被 forget/删除时随外键一起清理，便于同 key 重新写入时再次推演。
CREATE TABLE IF NOT EXISTS memory_derivation_sources (
  entry_id TEXT PRIMARY KEY REFERENCES memory_entries(id) ON DELETE CASCADE,
  team_id TEXT NOT NULL,
  session_key TEXT NOT NULL,
  processed_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS memory_derivation_sources_scope_idx
  ON memory_derivation_sources (team_id, session_key, processed_at);

-- 每个作用域最近一次成功/失败时间与指数退避状态；仅事件驱动读写，不轮询。
CREATE TABLE IF NOT EXISTS memory_deriver_state (
  team_id TEXT NOT NULL,
  session_key TEXT NOT NULL,
  last_run_at TEXT,
  next_retry_at TEXT,
  failures INTEGER NOT NULL DEFAULT 0,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (team_id, session_key)
);
