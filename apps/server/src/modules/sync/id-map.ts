/**
 * AND-8：本地 ID ↔ 云端 ID 映射。
 *
 * 首次导入时桌面库的事项 ID 与云端新建的实体 ID 不同；映射表是幂等的核心：
 * 第二次导入（包括换一台 PC、换一个 clientId）先按 `(team, type, localId)` 命中
 * 映射，直接跳过/更新，不会重复创建。
 */
import type { DbHandle } from '../../db/client.ts';

/** TAN-11175：团队、项目、里程碑、事项、评论都参与本地 → 云端 ID 映射。 */
export const SYNC_ID_ENTITY_TYPES = ['team', 'project', 'milestone', 'issue', 'comment'] as const;
export type SyncIdEntityType = (typeof SYNC_ID_ENTITY_TYPES)[number];

export function isSyncIdEntityType(value: string): value is SyncIdEntityType {
  return (SYNC_ID_ENTITY_TYPES as readonly string[]).includes(value);
}

export interface SyncIdMapRow {
  teamId: string;
  entityType: string;
  localId: string;
  cloudId: string;
  clientId: string;
  localVersion: number;
  createdAt: string;
  updatedAt: string;
}

interface RawRow {
  team_id: string;
  entity_type: string;
  local_id: string;
  cloud_id: string;
  client_id: string;
  local_version: number;
  created_at: string;
  updated_at: string;
}

function toView(row: RawRow): SyncIdMapRow {
  return {
    teamId: row.team_id,
    entityType: row.entity_type,
    localId: row.local_id,
    cloudId: row.cloud_id,
    clientId: row.client_id,
    localVersion: Number(row.local_version),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export function findIdMap(
  sqlite: DbHandle['sqlite'],
  teamId: string,
  entityType: SyncIdEntityType,
  localId: string,
): SyncIdMapRow | undefined {
  const row = sqlite
    .prepare(
      `SELECT * FROM sync_id_map
        WHERE team_id = ? AND entity_type = ? AND local_id = ?`,
    )
    .get(teamId, entityType, localId) as RawRow | undefined;
  return row ? toView(row) : undefined;
}

/** 更新路径只有本地 ID、还没有团队上下文时用；同 ID 跨团队时由调用方再用团队消歧。 */
export function findIdMapByLocal(
  sqlite: DbHandle['sqlite'],
  entityType: SyncIdEntityType,
  localId: string,
): SyncIdMapRow | undefined {
  const row = sqlite
    .prepare(
      `SELECT * FROM sync_id_map WHERE entity_type = ? AND local_id = ? ORDER BY updated_at DESC LIMIT 1`,
    )
    .get(entityType, localId) as RawRow | undefined;
  return row ? toView(row) : undefined;
}

export function findIdMapByCloud(
  sqlite: DbHandle['sqlite'],
  entityType: SyncIdEntityType,
  cloudId: string,
): SyncIdMapRow | undefined {
  const row = sqlite
    .prepare(`SELECT * FROM sync_id_map WHERE entity_type = ? AND cloud_id = ? LIMIT 1`)
    .get(entityType, cloudId) as RawRow | undefined;
  return row ? toView(row) : undefined;
}

export function listIdMaps(
  sqlite: DbHandle['sqlite'],
  teamId: string,
  entityType?: SyncIdEntityType,
): SyncIdMapRow[] {
  const rows = (
    entityType
      ? sqlite
          .prepare(
            `SELECT * FROM sync_id_map
              WHERE team_id = ? AND entity_type = ?
              ORDER BY entity_type ASC, local_id ASC`,
          )
          .all(teamId, entityType)
      : sqlite
          .prepare(
            `SELECT * FROM sync_id_map
              WHERE team_id = ?
              ORDER BY entity_type ASC, local_id ASC`,
          )
          .all(teamId)
  ) as RawRow[];
  return rows.map(toView);
}

export interface UpsertIdMapInput {
  teamId: string;
  entityType: SyncIdEntityType;
  localId: string;
  cloudId: string;
  clientId: string;
  localVersion: number;
  now?: string;
}

/** 写入/更新映射；local_version 只增不减，避免旧导入把新版本回退。 */
export function upsertIdMap(sqlite: DbHandle['sqlite'], input: UpsertIdMapInput): SyncIdMapRow {
  const now = input.now ?? new Date().toISOString();
  sqlite
    .prepare(
      `INSERT INTO sync_id_map
         (team_id, entity_type, local_id, cloud_id, client_id, local_version, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(team_id, entity_type, local_id) DO UPDATE SET
         cloud_id = excluded.cloud_id,
         client_id = excluded.client_id,
         local_version = MAX(sync_id_map.local_version, excluded.local_version),
         updated_at = excluded.updated_at`,
    )
    .run(
      input.teamId,
      input.entityType,
      input.localId,
      input.cloudId,
      input.clientId,
      Math.max(0, Math.trunc(input.localVersion)),
      now,
      now,
    );
  const row = findIdMap(sqlite, input.teamId, input.entityType, input.localId);
  if (!row) throw new Error('ID 映射写入失败');
  return row;
}
