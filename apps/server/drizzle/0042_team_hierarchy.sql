-- TAN-11005：子团队、父团队关联与设置继承。
--
-- 设计要点：
-- 1) 层级只有一列 teams.parent_team_id（自引用，ON DELETE SET NULL）：
--    父团队被删除时子团队自动升为根团队，不会连带删除子团队的数据。
-- 2) 继承按领域显式开关，不做“全有或全无”：状态、周期排期配置、标签各自一列。
--    默认 0（不继承）——升级后既有团队的行为与升级前完全一致。
-- 3) 继承是**读取时解析**，不复制数据：父团队改动即时对开启继承的子团队生效，
--    关闭继承后子团队立刻回到自己的配置（“覆盖后行为独立”）。
-- 4) 是否可挂靠、是否成环由服务层校验（SQLite 无法表达跨行约束）；
--    但保留 CHECK 约束兜底，避免出现 parent_team_id = id 的自环脏数据。
-- 5) 幂等性：ADD COLUMN 由 migrate.ts 的 schema_migrations 记录保证只执行一次，
--    索引与 CHECK 均为 IF NOT EXISTS / 建表语句内约束。

ALTER TABLE teams ADD COLUMN parent_team_id TEXT REFERENCES teams(id) ON DELETE SET NULL;
ALTER TABLE teams ADD COLUMN inherit_states INTEGER NOT NULL DEFAULT 0 CHECK (inherit_states IN (0, 1));
ALTER TABLE teams ADD COLUMN inherit_cycles INTEGER NOT NULL DEFAULT 0 CHECK (inherit_cycles IN (0, 1));
ALTER TABLE teams ADD COLUMN inherit_labels INTEGER NOT NULL DEFAULT 0 CHECK (inherit_labels IN (0, 1));

CREATE INDEX IF NOT EXISTS idx_teams_parent ON teams (parent_team_id);

-- 自环兜底：父团队不能是自己。跨层级成环由服务层在事务内校验（见 hierarchy.ts）。
CREATE TRIGGER IF NOT EXISTS teams_no_self_parent
BEFORE UPDATE OF parent_team_id ON teams
FOR EACH ROW
WHEN NEW.parent_team_id IS NOT NULL AND NEW.parent_team_id = NEW.id
BEGIN
  SELECT RAISE(ABORT, 'team cannot be its own parent');
END;

CREATE TRIGGER IF NOT EXISTS teams_no_self_parent_insert
BEFORE INSERT ON teams
FOR EACH ROW
WHEN NEW.parent_team_id IS NOT NULL AND NEW.parent_team_id = NEW.id
BEGIN
  SELECT RAISE(ABORT, 'team cannot be its own parent');
END;
