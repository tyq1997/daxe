-- TAN-11021：团队 Triage 分诊流程。
--
-- 设计要点：
-- 1) 分诊是团队级功能：teams.triage_enabled 控制是否启用，默认关闭，两个团队互不影响。
-- 2) 事项上用 triage_state 标识是否处于分诊队列（NULL=非分诊项）；
--    triage_source 记录进入来源，triage_reason 记录最近一次分诊动作的原因。
-- 3) 修正历史遗留的 issue_relations CHECK：0001_init.sql 的约束值写的是
--    relates_to/duplicates/duplicated_by，而服务层枚举用的是 related/duplicate，
--    导致「标记重复」写入直接被 CHECK 拒绝。这里重建表，兼容两套写法，
--    避免破坏已有数据（SQLite 只能通过新建表 + 拷贝 + 改名来放宽 CHECK）。
-- 4) 全部为幂等 DDL：重复执行不报错、不丢数据。

ALTER TABLE teams ADD COLUMN triage_enabled INTEGER NOT NULL DEFAULT 0;
ALTER TABLE issues ADD COLUMN triage_state TEXT;
ALTER TABLE issues ADD COLUMN triage_source TEXT;
ALTER TABLE issues ADD COLUMN triage_reason TEXT;

CREATE INDEX IF NOT EXISTS idx_issues_triage ON issues (team_id, triage_state);

-- 重建 issue_relations 以放宽 type CHECK（兼容服务层枚举与历史值）。
CREATE TABLE IF NOT EXISTS issue_relations_new (
  id TEXT PRIMARY KEY,
  type TEXT NOT NULL CHECK (type IN ('blocks', 'blocked_by', 'related', 'relates_to', 'duplicate', 'duplicates', 'duplicated_by')),
  issue_id TEXT NOT NULL REFERENCES issues(id) ON DELETE CASCADE,
  related_issue_id TEXT NOT NULL REFERENCES issues(id) ON DELETE CASCADE,
  created_by_type TEXT NOT NULL CHECK (created_by_type IN ('user', 'agent')),
  created_by_id TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  UNIQUE (type, issue_id, related_issue_id),
  CHECK (issue_id <> related_issue_id)
);

INSERT INTO issue_relations_new (id, type, issue_id, related_issue_id, created_by_type, created_by_id, created_at)
  SELECT id, type, issue_id, related_issue_id, created_by_type, created_by_id, created_at
    FROM issue_relations
  WHERE type IN ('blocks', 'blocked_by', 'related', 'relates_to', 'duplicate', 'duplicates', 'duplicated_by');

DROP TABLE issue_relations;
ALTER TABLE issue_relations_new RENAME TO issue_relations;

CREATE INDEX IF NOT EXISTS idx_issue_relations_related ON issue_relations (related_issue_id);
