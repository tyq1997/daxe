/**
 * AND-7 / TAN-11175：同步事件写入。
 *
 * `sync_changes` 是 pull 的唯一事件源，`seq` 由 SQLite AUTOINCREMENT 单调分配。
 * 业务写入（AND-6 的 recordChange）与同步 push 都通过这里追加事件，保证
 * 「业务变更与增量事件同一事务提交」；写入失败会让调用方事务整体回滚。
 *
 * TAN-11175 起 project/milestone 也进入增量事件流；项目可归属多个团队，
 * 因此事件按 project_teams 逐团队 fan-out，保证每个团队成员都能按自己的
 * 团队 ACL pull 到同一条业务变更，同时不会把事件泄露给无关团队。
 */
import type { DbHandle } from '../../db/client.ts';

/** pull 对外暴露的事件实体类型（Android 契约 v1 + TAN-11175 扩展）。 */
export const SYNC_EVENT_ENTITY_TYPES = [
  'issue',
  'comment',
  'activity',
  'project',
  'milestone',
] as const;
export type SyncEventEntityType = (typeof SYNC_EVENT_ENTITY_TYPES)[number];

/** `recordChange` 中允许桥接为同步事件的实体类型；团队/关系等仍只进账本。 */
const BRIDGED_ENTITY_TYPES = new Set(['issue', 'comment', 'project', 'milestone']);

export type SyncEventOp = 'create' | 'update' | 'delete';

/**
 * TAN-11178：拉取云端事件并回写本地库时，业务写入仍要进审计账本，但绝不能
 * 再追加本地 sync_changes（否则后台 worker 会把它当成新编辑再推回云端）。
 */
let suppressionDepth = 0;

export function withSyncEventSuppression<T>(run: () => T): T {
  suppressionDepth += 1;
  try {
    return run();
  } finally {
    suppressionDepth -= 1;
  }
}

export function syncEventsSuppressed(): boolean {
  return suppressionDepth > 0;
}

/**
 * 本地业务提交后通知后台 worker（事件驱动）。监听器只能做防抖/唤醒，
 * 不能在 appendSyncEvent 的调用事务里做网络 IO。
 */
type SyncActivityListener = () => void;
const activityListeners = new Set<SyncActivityListener>();

export function subscribeSyncActivity(listener: SyncActivityListener): () => void {
  activityListeners.add(listener);
  return () => activityListeners.delete(listener);
}

function notifySyncActivity(): void {
  for (const listener of activityListeners) {
    try {
      listener();
    } catch {
      /* 通知失败不能影响业务事务 */
    }
  }
}

export interface SyncEventInput {
  teamId: string | null;
  entityType: SyncEventEntityType;
  entityId: string;
  op: SyncEventOp;
  fields: Record<string, unknown>;
  version: number;
  clientId?: string;
  deviceId?: string;
  clientAt?: string;
  at?: string;
}

