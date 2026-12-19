-- TAN-9835 / M1-9：SQLite FTS5 全文索引（issue 标题/描述 + 评论）。
-- 使用 external content 表（content='issues' / 'comments'），避免重复存储并支持 DELETE。
-- 触发器保持同步；迁移时 rebuild 回填。

CREATE VIRTUAL TABLE IF NOT EXISTS issue_fts USING fts5(
  identifier,
  title,
  description,
  content='issues',
  content_rowid='rowid',
  tokenize = 'unicode61 remove_diacritics 2'
);

CREATE VIRTUAL TABLE IF NOT EXISTS comment_fts USING fts5(
  issue_id,
  body,
  content='comments',
  content_rowid='rowid',
  tokenize = 'unicode61 remove_diacritics 2'
);

-- issue：新增
CREATE TRIGGER IF NOT EXISTS issues_fts_insert AFTER INSERT ON issues BEGIN
  INSERT INTO issue_fts(rowid, identifier, title, description)
  VALUES (new.rowid, new.identifier, new.title, coalesce(new.description, ''));
END;

-- issue：更新（先按旧值删除，再插入新值）
CREATE TRIGGER IF NOT EXISTS issues_fts_update AFTER UPDATE OF identifier, title, description ON issues BEGIN
  INSERT INTO issue_fts(issue_fts, rowid, identifier, title, description)
  VALUES ('delete', old.rowid, old.identifier, old.title, coalesce(old.description, ''));
  INSERT INTO issue_fts(rowid, identifier, title, description)
  VALUES (new.rowid, new.identifier, new.title, coalesce(new.description, ''));
END;

-- issue：删除
CREATE TRIGGER IF NOT EXISTS issues_fts_delete AFTER DELETE ON issues BEGIN
  INSERT INTO issue_fts(issue_fts, rowid, identifier, title, description)
  VALUES ('delete', old.rowid, old.identifier, old.title, coalesce(old.description, ''));
END;

-- 评论：新增
CREATE TRIGGER IF NOT EXISTS comments_fts_insert AFTER INSERT ON comments BEGIN
  INSERT INTO comment_fts(rowid, issue_id, body)
  VALUES (new.rowid, new.issue_id, new.body);
END;

-- 评论：更新
CREATE TRIGGER IF NOT EXISTS comments_fts_update AFTER UPDATE OF body ON comments BEGIN
  INSERT INTO comment_fts(comment_fts, rowid, issue_id, body)
  VALUES ('delete', old.rowid, old.issue_id, old.body);
  INSERT INTO comment_fts(rowid, issue_id, body)
  VALUES (new.rowid, new.issue_id, new.body);
END;

-- 评论：删除
CREATE TRIGGER IF NOT EXISTS comments_fts_delete AFTER DELETE ON comments BEGIN
  INSERT INTO comment_fts(comment_fts, rowid, issue_id, body)
  VALUES ('delete', old.rowid, old.issue_id, old.body);
END;

-- 回填：rebuild 从 content 表重建（幂等）
INSERT INTO issue_fts(issue_fts) VALUES ('rebuild');
INSERT INTO comment_fts(comment_fts) VALUES ('rebuild');