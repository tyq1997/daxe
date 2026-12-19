-- AND-8：桌面工作区首次导入的本地 ID ↔ 云端 ID 映射。
--
-- - 映射按 (team_id, entity_type, local_id) 唯一：同一份本地库副本重复导入、
--   或换一台 PC 再导入，都会命中已有映射，不会在云端重复创建事项；
-- - cloud_id 唯一索引保证一个云端实体最多只对应一个本地来源（link 场景除外）；
-- - local_version 记录上次成功导入的本地版本，预览据此区分 update / skip。
CREATE TABLE IF NOT EXISTS sync_id_map (
  team_id TEXT NOT NULL,
  entity_type TEXT NOT NULL,
  local_id TEXT NOT NULL,
  cloud_id TEXT NOT NULL,
  client_id TEXT NOT NULL,
  local_version INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (team_id, entity_type, local_id)
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_sync_id_map_cloud
  ON sync_id_map (entity_type, cloud_id);

CREATE INDEX IF NOT EXISTS idx_sync_id_map_team
  ON sync_id_map (team_id, entity_type);
