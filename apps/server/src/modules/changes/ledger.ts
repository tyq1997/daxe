/**
 * AND-6：通用变更账本。
 *
 * 约定：所有 `recordChange` 调用必须发生在业务写入所在的同一 SQLite 事务里。
 * 账本只追加不更新；行版本取自业务实体的 `version`，供客户端判断能否增量应用。
 */
import { randomUUID } from 'node:crypto';
import type { DbHandle } from '../../db/client.ts';
import { bridgeChangeToSyncEvent } from '../sync/events.ts';

export const CHANGE_ENTITY_TYPES = [
  'team',
  'project',
  'milestone',
  'issue',
  'comment',
  'issue_relation',
  'project_member',
] as const;

export type ChangeEntityType = (typeof CHANGE_ENTITY_TYPES)[number];

export type ChangeAction =
  | 'created'
  | 'updated'
  | 'archived'
  | 'restored'
  | 'deleted'
  | 'role_changed'
  | 'added'
  | 'removed'
  | 'reordered';

export interface EntityChangeInput {
  entityType: ChangeEntityType;
  entityId: string;
  action: string;
  version: number;
  teamId?: string | null;
  projectId?: string | null;
  actorType?: 'user' | 'agent' | 'system';
  actorId?: string | null;
  changes?: Array<{ field: string; from: unknown; to: unknown }>;
  metadata?: Record<string, unknown>;
  at?: string;
  /** AND-7：同步事件来源（在线编辑默认 server，同步 push 带客户端幂等上下文）。 */
  clientId?: string;
  deviceId?: string;
  clientAt?: string;
}

export interface EntityChangeView {
  id: string;
  teamId: string;
  projectId: string | null;
  entityType: string;
  entityId: string;
  action: string;
  version: number;
  actorType: string;
  actorId: string;
  changes: Array<{ field: string; from: unknown; to: unknown }>;
  metadata: Record<string, unknown>;
  createdAt: string;
}

export interface ChangeQuery {
  entityType?: string;
  entityId?: string;
  teamId?: string;
  projectId?: string;
  limit?: number;
  /** 只返回 id 小于该值的记录（keyset 倒序翻页）。 */
  before?: string;
}

interface ChangeRow {
  id: string;
  team_id: string;
  project_id: string | null;
  entity_type: string;
  entity_id: string;
  action: string;
  version: number;
  actor_type: string;
  actor_id: string;
  changes_json: string;
  metadata_json: string;
  created_at: string;
}

function parseJson<T>(raw: string, fallback: T): T {
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

/** 在调用方事务内追加一条变更记录。 */
export function recordChange(sqlite: DbHandle['sqlite'], input: EntityChangeInput): string {
  const id = randomUUID();
  sqlite
    .prepare(
      `INSERT INTO entity_changes
         (id, team_id, project_id, entity_type, entity_id, action, version,
          actor_type, actor_id, changes_json, metadata_json, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      id,
      input.teamId ?? '',
      input.projectId ?? null,
      input.entityType,
      input.entityId,
      input.action,
      Math.max(1, Math.trunc(input.version || 1)),
      input.actorType ?? 'user',
      input.actorId ?? 'local-user',
      JSON.stringify(input.changes ?? []),
      JSON.stringify(input.metadata ?? {}),
      input.at ?? new Date().toISOString(),
    );
  // AND-7 / TAN-11175：同一事务内追加增量事件。issue/comment/project/milestone
  // 都会桥接；项目与里程碑按 project_teams 逐团队 fan-out，团队/成员/关系等账本
  // 记录不进入同步事件流。
  bridgeChangeToSyncEvent(sqlite, {
    entityType: input.entityType,
    entityId: input.entityId,
    action: input.action,
    version: input.version,
    teamId: input.teamId,
    projectId: input.projectId,
    changes: input.changes,
    metadata: input.metadata,
    actorId: input.actorId,
    ...(input.clientId ? { clientId: input.clientId } : {}),
    ...(input.deviceId ? { deviceId: input.deviceId } : {}),
    ...(input.clientAt ? { clientAt: input.clientAt } : {}),
    ...(input.at ? { at: input.at } : {}),
  });
  return id;
}

function toView(row: ChangeRow): EntityChangeView {
  return {
    id: row.id,
    teamId: row.team_id,
    projectId: row.project_id,
    entityType: row.entity_type,
    entityId: row.entity_id,
    action: row.action,
    version: row.version,
    actorType: row.actor_type,
    actorId: row.actor_id,
    changes: parseJson(row.changes_json, []),
    metadata: parseJson(row.metadata_json, {}),
    createdAt: row.created_at,
  };
}

/** 按资源/团队查询变更记录（新的在前）。 */
export function listChanges(
  sqlite: DbHandle['sqlite'],
  query: ChangeQuery = {},
): EntityChangeView[] {
  const where: string[] = [];
  const params: unknown[] = [];
  if (query.entityType) {
    where.push('entity_type = ?');
    params.push(query.entityType);
  }
  if (query.entityId) {
    where.push('entity_id = ?');
    params.push(query.entityId);
  }
  if (query.teamId) {
    where.push('team_id = ?');
    params.push(query.teamId);
  }
  if (query.projectId) {
    where.push('project_id = ?');
    params.push(query.projectId);
  }
  if (query.before) {
    where.push('id < ?');
    params.push(query.before);
  }
  const limit = Math.min(Math.max(query.limit ?? 100, 1), 500);
  const sql = `SELECT * FROM entity_changes${
    where.length > 0 ? ` WHERE ${where.join(' AND ')}` : ''
  } ORDER BY created_at DESC, id DESC LIMIT ?`;
  const rows = sqlite.prepare(sql).all(...params, limit) as ChangeRow[];
  return rows.map(toView);
}

/** 某实体当前最新一条变更的版本；没有记录时返回 null。 */
export function latestChangeVersion(
  sqlite: DbHandle['sqlite'],
  entityType: string,
  entityId: string,
): number | null {
  const row = sqlite
    .prepare(
      `SELECT version FROM entity_changes
        WHERE entity_type = ? AND entity_id = ?
        ORDER BY created_at DESC, id DESC LIMIT 1`,
    )
    .get(entityType, entityId) as { version: number } | undefined;
  return row?.version ?? null;
}
