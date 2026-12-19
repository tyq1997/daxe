/**
 * AND-7：删除墓碑。
 *
 * 事项删除后行本身可能已不存在，但客户端仍可能持有旧快照并在重放时提交更新。
 * 墓碑独立于 `sync_changes` 保留窗口存在：快照排除已墓碑实体，push 更新被拒绝，
 * 从而保证「重放不会复活已删事项」。
 */
import type { DbHandle } from '../../db/client.ts';

export interface TombstoneRow {
  entity_type: string;
  entity_id: string;
  team_id: string;
  version: number;
  deleted_at: string;
  client_id: string | null;
  device_id: string | null;
}

export interface TombstoneInput {
  entityType: string;
  entityId: string;
  teamId: string;
  version: number;
  deletedAt?: string;
  clientId?: string | null;
  deviceId?: string | null;
}

/** 读取实体墓碑；不存在返回 undefined。 */
export function findTombstone(
  sqlite: DbHandle['sqlite'],
  entityType: string,
  entityId: string,
): TombstoneRow | undefined {
  return sqlite
    .prepare(
      'SELECT entity_type, entity_id, team_id, version, deleted_at, client_id, device_id FROM sync_tombstones WHERE entity_type = ? AND entity_id = ?',
    )
    .get(entityType, entityId) as TombstoneRow | undefined;
}

/**
 * 写入墓碑（幂等）。
 *
 * 版本只增不减：删除事件重放/并发到达时，较旧的删除不能把墓碑版本写回去。
 */
export function recordTombstone(sqlite: DbHandle['sqlite'], input: TombstoneInput): number {
  const at = input.deletedAt ?? new Date().toISOString();
  sqlite
    .prepare(
      `INSERT INTO sync_tombstones
         (entity_type, entity_id, team_id, version, deleted_at, client_id, device_id)
       VALUES (?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(entity_type, entity_id) DO UPDATE SET
         team_id = excluded.team_id,
         version = MAX(sync_tombstones.version, excluded.version),
         deleted_at = CASE
           WHEN excluded.version >= sync_tombstones.version THEN excluded.deleted_at
           ELSE sync_tombstones.deleted_at
         END,
         client_id = CASE
           WHEN excluded.version >= sync_tombstones.version THEN excluded.client_id
           ELSE sync_tombstones.client_id
         END,
         device_id = CASE
           WHEN excluded.version >= sync_tombstones.version THEN excluded.device_id
           ELSE sync_tombstones.device_id
         END`,
    )
    .run(
      input.entityType,
      input.entityId,
      input.teamId,
      Math.max(1, Math.trunc(input.version || 1)),
      at,
      input.clientId ?? 'server',
      input.deviceId ?? 'server',
    );
  return (findTombstone(sqlite, input.entityType, input.entityId) as TombstoneRow).version;
}
