-- AND-7 回滚：删除墓碑、幂等缓存的团队列与范围索引。
DROP INDEX IF EXISTS idx_sync_changes_team_seq;
ALTER TABLE sync_mutations DROP COLUMN team_id;
DROP INDEX IF EXISTS idx_sync_tombstones_team;
DROP TABLE IF EXISTS sync_tombstones;
