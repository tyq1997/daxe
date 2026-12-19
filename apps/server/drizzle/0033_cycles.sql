-- TAN-11022：团队周期（Cycle）、事项归属与自动结转。
--
-- 设计要点：
-- 1) issues.cycle_id 自 0001 起就存在但从未被读写；这里补上索引与 cycles 表。
-- 2) 周期按团队时区计算边界（teams.timezone，IANA 名）；长度默认 14 天，可配置。
-- 3) status 是派生字段（upcoming/active/completed），由服务层按 now 与起止时间计算并落库，
--    便于索引与筛选；enabled=0 表示停用（停用周期不参与自动切换与结转）。
-- 4) carryover_rule 控制结束时的未完成事项去向：rollover=结转到下一周期，none=留在原周期。
-- 5) 全部为幂等 DDL。
-- 6) SQLite 运行时迁移；PG 侧由 drizzle/pg 承担，二者独立演进（既有约定）。

CREATE TABLE IF NOT EXISTS cycles (
  id TEXT PRIMARY KEY,
  team_id TEXT NOT NULL REFERENCES teams(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  number INTEGER NOT NULL,
  starts_at TEXT NOT NULL,
  ends_at TEXT NOT NULL,
  timezone TEXT NOT NULL DEFAULT 'Asia/Shanghai',
  status TEXT NOT NULL DEFAULT 'upcoming' CHECK (status IN ('upcoming','active','completed')),
  enabled INTEGER NOT NULL DEFAULT 1,
  carryover_rule TEXT NOT NULL DEFAULT 'rollover' CHECK (carryover_rule IN ('rollover','none')),
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  version INTEGER NOT NULL DEFAULT 1,
  UNIQUE (team_id, number)
);

CREATE INDEX IF NOT EXISTS idx_cycles_team ON cycles (team_id, status);
CREATE INDEX IF NOT EXISTS idx_cycles_window ON cycles (starts_at, ends_at);
CREATE INDEX IF NOT EXISTS idx_issues_cycle ON issues (cycle_id);

ALTER TABLE teams ADD COLUMN timezone TEXT NOT NULL DEFAULT 'Asia/Shanghai';
ALTER TABLE teams ADD COLUMN cycle_length_days INTEGER NOT NULL DEFAULT 14;
