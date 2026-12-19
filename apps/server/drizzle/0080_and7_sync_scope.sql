-- AND-7：同步授权范围、分页快照、事件游标与删除墓碑。
--
-- - sync_tombstones：实体删除后独立保留墓碑。事项行可硬删，但墓碑必须在
--   sync_changes 保留窗口之外继续存在，才能拒绝旧客户端重放更新并让快照排除已删实体；
-- - sync_mutations.team_id：幂等缓存按团队记录，重放旧 mutation 时先重新授权，
--   成员被移出团队后不能借缓存继续读写；
-- - idx_sync_changes_team_seq：pull 的 (team_id, seq) 范围扫描索引。
CREATE TABLE IF NOT EXISTS sync_tombstones (
  entity_type TEXT NOT NULL,
  entity_id TEXT NOT NULL,
  team_id TEXT NOT NULL,
  version INTEGER NOT NULL DEFAULT 1,
  deleted_at TEXT NOT NULL,
  client_id TEXT,
  device_id TEXT,
  PRIMARY KEY (entity_type, entity_id)
);
CREATE INDEX IF NOT EXISTS idx_sync_tombstones_team
  ON sync_tombstones (team_id, entity_type, entity_id);

ALTER TABLE sync_mutations ADD COLUMN team_id TEXT;

CREATE INDEX IF NOT EXISTS idx_sync_changes_team_seq
  ON sync_changes (team_id, seq);
