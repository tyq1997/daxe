-- AND-13：账号级消息中心。
-- inbox_items 继续作为通知流水（保留 TAN-9833 的旧接口），补齐统一序号、去重键、
-- 目标引用与最小 payload；已读状态由 notification_read_cursors 记录账号级游标。
ALTER TABLE inbox_items ADD COLUMN seq INTEGER;
ALTER TABLE inbox_items ADD COLUMN source_key TEXT;
ALTER TABLE inbox_items ADD COLUMN project_id TEXT;
ALTER TABLE inbox_items ADD COLUMN target_type TEXT;
ALTER TABLE inbox_items ADD COLUMN target_id TEXT;
ALTER TABLE inbox_items ADD COLUMN actor_type TEXT;
ALTER TABLE inbox_items ADD COLUMN actor_id TEXT;
ALTER TABLE inbox_items ADD COLUMN payload TEXT;

-- 旧通知按 rowid 补序号；target 默认指向 issue。
UPDATE inbox_items SET seq = rowid WHERE seq IS NULL;
UPDATE inbox_items SET source_key = 'legacy:' || id WHERE source_key IS NULL;
UPDATE inbox_items
   SET target_type = CASE WHEN issue_id IS NOT NULL AND issue_id <> '' THEN 'issue' ELSE 'none' END
 WHERE target_type IS NULL;
UPDATE inbox_items
   SET target_id = CASE WHEN issue_id IS NOT NULL AND issue_id <> '' THEN issue_id ELSE NULL END
 WHERE target_id IS NULL;

CREATE UNIQUE INDEX IF NOT EXISTS idx_inbox_items_seq ON inbox_items (seq);
CREATE UNIQUE INDEX IF NOT EXISTS idx_inbox_items_source
  ON inbox_items (user_id, source_key) WHERE source_key IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_inbox_items_user_seq ON inbox_items (user_id, seq DESC);
CREATE INDEX IF NOT EXISTS idx_inbox_items_user_unread_seq ON inbox_items (user_id, unread, seq);

CREATE TABLE IF NOT EXISTS notification_read_cursors (
  user_id TEXT PRIMARY KEY,
  last_read_seq INTEGER NOT NULL DEFAULT 0,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS notification_receipts (
  user_id TEXT NOT NULL,
  receipt_id TEXT NOT NULL,
  op TEXT NOT NULL,
  result TEXT NOT NULL,
  created_at TEXT NOT NULL,
  PRIMARY KEY (user_id, receipt_id)
);
CREATE INDEX IF NOT EXISTS idx_notification_receipts_user
  ON notification_receipts (user_id, created_at);

-- 旧数据回填：游标停在最早未读之前；全部已读则停在该用户最大序号。
INSERT OR IGNORE INTO notification_read_cursors (user_id, last_read_seq, updated_at)
SELECT i.user_id,
       COALESCE(
         (SELECT MIN(i2.seq) - 1 FROM inbox_items i2 WHERE i2.user_id = i.user_id AND i2.unread = 1),
         (SELECT MAX(i3.seq) FROM inbox_items i3 WHERE i3.user_id = i.user_id),
         0
       ),
       strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
  FROM inbox_items i
 GROUP BY i.user_id;