/** 追加一条增量事件；必须在业务事务内调用。 */
export function appendSyncEvent(sqlite: DbHandle['sqlite'], input: SyncEventInput): void {
  const now = input.at ?? new Date().toISOString();
  sqlite
    .prepare(
      `INSERT INTO sync_changes
         (team_id, entity_type, entity_id, op, fields_json, version,
          client_id, device_id, client_at, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      input.teamId ?? null,
      input.entityType,
      input.entityId,
      input.op,
      JSON.stringify(input.fields ?? {}),
      Math.max(0, Math.trunc(input.version || 0)),
      input.clientId ?? 'server',
      input.deviceId ?? 'server',
      input.clientAt ?? now,
      now,
    );
  notifySyncActivity();
}

/**
 * 同一业务变更按团队 fan-out。空团队列表退化为一条 team_id=NULL 的事件，
 * 保持本地单租户/无团队实体的旧行为。
 */
export function appendSyncEventForTeams(
  sqlite: DbHandle['sqlite'],
  input: Omit<SyncEventInput, 'teamId'> & { teamIds: Array<string | null | undefined> },
): void {
  const teams = [
    ...new Set(input.teamIds.map((team) => team?.trim()).filter((team): team is string => !!team)),
  ];
  const targets = teams.length > 0 ? teams : [null];
  for (const teamId of targets) appendSyncEvent(sqlite, { ...input, teamId });
}

/** 项目当前归属团队；没有 project_teams 行时返回空数组。 */
export function projectTeamIds(sqlite: DbHandle['sqlite'], projectId: string): string[] {
  return (
    sqlite
      .prepare('SELECT team_id AS teamId FROM project_teams WHERE project_id = ? ORDER BY team_id')
      .all(projectId) as Array<{ teamId: string }>
  ).map((row) => row.teamId);
}

/** AND-6 账本动作 → 同步事件 op。 */
export function syncOpForChangeAction(action: string): SyncEventOp {
  if (action === 'created' || action === 'added') return 'create';
  if (action === 'deleted' || action === 'removed') return 'delete';
  return 'update';
}

/** 账本 changes[] → 同步 fields 映射；删除事件显式带 deleted 标记，供客户端当墓碑处理。 */
export function fieldsFromChangeAction(
  action: string,
  changes: Array<{ field: string; from: unknown; to: unknown }> | undefined,
): Record<string, unknown> {
  const fields: Record<string, unknown> = {};
  for (const change of changes ?? []) {
    if (!change?.field) continue;
    fields[change.field] = change.to;
  }
  if (syncOpForChangeAction(action) === 'delete') fields['deleted'] = true;
  return fields;
}

interface CommentEventRow {
  issue_id: string;
  author_type: string;
  author_id: string;
  body: string;
  parent_id: string | null;
  edited_at: string | null;
  deleted_at: string | null;
}

/** 评论事件补齐父事项与真实作者，客户端不必再回查列表接口。 */
function enrichCommentFields(
  sqlite: DbHandle['sqlite'],
  commentId: string,
  fields: Record<string, unknown>,
): void {
  const row = sqlite
    .prepare(
      `SELECT issue_id, author_type, author_id, body, parent_id, edited_at, deleted_at
         FROM comments WHERE id = ?`,
    )
    .get(commentId) as CommentEventRow | undefined;
  if (!row) return;
  // 账本里的 body 是截断后的审计摘要，同步事件必须下发完整正文。
  fields['issueId'] = row.issue_id;
  fields['authorType'] = row.author_type;
  fields['authorId'] = row.author_id;
  fields['body'] = row.body;
  fields['parentId'] = row.parent_id;
  fields['editedAt'] = row.edited_at;
  if (row.deleted_at) fields['deleted'] = true;
}

/**
 * 把 AND-6 业务账本桥接为同步事件。
 *
 * issue/comment/project/milestone 都会进入事件流；项目与里程碑按 project_teams
 * fan-out。返回 false 表示该账本记录不属于同步事件流。
 */
export function bridgeChangeToSyncEvent(
  sqlite: DbHandle['sqlite'],
  input: {
    entityType: string;
    entityId: string;
    action: string;
    version: number;
    teamId?: string | null;
    projectId?: string | null;
    changes?: Array<{ field: string; from: unknown; to: unknown }>;
    metadata?: Record<string, unknown>;
    actorId?: string | null;
    clientId?: string;
    deviceId?: string;
    clientAt?: string;
    at?: string;
  },
): boolean {
  // 回写云端变更时由调用方用 withSyncEventSuppression 包住，避免回环重推。
  if (syncEventsSuppressed()) return false;
  if (!BRIDGED_ENTITY_TYPES.has(input.entityType)) return false;
  const fields = fieldsFromChangeAction(input.action, input.changes);
  let teamIds: Array<string | null | undefined> = [input.teamId ?? null];

  if (input.entityType === 'comment') {
    // 评论事件的 entityId 是评论 id；父事项放在 fields.issueId（与快照字段一致）。
    enrichCommentFields(sqlite, input.entityId, fields);
    if (typeof input.metadata?.['issueId'] === 'string') {
      fields['issueId'] ??= input.metadata['issueId'];
    }
    if (typeof input.metadata?.['parentId'] === 'string') {
      fields['parentId'] ??= input.metadata['parentId'];
    }
  } else if (input.entityType === 'project') {
    fields['projectId'] = input.entityId;
    if (typeof input.metadata?.['slug'] === 'string') fields['slug'] ??= input.metadata['slug'];
    const teams = projectTeamIds(sqlite, input.entityId);
    if (teams.length > 0) {
      fields['teamIds'] = fields['teamIds'] ?? teams;
      teamIds = teams;
    }
  } else if (input.entityType === 'milestone') {
    const projectId =
      input.projectId ??
      (typeof input.metadata?.['projectId'] === 'string'
        ? input.metadata['projectId']
        : ((
            sqlite.prepare('SELECT project_id AS projectId FROM milestones WHERE id = ?').get(
              input.entityId,
            ) as { projectId: string } | undefined
          )?.projectId ?? null));
    if (projectId) {
      fields['projectId'] = projectId;
      const teams = projectTeamIds(sqlite, projectId);
      if (teams.length > 0) teamIds = teams;
    }
  }

  appendSyncEventForTeams(sqlite, {
    entityType: input.entityType as SyncEventEntityType,
    entityId: input.entityId,
    op: syncOpForChangeAction(input.action),
    fields,
    version: input.version,
    clientId: input.clientId ?? input.actorId ?? 'server',
    deviceId: input.deviceId ?? 'server',
    clientAt: input.clientAt ?? input.at,
    at: input.at,
    teamIds,
  });
  return true;
}
