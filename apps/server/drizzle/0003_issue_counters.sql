-- TAN-9827：团队级 issue 编号计数器（DCL-1、DCL-2 …）
-- 编号必须在事务内递增；并发创建同团队时由 SQLite 行锁保证唯一。

create table if not exists issue_counters (
  team_id text primary key references teams(id) on delete cascade,
  next_value integer not null default 1 check (next_value >= 1)
);