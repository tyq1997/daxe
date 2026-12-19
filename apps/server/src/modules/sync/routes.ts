/**
 * 离线同步 API（TAN-9886 / M6-3；AND-7 扩展）。
 *
 * - `POST /api/sync/push`：接收客户端 outbox；按 `(client_id, mutation.id)` 幂等，
 *   字段级 LWW 合并 issue，评论/活动 append-only；写 activities 与 sync_changes。
 * - `GET /api/sync/pull?cursor=&team=`：只返回已认证用户可访问团队的增量事件；
 *   游标早于保留窗口或跨团队使用时返回 `410 CURSOR_EXPIRED`。
 * - `GET /api/sync/snapshot?team=&page=&limit=`：分页全量快照，供首次加载/游标失效重建。
 *
 * 授权范围一律由服务端从 JWT + membership 推导；`team` 查询参数只是筛选提示。
 * 无 JWT 的本地单租户模式（本机 dashboard token / AUTH_TOKEN 关闭）保留旧行为。
 */
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import type { DbHandle } from '../../db/client.ts';
import { mergeLww, sortMutations, type SyncMutation } from '@daex/core';
import { randomUUID } from 'node:crypto';
import { appError } from '../../http/errors.ts';
import { actorIdFromRequest, type AuthzRoutesDeps } from '../authz/routes.ts';
import { resolveRole } from '../authz/policy.ts';
import { can } from '../teams/roles.ts';
import { appendSyncEvent, projectTeamIds } from './events.ts';
import { findTombstone, recordTombstone } from './tombstones.ts';
import { ISSUE_FIELD_COLUMNS, ISSUE_FIELDS } from './fields.ts';
import {
  findIdMapByLocal,
  isSyncIdEntityType,
  listIdMaps,
  type SyncIdEntityType,
} from './id-map.ts';
import {
  applyImport,
  createIssueFromLocal,
  exportLocalSync,
  previewImport,
  type ImportEntityType,
  type ImportApplyInput,
  type ImportPreviewInput,
  type ImportResolution,
} from './import.ts';
import {
  createCommentFromLocal,
  createMilestoneFromLocal,
  createProjectFromLocal,
  deleteCommentFromLocal,
  deleteMilestoneFromLocal,
  deleteProjectFromLocal,
  getCommentRow,
  getMilestoneRow,
  getProjectRow,
  linkTeamFromLocal,
  resolveIssueRef,
  resolveMilestoneRef,
  resolveProjectRef,
  updateCommentFromLocal,
  updateMilestoneFromLocal,
  updateProjectFromLocal,
} from './entities.ts';

const MutationSchema = z
  .object({
    id: z.string().trim().min(1).max(128),
    entityType: z.enum(['issue', 'comment', 'activity', 'project', 'milestone', 'team']),
    entityId: z.string().trim().min(1).max(128),
    op: z.enum(['create', 'update', 'delete']),
    fields: z.record(z.string(), z.unknown()),
    baseVersion: z.number().int().min(0).default(0),
    clientAt: z.string().trim().min(1).max(64),
    deviceId: z.string().trim().min(1).max(128),
    clientId: z.string().trim().min(1).max(128),
    /** TAN-11175：应用远端事件时带上的回环抑制上下文。 */
    echoOfSeq: z.number().int().min(0).optional(),
    origin: z.enum(['local', 'pull']).optional(),
  })
  .strict();

const PushSchema = z
  .object({
    clientId: z.string().trim().min(1).max(128),
    deviceId: z.string().trim().min(1).max(128),
    mutations: z.array(MutationSchema).max(2000),
  })
  .strict();

const PullQuerySchema = z.object({
  cursor: z.coerce.number().int().min(0).default(0),
  limit: z.coerce.number().int().min(1).max(500).default(200),
  /** 筛选提示；服务端仍以身份可访问团队为准。 */
  team: z.string().trim().min(1).max(160).optional(),
});

const SnapshotQuerySchema = z.object({
  team: z.string().trim().min(1).max(160),
  page: z.coerce.number().int().min(0).default(0),
  limit: z.coerce.number().int().min(1).max(500).default(200),
});

const ExportQuerySchema = z.object({
  team: z.string().trim().min(1).max(160),
  offset: z.coerce.number().int().min(0).default(0),
  limit: z.coerce.number().int().min(1).max(2000).default(500),
  updatedSince: z.string().trim().min(1).max(64).optional(),
  /** 逗号分隔；缺省只导出 issue（兼容 AND-8 客户端）。 */
  entityTypes: z.string().trim().min(1).max(200).optional(),
});

const LocalIssueItemSchema = z
  .object({
    entityType: z.enum(['team', 'project', 'milestone', 'issue', 'comment']),
    localId: z.string().trim().min(1).max(128),
    localVersion: z.number().int().min(0),
    fields: z.record(z.string(), z.unknown()),
  })
  .strict();

const ImportPreviewSchema = z
  .object({
    clientId: z.string().trim().min(1).max(128),
    teamId: z.string().trim().min(1).max(160),
    items: z.array(LocalIssueItemSchema).max(2000),
  })
  .strict();

const ImportApplySchema = ImportPreviewSchema.extend({
  previewToken: z.string().trim().min(1).max(128).optional(),
  resolutions: z.record(z.string(), z.enum(['local', 'cloud'])).optional(),
}).strict();

const IdMapQuerySchema = z.object({
  team: z.string().trim().min(1).max(160),
  entityType: z.enum(['team', 'project', 'milestone', 'issue', 'comment']).optional(),
});

interface IssueRow {
  id: string;
  team_id: string;
  project_id: string | null;
  version: number;
  [key: string]: unknown;
}

interface PushResult {
  mutationId: string;
  ok: boolean;
  entityId: string;
  version?: number;
  accepted?: string[];
  conflicts?: Array<{ field: string; winner: 'incoming' | 'existing'; existing?: unknown }>;
  error?: string;
  /** TAN-11175：本次 mutation 被识别为 pull 回写，未写新事件。 */
  suppressed?: boolean;
}

interface SyncIdentity {
  actorId: string | null;
  local: boolean;
  teams: string[];
}

interface PlannedMutation {
  mutation: SyncMutation;
  cached?: PushResult;
  cachedEntityId?: string;
  teamId: string | null;
}

interface SyncMutationWithEcho extends SyncMutation {
  echoOfSeq?: number;
  origin?: 'local' | 'pull';
}

export interface SyncRoutesDeps {
  db: () => DbHandle;
  /** M7 JWT：从 Authorization: Bearer 解析当前用户。 */
  auth?: AuthzRoutesDeps['auth'];
  /** 本地单租户模式：AUTH_TOKEN 关闭，或请求携带匹配的 x-daex-token。 */
  localTokenAuthorized?: (request: FastifyRequest) => boolean;
}

function fail(
  reply: FastifyReply,
  status: number,
  message: string,
  details?: unknown,
): FastifyReply {
  return reply.status(status).send({
    error: {
      code: status === 404 ? 'NOT_FOUND' : status === 403 ? 'FORBIDDEN' : 'VALIDATION_ERROR',
      message,
      ...(details ? { details } : {}),
    },
  });
}

function headerValue(request: FastifyRequest, name: string): string | null {
  const raw = request.headers[name];
  return typeof raw === 'string' && raw.trim() ? raw.trim() : null;
}

function membershipTeams(sqlite: DbHandle['sqlite'], actorId: string): string[] {
  const rows = sqlite
    .prepare('SELECT team_id AS teamId FROM memberships WHERE user_id = ? ORDER BY team_id')
    .all(actorId) as Array<{ teamId: string }>;
  return rows.map((row) => row.teamId);
}

function allTeams(sqlite: DbHandle['sqlite']): string[] {
  return (sqlite.prepare('SELECT id FROM teams ORDER BY id').all() as Array<{ id: string }>).map(
    (row) => row.id,
  );
}

/**
 * 解析同步身份：
 * - 有 Bearer JWT：必须有效，团队范围来自 membership；
 * - 无 JWT：只允许本地单租户模式（AUTH_TOKEN 关闭或匹配 x-daex-token）；
 *   带 `x-daex-team` 却没有 JWT 一律 401，禁止用旧静态 token 冒充团队成员。
 */
function resolveIdentity(request: FastifyRequest, deps: SyncRoutesDeps): SyncIdentity {
  const sqlite = deps.db().sqlite;
  const actorId = actorIdFromRequest(request, deps.auth);
  if (actorId) {
    return { actorId, local: false, teams: membershipTeams(sqlite, actorId) };
  }
  if (headerValue(request, 'x-daex-team')) {
    throw appError('UNAUTHORIZED', '需要登录');
  }
  if (!deps.localTokenAuthorized?.(request)) {
    throw appError('UNAUTHORIZED', '需要登录');
  }
  return { actorId: null, local: true, teams: allTeams(sqlite) };
}

/** 解析并校验筛选团队；客户端传入的外团队不能成为授权依据。 */
function effectiveTeam(
  request: FastifyRequest,
  identity: SyncIdentity,
  queryTeam?: string,
): string | null {
  const headerTeam = headerValue(request, 'x-daex-team');
  if (headerTeam && queryTeam && headerTeam !== queryTeam) {
    throw appError('NOT_FOUND', '资源不存在');
  }
  const team = queryTeam ?? headerTeam ?? null;
  if (team && !identity.teams.includes(team)) {
    throw appError('FORBIDDEN', '无权访问该团队');
  }
  return team;
}

/** 首次导入/映射读取的团队级授权；本地单租户模式直接放行。 */
function requireTeamPermission(
  handle: DbHandle,
  identity: SyncIdentity,
  teamId: string,
  permission: 'issue.read' | 'issue.write',
): void {
  if (identity.local) return;
  if (!identity.teams.includes(teamId)) {
    throw appError('FORBIDDEN', '无权访问该团队');
  }
  const role = identity.actorId ? resolveRole(handle, teamId, identity.actorId) : null;
  if (!can(role, permission)) throw appError('FORBIDDEN', '缺少同步写权限');
}

function scopeClause(
  identity: SyncIdentity,
  team: string | null,
  column = 'team_id',
): { sql: string; params: string[] } {
  if (team) return { sql: `${column} = ?`, params: [team] };
  if (identity.local) return { sql: '1 = 1', params: [] };
  if (identity.teams.length === 0) return { sql: '1 = 0', params: [] };
  return {
    sql: `${column} IN (${identity.teams.map(() => '?').join(', ')})`,
    params: identity.teams,
  };
}

function permissionFor(mutation: SyncMutation): 'issue.write' | 'issue.delete' {
  return mutation.entityType === 'issue' && mutation.op === 'delete'
    ? 'issue.delete'
    : 'issue.write';
}

function authorizeMutation(
  handle: DbHandle,
  identity: SyncIdentity,
  headerTeam: string | null,
  mutation: SyncMutation,
  targetTeamId: string | null,
): void {
  if (headerTeam && targetTeamId && headerTeam !== targetTeamId) {
    throw appError('NOT_FOUND', '资源不存在');
  }
  if (identity.local) return;
  if (!targetTeamId || !identity.teams.includes(targetTeamId)) {
    throw appError('FORBIDDEN', '无权写入该团队');
  }
  const role = identity.actorId ? resolveRole(handle, targetTeamId, identity.actorId) : null;
  if (!can(role, permissionFor(mutation))) {
    throw appError('FORBIDDEN', '缺少同步写权限');
  }
}

/** 客户端可能仍用本地 ID 发 update/delete；命中映射时改写到云端 ID。 */
function resolveIssueId(sqlite: DbHandle['sqlite'], entityId: string): string {
  const existing = sqlite.prepare('SELECT 1 FROM issues WHERE id = ?').get(entityId);
  if (existing) return entityId;
  return findIdMapByLocal(sqlite, 'issue', entityId)?.cloudId ?? entityId;
}

function mutationTargetTeam(
  sqlite: DbHandle['sqlite'],
  mutation: SyncMutation,
): { teamId: string | null; tombstoneVersion?: number } {
  if (mutation.entityType === 'issue') {
    if (mutation.op === 'create') {
      const mapped = findIdMapByLocal(sqlite, 'issue', mutation.entityId);
      if (mapped) return { teamId: mapped.teamId };
      const fieldTeam = mutation.fields['teamId'];
      if (typeof fieldTeam === 'string' && fieldTeam.trim()) {
        return { teamId: fieldTeam.trim() };
      }
    }
    const entityId =
      mutation.op === 'create' ? mutation.entityId : resolveIssueId(sqlite, mutation.entityId);
    const row = sqlite
      .prepare('SELECT team_id AS teamId FROM issues WHERE id = ?')
      .get(entityId) as { teamId: string } | undefined;
    if (row) return { teamId: row.teamId };
    const tombstone = findTombstone(sqlite, 'issue', entityId);
    if (tombstone) return { teamId: tombstone.team_id, tombstoneVersion: tombstone.version };
    return { teamId: null };
  }
  if (mutation.entityType === 'project') {
    const mapped = findIdMapByLocal(sqlite, 'project', mutation.entityId);
    if (mapped) return { teamId: mapped.teamId };
    const fieldTeam = mutation.fields['teamId'];
    if (mutation.op === 'create' && typeof fieldTeam === 'string' && fieldTeam.trim()) {
      return { teamId: fieldTeam.trim() };
    }
    const fieldTeams = mutation.fields['teamIds'];
    if (mutation.op === 'create' && Array.isArray(fieldTeams) && typeof fieldTeams[0] === 'string') {
      return { teamId: fieldTeams[0] };
    }
    const row = sqlite
      .prepare('SELECT team_id AS teamId FROM projects WHERE id = ?')
      .get(mutation.entityId) as { teamId: string | null } | undefined;
    if (row) return { teamId: row.teamId ?? projectTeamIds(sqlite, mutation.entityId)[0] ?? null };
    const tombstone = findTombstone(sqlite, 'project', mutation.entityId);
    if (tombstone) return { teamId: tombstone.team_id, tombstoneVersion: tombstone.version };
    return { teamId: null };
  }
  if (mutation.entityType === 'milestone') {
    const mapped = findIdMapByLocal(sqlite, 'milestone', mutation.entityId);
    const milestoneId = mapped?.cloudId ?? mutation.entityId;
    const row = sqlite
      .prepare('SELECT project_id AS projectId FROM milestones WHERE id = ?')
      .get(milestoneId) as { projectId: string } | undefined;
    if (row) {
      const project = sqlite
        .prepare('SELECT team_id AS teamId FROM projects WHERE id = ?')
        .get(row.projectId) as { teamId: string | null } | undefined;
      return {
        teamId: project?.teamId ?? projectTeamIds(sqlite, row.projectId)[0] ?? null,
      };
    }
    if (mapped) return { teamId: mapped.teamId };
    const fieldProject =
      typeof mutation.fields['projectId'] === 'string' ? mutation.fields['projectId'] : null;
    const projectMap = fieldProject
      ? findIdMapByLocal(sqlite, 'project', fieldProject)
      : undefined;
    if (projectMap) return { teamId: projectMap.teamId };
    const tombstone = findTombstone(sqlite, 'milestone', milestoneId);
    if (tombstone) return { teamId: tombstone.team_id, tombstoneVersion: tombstone.version };
    const fieldTeam = mutation.fields['teamId'];
    return {
      teamId: typeof fieldTeam === 'string' && fieldTeam.trim() ? fieldTeam.trim() : null,
    };
  }
  if (mutation.entityType === 'team') {
    const mapped = findIdMapByLocal(sqlite, 'team', mutation.entityId);
    if (mapped) return { teamId: mapped.teamId };
    for (const candidate of [
      mutation.fields['cloudTeamId'],
      mutation.fields['teamId'],
      mutation.entityId,
    ]) {
      if (typeof candidate !== 'string' || !candidate.trim()) continue;
      const row = sqlite.prepare('SELECT id FROM teams WHERE id = ?').get(candidate) as
        | { id: string }
        | undefined;
      if (row) return { teamId: row.id };
    }
    const key = mutation.fields['key'];
    if (typeof key === 'string' && key.trim()) {
      const rows = sqlite
        .prepare('SELECT id FROM teams WHERE key = ? ORDER BY created_at ASC, id ASC LIMIT 2')
        .all(key.trim()) as Array<{ id: string }>;
      if (rows.length === 1 && rows[0]) return { teamId: rows[0].id };
    }
    return { teamId: null };
  }
  // comment/activity 的 entityId 是父事项 id；从父事项取团队，避免跨团队评论。
  const parent = sqlite
    .prepare('SELECT team_id AS teamId FROM issues WHERE id = ?')
    .get(resolveIssueId(sqlite, mutation.entityId)) as { teamId: string } | undefined;
  if (parent) return { teamId: parent.teamId };
  const fieldIssue = mutation.fields['issueId'];
  if (typeof fieldIssue === 'string' && fieldIssue.trim()) {
    const byField = sqlite
      .prepare('SELECT team_id AS teamId FROM issues WHERE id = ?')
      .get(resolveIssueId(sqlite, fieldIssue)) as { teamId: string } | undefined;
    if (byField) return { teamId: byField.teamId };
  }
  return { teamId: null };
}

function planMutations(
  handle: DbHandle,
  identity: SyncIdentity,
  headerTeam: string | null,
  mutations: SyncMutation[],
): PlannedMutation[] {
  const sqlite = handle.sqlite;
  return mutations.map((mutation) => {
    const cachedRow = sqlite
      .prepare(
        'SELECT response_json, team_id AS teamId FROM sync_mutations WHERE client_id = ? AND id = ?',
      )
      .get(mutation.clientId, mutation.id) as
      { response_json: string; teamId: string | null } | undefined;
    const target = mutationTargetTeam(sqlite, mutation);
    const teamId = cachedRow?.teamId ?? target.teamId;
    // 缓存命中也要重新授权：成员被移出团队后不能借旧幂等结果继续读/写。
    authorizeMutation(handle, identity, headerTeam, mutation, teamId);
    const planned: PlannedMutation = { mutation, teamId };
    if (cachedRow) {
      const cached = JSON.parse(cachedRow.response_json) as PushResult;
      planned.cached = cached;
      planned.cachedEntityId = cached.entityId;
    }
    return planned;
  });
}

function cursorExpired(
  reply: FastifyReply,
  input: {
    requestedCursor: number;
    earliestCursor: number;
    latestCursor: number;
    team: string | null;
    identity: SyncIdentity;
  },
): FastifyReply {
  const snapshotUrl = input.team
    ? `/api/sync/snapshot?team=${encodeURIComponent(input.team)}`
    : input.identity.teams.length === 1
      ? `/api/sync/snapshot?team=${encodeURIComponent(input.identity.teams[0]!)}`
      : '/api/sync/snapshot';
  return reply.status(410).send({
    error: {
      code: 'CURSOR_EXPIRED',
      message: '游标早于服务端保留窗口，请重新获取快照',
      details: {
        requestedCursor: input.requestedCursor,
        earliestCursor: input.earliestCursor,
        latestCursor: input.latestCursor,
        snapshotUrl,
        resource: input.team
          ? `team:${input.team}`
          : input.identity.actorId
            ? `user:${input.identity.actorId}`
            : 'local',
      },
    },
  });
}

export function registerSyncRoutes(app: FastifyInstance, deps: SyncRoutesDeps): void {
  app.post('/api/sync/push', async (request, reply) => {
    const parsed = PushSchema.safeParse(request.body ?? {});
    if (!parsed.success) {
      return fail(
        reply,
        400,
        '同步参数不合法',
        parsed.error.issues.map((issue) => issue.message),
      );
    }
    const handle = deps.db();
    const db = handle.sqlite;
    const identity = resolveIdentity(request, deps);
    const headerTeam = headerValue(request, 'x-daex-team');
    if (headerTeam && !identity.teams.includes(headerTeam)) {
      return fail(reply, 403, '无权访问该团队');
    }
    const { mutations } = parsed.data;
    const results: PushResult[] = [];
    let applied = 0;

    // 确定性：按 (clientAt, deviceId, id) 排序后应用，使不同到达顺序得到同一结果。
    const sorted = sortMutations(mutations as SyncMutation[]);
    // 先整体解析/授权，避免批内前几条已写入后才发现后一条跨团队。
    const planned = planMutations(handle, identity, headerTeam, sorted);

    // 整批一个外层事务，批内每条 mutation 仍用自己的事务（better-sqlite3 会退化为
    // SAVEPOINT），因此单条失败只回滚该条，不会因为 1k 条各自 fsync 把批量同步拖成
    // 逐条往返。幂等缓存与业务写入仍在同一事务边界内。
    const applyBatch = db.transaction(() => {
      for (const item of planned) {
        const mutation = item.mutation;
        // 同批内相同 (clientId, mutation.id) 也要只落一次：规划阶段缓存尚未写入，
        // 因此在真正应用前再查一次幂等缓存；后出现的重复项直接复用首次结果。
        if (!item.cached) {
          const fresh = db
            .prepare('SELECT response_json FROM sync_mutations WHERE client_id = ? AND id = ?')
            .get(mutation.clientId, mutation.id) as { response_json: string } | undefined;
          if (fresh) {
            item.cached = JSON.parse(fresh.response_json) as PushResult;
            item.cachedEntityId = item.cached.entityId;
          }
        }
        if (item.cached) {
          // create 的 entityId 是本地 ID，首次结果返回云端 ID；重放时不能按不相等判冲突。
          if (mutation.op !== 'create' && item.cachedEntityId !== mutation.entityId) {
            results.push({
              mutationId: mutation.id,
              ok: false,
              entityId: mutation.entityId,
              error: `mutation id 已被其他实体使用：${item.cachedEntityId}`,
            });
          } else {
            results.push(item.cached);
          }
          continue;
        }

        let result: PushResult;
        try {
          // 单条 mutation 一个事务：issue 更新、字段版本、审计、变更日志、幂等缓存同时成功/回滚。
          const tx = db.transaction(() => {
            const appliedResult = applyMutation(db, mutation, identity.actorId);
            // 失败结果不进缓存，允许客户端修复后重试；成功结果才写幂等缓存。
            if (appliedResult.ok) {
              db.prepare(
                'INSERT INTO sync_mutations (id, client_id, applied_at, response_json, team_id) VALUES (?, ?, ?, ?, ?)',
              ).run(
                mutation.id,
                mutation.clientId,
                new Date().toISOString(),
                JSON.stringify(appliedResult),
                item.teamId,
              );
            }
            return appliedResult;
          });
          result = tx();
          if (result.ok) applied += 1;
        } catch (error) {
          result = {
            mutationId: mutation.id,
            ok: false,
            entityId: mutation.entityId,
            error: error instanceof Error ? error.message : '应用失败',
          };
        }
        results.push(result);
      }
    });
    applyBatch();

    const scope = scopeClause(identity, headerTeam);
    const cursor =
      (
        db
          .prepare(`SELECT MAX(seq) AS seq FROM sync_changes WHERE ${scope.sql}`)
          .get(...scope.params) as { seq: number | null }
      ).seq ?? 0;
    return reply.send({ ok: true, applied, results, cursor });
  });

  app.get('/api/sync/pull', async (request, reply) => {
    const parsed = PullQuerySchema.safeParse(request.query ?? {});
    if (!parsed.success) return fail(reply, 400, 'cursor/limit 不合法');
    const { cursor, limit, team: queryTeam } = parsed.data;
    const db = deps.db().sqlite;
    const identity = resolveIdentity(request, deps);
    const team = effectiveTeam(request, identity, queryTeam);
    const scope = scopeClause(identity, team);

    const range = db
      .prepare(`SELECT MIN(seq) AS min, MAX(seq) AS max FROM sync_changes WHERE ${scope.sql}`)
      .get(...scope.params) as { min: number | null; max: number | null };
    const min = Number(range.min ?? 0);
    const max = Number(range.max ?? 0);
    // 保留窗口用全库最早 seq 判断：团队范围里的第一个事件可能天然从 seq=2 开始，
    // 不能据此判定 cursor=0 过期；只有更早的事件真的被清理后才要求重建快照。
    const globalMin = Number(
      (db.prepare('SELECT MIN(seq) AS seq FROM sync_changes').get() as { seq: number | null })
        .seq ?? 0,
    );
    // 跨团队游标：大于本范围最大 seq，或早于保留窗口（全局 min-1 之前）都必须重建快照。
    // 返回的 range 仍只按当前授权范围计算，不会泄露其它团队的事件范围。
    if (cursor > max || (globalMin > 0 && cursor + 1 < globalMin)) {
      return cursorExpired(reply, {
        requestedCursor: cursor,
        earliestCursor: min,
        latestCursor: max,
        team,
        identity,
      });
    }

    const rows = db
      .prepare(`SELECT * FROM sync_changes WHERE seq > ? AND ${scope.sql} ORDER BY seq ASC LIMIT ?`)
      .all(cursor, ...scope.params, limit + 1) as Array<Record<string, unknown>>;
    const hasMore = rows.length > limit;
    const page = hasMore ? rows.slice(0, limit) : rows;
    const changes = page.map((row) => ({
      seq: Number(row['seq']),
      entityType: String(row['entity_type']),
      entityId: String(row['entity_id']),
      op: String(row['op']),
      fields: JSON.parse(String(row['fields_json'])) as Record<string, unknown>,
      version: Number(row['version']),
      clientAt: String(row['client_at']),
      deviceId: String(row['device_id']),
      clientId: String(row['client_id'] ?? 'server'),
      teamId: typeof row['team_id'] === 'string' ? row['team_id'] : null,
      /** TAN-11175：回写抑制上下文；应用后可用该 seq 作为 echoOfSeq。 */
      origin: {
        clientId: String(row['client_id'] ?? 'server'),
        deviceId: String(row['device_id'] ?? 'server'),
      },
    }));
    const nextCursor = changes.length > 0 ? (changes[changes.length - 1]!.seq as number) : cursor;
    return reply.send({
      ok: true,
      changes,
      nextCursor,
      hasMore,
      range: { min, max },
    });
  });

  app.get('/api/sync/snapshot', async (request, reply) => {
    const parsed = SnapshotQuerySchema.safeParse(request.query ?? {});
    if (!parsed.success) return fail(reply, 400, 'team/page/limit 不合法');
    const { team: queryTeam, page, limit } = parsed.data;
    const db = deps.db().sqlite;
    const identity = resolveIdentity(request, deps);
    const team = effectiveTeam(request, identity, queryTeam);
    if (!team) return fail(reply, 400, '缺少 team');

    const counts = snapshotCounts(db, identity, team);
    const total = counts.comment + counts.issue + counts.milestone + counts.project;
    const start = page * limit;
    const end = Math.min(start + limit, total);
    const items: SnapshotItem[] = [];
    if (start < total) {
      let offset = 0;
      for (const type of SNAPSHOT_ORDER) {
        const typeCount = counts[type];
        const typeStart = offset;
        const typeEnd = offset + typeCount;
        offset = typeEnd;
        const localStart = Math.max(0, start - typeStart);
        const localEnd = Math.min(typeCount, end - typeStart);
        if (localEnd <= localStart) continue;
        items.push(...snapshotPage(db, identity, team, type, localEnd - localStart, localStart));
      }
    }

    const scope = scopeClause(identity, team);
    const cursor =
      (
        db
          .prepare(`SELECT MAX(seq) AS seq FROM sync_changes WHERE ${scope.sql}`)
          .get(...scope.params) as { seq: number | null }
      ).seq ?? 0;

    return reply.send({
      ok: true,
      teamId: team,
      cursor,
      hasMore: end < total,
      items,
    });
  });

  /**
   * AND-8 桌面服务变更出口：导出某个团队当前事项，供首次导入预览。
   * `updatedSince` 支持只导出增量；分页由 offset/limit 控制。
   */
  app.get('/api/sync/export', async (request, reply) => {
    const parsed = ExportQuerySchema.safeParse(request.query ?? {});
    if (!parsed.success) return fail(reply, 400, 'team/offset/limit 不合法');
    const handle = deps.db();
    const identity = resolveIdentity(request, deps);
    const team = effectiveTeam(request, identity, parsed.data.team);
    if (!team) return fail(reply, 400, '缺少 team');
    requireTeamPermission(handle, identity, team, 'issue.read');
    const entityTypes = parsed.data.entityTypes
      ? (parsed.data.entityTypes
          .split(',')
          .map((value) => value.trim())
          .filter(Boolean) as ImportEntityType[])
      : undefined;
    if (entityTypes && entityTypes.some((type) => !isSyncIdEntityType(type))) {
      return fail(reply, 400, 'entityTypes 含未知实体类型');
    }
    const page = exportLocalSync(handle.sqlite, team, {
      offset: parsed.data.offset,
      limit: parsed.data.limit,
      updatedSince: parsed.data.updatedSince,
      ...(entityTypes ? { entityTypes } : {}),
    });
    return reply.send({
      ok: true,
      ...page,
      entityTypes: entityTypes ?? ['issue'],
      generatedAt: new Date().toISOString(),
    });
  });

  /** AND-8：首次导入预览；只读，不写云端。 */
  app.post('/api/sync/import/preview', async (request, reply) => {
    const parsed = ImportPreviewSchema.safeParse(request.body ?? {});
    if (!parsed.success) {
      return fail(
        reply,
        400,
        '导入参数不合法',
        parsed.error.issues.map((issue) => issue.message),
      );
    }
    const handle = deps.db();
    const identity = resolveIdentity(request, deps);
    const headerTeam = headerValue(request, 'x-daex-team');
    if (headerTeam && headerTeam !== parsed.data.teamId) {
      return fail(reply, 404, '资源不存在');
    }
    requireTeamPermission(handle, identity, parsed.data.teamId, 'issue.write');
    const preview = previewImport(handle.sqlite, parsed.data as ImportPreviewInput);
    return reply.send({ ok: true, ...preview });
  });

  /** AND-8：确认导入；逐条事务 + ID 映射幂等。 */
  app.post('/api/sync/import/apply', async (request, reply) => {
    const parsed = ImportApplySchema.safeParse(request.body ?? {});
    if (!parsed.success) {
      return fail(
        reply,
        400,
        '导入参数不合法',
        parsed.error.issues.map((issue) => issue.message),
      );
    }
    const handle = deps.db();
    const identity = resolveIdentity(request, deps);
    const headerTeam = headerValue(request, 'x-daex-team');
    if (headerTeam && headerTeam !== parsed.data.teamId) {
      return fail(reply, 404, '资源不存在');
    }
    requireTeamPermission(handle, identity, parsed.data.teamId, 'issue.write');
    const result = applyImport(handle.sqlite, {
      ...parsed.data,
      resolutions: parsed.data.resolutions as Record<string, ImportResolution> | undefined,
    } as ImportApplyInput);
    return reply.send({ ok: true, ...result });
  });

  /** AND-8：读取本地 ID ↔ 云端 ID 映射，供 PC 列表/诊断使用。 */
  app.get('/api/sync/id-map', async (request, reply) => {
    const parsed = IdMapQuerySchema.safeParse(request.query ?? {});
    if (!parsed.success) return fail(reply, 400, 'team/entityType 不合法');
    const handle = deps.db();
    const identity = resolveIdentity(request, deps);
    const team = effectiveTeam(request, identity, parsed.data.team);
    if (!team) return fail(reply, 400, '缺少 team');
    requireTeamPermission(handle, identity, team, 'issue.read');
    return reply.send({
      ok: true,
      teamId: team,
      items: listIdMaps(
        handle.sqlite,
        team,
        parsed.data.entityType as SyncIdEntityType | undefined,
      ),
    });
  });
}

type SnapshotEntityType = 'comment' | 'issue' | 'milestone' | 'project';
const SNAPSHOT_ORDER: SnapshotEntityType[] = ['comment', 'issue', 'milestone', 'project'];

interface SnapshotItem {
  entityType: SnapshotEntityType;
  entityId: string;
  version: number;
  fields: Record<string, unknown>;
}

type SnapshotCounts = Record<SnapshotEntityType, number>;

/** 给列名加表别名后再构造范围条件，避免 `1 = 1` 被错误拼成 `i.1 = 1`。 */
function qualifiedScope(
  identity: SyncIdentity,
  team: string,
  column: string,
): { sql: string; params: string[] } {
  return scopeClause(identity, team, column);
}

function snapshotCounts(
  db: DbHandle['sqlite'],
  identity: SyncIdentity,
  team: string,
): SnapshotCounts {
  const issueScope = qualifiedScope(identity, team, 'i.team_id');
  const projectScope = qualifiedScope(identity, team, 'p.team_id');
  const projectTeamScope = qualifiedScope(identity, team, 'pt.team_id');
  const count = (sql: string, params: string[]): number =>
    Number((db.prepare(sql).get(...params) as { n: number }).n);
  return {
    comment: count(
      `SELECT COUNT(*) AS n FROM comments c
         JOIN issues i ON i.id = c.issue_id
        WHERE c.deleted_at IS NULL AND ${issueScope.sql}
          AND NOT EXISTS (
            SELECT 1 FROM sync_tombstones t
             WHERE t.entity_type = 'issue' AND t.entity_id = i.id
          )`,
      issueScope.params,
    ),
    issue: count(
      `SELECT COUNT(*) AS n FROM issues i
        WHERE ${issueScope.sql}
          AND NOT EXISTS (
            SELECT 1 FROM sync_tombstones t
             WHERE t.entity_type = 'issue' AND t.entity_id = i.id
          )`,
      issueScope.params,
    ),
    milestone: count(
      `SELECT COUNT(*) AS n FROM milestones m
        WHERE EXISTS (
          SELECT 1 FROM projects p
           WHERE p.id = m.project_id
             AND (${projectScope.sql}
                  OR EXISTS (
                    SELECT 1 FROM project_teams pt
                     WHERE pt.project_id = p.id AND ${projectTeamScope.sql}
                  ))
        )
          AND NOT EXISTS (
            SELECT 1 FROM sync_tombstones t
             WHERE t.entity_type = 'milestone' AND t.entity_id = m.id
          )`,
      [...projectScope.params, ...projectTeamScope.params],
    ),
    project: count(
      `SELECT COUNT(*) AS n FROM projects p
        WHERE (${projectScope.sql}
           OR EXISTS (
             SELECT 1 FROM project_teams pt
              WHERE pt.project_id = p.id AND ${projectTeamScope.sql}
           ))
          AND NOT EXISTS (
            SELECT 1 FROM sync_tombstones t
             WHERE t.entity_type = 'project' AND t.entity_id = p.id
          )`,
      [...projectScope.params, ...projectTeamScope.params],
    ),
  };
}

function snapshotPage(
  db: DbHandle['sqlite'],
  identity: SyncIdentity,
  team: string,
  type: SnapshotEntityType,
  limit: number,
  offset: number,
): SnapshotItem[] {
  const projectScope = qualifiedScope(identity, team, 'p.team_id');
  const projectTeamScope = qualifiedScope(identity, team, 'pt.team_id');
  const pageParams = [...projectScope.params, ...projectTeamScope.params, limit, offset];

  if (type === 'issue') {
    const scope = qualifiedScope(identity, team, 'i.team_id');
    const rows = db
      .prepare(
        `SELECT i.id, i.identifier, i.title, i.description, i.state, i.priority,
                i.assignee_type AS assigneeType, i.assignee_id AS assigneeId,
                i.project_id AS projectId, i.milestone_id AS milestoneId,
                i.parent_id AS parentId, i.estimate, i.due_at AS dueAt,
                i.archived_at AS archivedAt, i.created_at AS createdAt,
                i.updated_at AS updatedAt, i.version
           FROM issues i
          WHERE ${scope.sql}
            AND NOT EXISTS (
              SELECT 1 FROM sync_tombstones t
               WHERE t.entity_type = 'issue' AND t.entity_id = i.id
            )
          ORDER BY i.id ASC
          LIMIT ? OFFSET ?`,
      )
      .all(...scope.params, limit, offset) as Array<Record<string, unknown>>;
    return rows.map((row) => ({
      entityType: 'issue',
      entityId: String(row['id']),
      version: Number(row['version']),
      fields: without(row, ['id', 'version']),
    }));
  }

  if (type === 'comment') {
    const scope = qualifiedScope(identity, team, 'i.team_id');
    const rows = db
      .prepare(
        `SELECT c.id, c.issue_id AS issueId, c.author_type AS authorType,
                c.author_id AS authorId, c.body, c.parent_id AS parentId,
                c.edited_at AS editedAt, c.created_at AS createdAt,
                c.updated_at AS updatedAt, c.version
           FROM comments c
           JOIN issues i ON i.id = c.issue_id
          WHERE c.deleted_at IS NULL AND ${scope.sql}
            AND NOT EXISTS (
              SELECT 1 FROM sync_tombstones t
               WHERE t.entity_type = 'issue' AND t.entity_id = i.id
            )
          ORDER BY c.id ASC
          LIMIT ? OFFSET ?`,
      )
      .all(...scope.params, limit, offset) as Array<Record<string, unknown>>;
    return rows.map((row) => ({
      entityType: 'comment',
      entityId: String(row['id']),
      version: Number(row['version']),
      fields: without(row, ['id', 'version']),
    }));
  }

  if (type === 'milestone') {
    const rows = db
      .prepare(
        `SELECT m.id, m.project_id AS projectId, m.name, m.description,
                m.target_at AS targetAt, m.state, m.position,
                m.created_at AS createdAt, m.updated_at AS updatedAt, m.version
           FROM milestones m
          WHERE EXISTS (
            SELECT 1 FROM projects p
             WHERE p.id = m.project_id
               AND (${projectScope.sql}
                    OR EXISTS (
                      SELECT 1 FROM project_teams pt
                       WHERE pt.project_id = p.id AND ${projectTeamScope.sql}
                    ))
          )
            AND NOT EXISTS (
              SELECT 1 FROM sync_tombstones t
               WHERE t.entity_type = 'milestone' AND t.entity_id = m.id
            )
          ORDER BY m.id ASC
          LIMIT ? OFFSET ?`,
      )
      .all(...pageParams) as Array<Record<string, unknown>>;
    return rows.map((row) => ({
      entityType: 'milestone',
      entityId: String(row['id']),
      version: Number(row['version']),
      fields: without(row, ['id', 'version']),
    }));
  }

  const rows = db
    .prepare(
      `SELECT p.id, p.name, p.slug, p.description, p.state, p.team_id AS teamId,
              p.lead_id AS leadId, p.priority, p.health, p.start_at AS startAt,
              p.target_at AS targetAt, p.archived_at AS archivedAt,
              p.created_at AS createdAt, p.updated_at AS updatedAt, p.version
         FROM projects p
        WHERE (${projectScope.sql}
           OR EXISTS (
             SELECT 1 FROM project_teams pt
              WHERE pt.project_id = p.id AND ${projectTeamScope.sql}
           ))
          AND NOT EXISTS (
            SELECT 1 FROM sync_tombstones t
             WHERE t.entity_type = 'project' AND t.entity_id = p.id
          )
        ORDER BY p.id ASC
        LIMIT ? OFFSET ?`,
    )
    .all(...pageParams) as Array<Record<string, unknown>>;
  return rows.map((row) => ({
    entityType: 'project',
    entityId: String(row['id']),
    version: Number(row['version']),
    fields: without(row, ['id', 'version']),
  }));
}

function without(row: Record<string, unknown>, keys: string[]): Record<string, unknown> {
  const fields = { ...row };
  for (const key of keys) delete fields[key];
  return fields;
}

interface SyncChangeRow {
  seq: number;
  team_id: string | null;
  entity_type: string;
  entity_id: string;
  op: string;
  fields_json: string;
  version: number;
}

/**
 * TAN-11175：pull 回写抑制。
 *
 * 客户端应用远端事件后若错误地再次入 outbox，可带 `origin: "pull"` 与
 * `echoOfSeq`。服务端校验该 seq 确实存在、实体一致、重叠字段值一致后返回
 * `suppressed: true`，不写业务表、不写新 sync_changes，从而断开回环。
 * 任何一项不匹配都拒绝，避免把真实本地编辑静默吞掉。
 */
function echoSuppression(db: DbHandle['sqlite'], mutation: SyncMutation): PushResult | null {
  const echo = mutation as SyncMutationWithEcho;
  if (echo.echoOfSeq === undefined) {
    if (echo.origin === 'pull') {
      return {
        mutationId: mutation.id,
        ok: false,
        entityId: mutation.entityId,
        error: 'origin=pull 必须携带 echoOfSeq',
      };
    }
    return null;
  }
  if (!Number.isInteger(echo.echoOfSeq) || echo.echoOfSeq < 0) {
    return {
      mutationId: mutation.id,
      ok: false,
      entityId: mutation.entityId,
      error: 'echoOfSeq 不合法',
    };
  }
  const row = db.prepare('SELECT * FROM sync_changes WHERE seq = ?').get(echo.echoOfSeq) as
    | SyncChangeRow
    | undefined;
  if (!row) {
    return {
      mutationId: mutation.id,
      ok: false,
      entityId: mutation.entityId,
      error: `回环事件 seq=${echo.echoOfSeq} 不存在`,
    };
  }
  if (row.entity_type !== mutation.entityType) {
    return {
      mutationId: mutation.id,
      ok: false,
      entityId: mutation.entityId,
      error: '回环事件的实体类型不匹配',
    };
  }

  let targetId: string;
  if (mutation.entityType === 'comment') {
    const commentId =
      typeof mutation.fields['commentId'] === 'string'
        ? mutation.fields['commentId']
        : mutation.id;
    targetId = commentId;
  } else if (mutation.entityType === 'issue') {
    targetId = resolveIssueId(db, mutation.entityId);
  } else if (mutation.entityType === 'project') {
    targetId = findIdMapByLocal(db, 'project', mutation.entityId)?.cloudId ?? mutation.entityId;
  } else if (mutation.entityType === 'milestone') {
    targetId = findIdMapByLocal(db, 'milestone', mutation.entityId)?.cloudId ?? mutation.entityId;
  } else {
    return {
      mutationId: mutation.id,
      ok: false,
      entityId: mutation.entityId,
      error: '该实体类型没有同步事件，不能作为回环抑制目标',
    };
  }
  if (targetId !== row.entity_id) {
    return {
      mutationId: mutation.id,
      ok: false,
      entityId: mutation.entityId,
      error: `回环事件的实体不匹配：${row.entity_id}`,
    };
  }
  const targetTeamId = mutationTargetTeam(db, mutation).teamId;
  if (row.team_id && targetTeamId && row.team_id !== targetTeamId) {
    return {
      mutationId: mutation.id,
      ok: false,
      entityId: mutation.entityId,
      error: '回环事件不属于当前团队',
    };
  }

  let eventFields: Record<string, unknown>;
  try {
    eventFields = JSON.parse(row.fields_json) as Record<string, unknown>;
  } catch {
    eventFields = {};
  }
  let overlap = 0;
  for (const [field, value] of Object.entries(mutation.fields)) {
    if (!(field in eventFields)) continue;
    overlap += 1;
    if (JSON.stringify(eventFields[field] ?? null) !== JSON.stringify(value ?? null)) {
      return {
        mutationId: mutation.id,
        ok: false,
        entityId: mutation.entityId,
        error: `回环事件字段 ${field} 与本地值不一致，请作为本地变更重试`,
      };
    }
  }
  if (overlap === 0 && Object.keys(eventFields).length > 0) {
    return {
      mutationId: mutation.id,
      ok: false,
      entityId: mutation.entityId,
      error: '回环事件字段无法与本地变更对应，请作为本地变更重试',
    };
  }
  return {
    mutationId: mutation.id,
    ok: true,
    entityId: row.entity_id,
    version: Number(row.version),
    accepted: [],
    suppressed: true,
  };
}

function applyMutation(
  db: DbHandle['sqlite'],
  mutation: SyncMutation,
  actorId: string | null = null,
): PushResult {
  const echo = echoSuppression(db, mutation);
  if (echo) return echo;
  if (mutation.entityType === 'issue') return applyIssue(db, mutation);
  if (mutation.entityType === 'comment') return applyComment(db, mutation, actorId);
  if (mutation.entityType === 'project') return applyProject(db, mutation);
  if (mutation.entityType === 'milestone') return applyMilestone(db, mutation);
  if (mutation.entityType === 'team') return applyTeamMapping(db, mutation);
  return applyActivity(db, mutation);
}

function applyIssue(db: DbHandle['sqlite'], mutation: SyncMutation): PushResult {
  if (mutation.op === 'create') return applyIssueCreate(db, mutation);
  if (mutation.op === 'delete') return applyIssueDelete(db, mutation);

  const entityId = resolveIssueId(db, mutation.entityId);
  const tombstone = findTombstone(db, 'issue', entityId);
  if (tombstone) {
    return {
      mutationId: mutation.id,
      ok: false,
      entityId,
      error: '事项已删除，不能重放旧更新',
    };
  }

  const row = db.prepare('SELECT * FROM issues WHERE id = ?').get(entityId) as IssueRow | undefined;
  if (!row)
    return {
      mutationId: mutation.id,
      ok: false,
      entityId,
      error: 'issue 不存在',
    };

  // 只允许白名单列，并过滤前端可能带的未知字段。
  const incoming: Record<string, unknown> = {};
  for (const [field, value] of Object.entries(mutation.fields)) {
    if (ISSUE_FIELDS.has(field)) incoming[field] = value;
  }
  // 离线客户端仍可能用本地 projectId / milestoneId / parentId 发更新；
  // 与首次导入一致，按 (team_id, entity_type, local_id) 改写成云端 ID。
  if ('projectId' in incoming) {
    incoming['projectId'] =
      typeof incoming['projectId'] === 'string'
        ? resolveProjectRef(db, row.team_id, incoming['projectId'])
        : null;
  }
  if ('milestoneId' in incoming) {
    incoming['milestoneId'] =
      typeof incoming['milestoneId'] === 'string'
        ? resolveMilestoneRef(db, row.team_id, incoming['milestoneId'])
        : null;
  }
  if ('parentId' in incoming) {
    incoming['parentId'] =
      typeof incoming['parentId'] === 'string'
        ? resolveIssueRef(db, row.team_id, incoming['parentId'])
        : null;
  }
  if (Object.keys(incoming).length === 0) {
    return {
      mutationId: mutation.id,
      ok: false,
      entityId: mutation.entityId,
      error: '没有可写字段',
    };
  }

  const versionRows = db
    .prepare(
      "SELECT field, client_at, device_id, value_json FROM sync_field_versions WHERE entity_type = 'issue' AND entity_id = ?",
    )
    .all(entityId) as Array<{
    field: string;
    client_at: string;
    device_id: string;
    value_json: string;
  }>;
  const current: Record<
    string,
    { version: { field: string; clientAt: string; deviceId: string }; value: unknown }
  > = Object.fromEntries(
    versionRows.map((item) => [
      item.field,
      {
        version: { field: item.field, clientAt: item.client_at, deviceId: item.device_id },
        value: JSON.parse(item.value_json) as unknown,
      },
    ]),
  );
  // 在线直接编辑没有 sync_field_versions 行：用该字段最近一次 activity 的时间作为基线；
  // 没有 activity 时退回 issue.created_at。这样「在线改 A → 离线旧 A 到达」会输给基线，
  // 而并发编辑的不同字段仍能合并（不会被 issue.updated_at 的全局时间误伤）。
  const activityRows = db
    .prepare(
      "SELECT changes, created_at FROM activities WHERE issue_id = ? AND kind IN ('issue.updated','issue.synced') ORDER BY created_at DESC LIMIT 100",
    )
    .all(entityId) as Array<{ changes: string; created_at: string }>;
  const latestFieldAt = new Map<string, string>();
  for (const activity of activityRows) {
    try {
      const changes = JSON.parse(activity.changes) as Array<{ field?: string }>;
      for (const change of changes) {
        if (change.field && !latestFieldAt.has(change.field))
          latestFieldAt.set(change.field, activity.created_at);
      }
    } catch {
      /* 忽略坏行 */
    }
  }
  for (const field of Object.keys(incoming)) {
    if (current[field]) continue;
    const column = ISSUE_FIELD_COLUMNS[field]!;
    if (row[column] === undefined) continue;
    current[field] = {
      version: {
        field,
        clientAt: latestFieldAt.get(field) ?? String(row['created_at'] ?? ''),
        deviceId: '__server__',
      },
      value: row[column],
    };
  }

  const merged = mergeLww(current, {
    fields: incoming,
    clientAt: mutation.clientAt,
    deviceId: mutation.deviceId,
  });
  if (Object.keys(merged.fields).length === 0) {
    return {
      mutationId: mutation.id,
      ok: true,
      entityId,
      version: row.version,
      accepted: [],
      conflicts: merged.conflicts,
    };
  }

  const nextVersion = row.version + 1;
  const now = new Date().toISOString();
  const setClause = Object.keys(merged.fields)
    .map((field) => `"${ISSUE_FIELD_COLUMNS[field]}" = ?`)
    .join(', ');
  const values = Object.values(merged.fields).map((value) =>
    value !== null && typeof value === 'object' ? JSON.stringify(value) : value,
  );
  db.prepare(`UPDATE issues SET ${setClause}, version = ?, updated_at = ? WHERE id = ?`).run(
    ...values,
    nextVersion,
    now,
    entityId,
  );

  const upsertField = db.prepare(
    `INSERT INTO sync_field_versions (entity_type, entity_id, field, client_at, device_id, value_json)
     VALUES ('issue', ?, ?, ?, ?, ?)
     ON CONFLICT(entity_type, entity_id, field) DO UPDATE SET
       client_at = excluded.client_at, device_id = excluded.device_id, value_json = excluded.value_json`,
  );
  for (const [field, value] of Object.entries(merged.fields)) {
    upsertField.run(
      entityId,
      field,
      mutation.clientAt,
      mutation.deviceId,
      JSON.stringify(value ?? null),
    );
  }

  const changes = Object.entries(merged.fields).map(([field, value]) => ({
    field,
    from: row[ISSUE_FIELD_COLUMNS[field]!] ?? null,
    to: value ?? null,
  }));
  db.prepare(
    `INSERT INTO activities (id, kind, actor_type, actor_id, issue_id, changes, created_at)
     VALUES (?, 'issue.synced', 'agent', ?, ?, ?, ?)`,
  ).run(randomUUID(), mutation.clientId, entityId, JSON.stringify(changes), now);

  // 同一个事务里写同步事件。
  // 注意：批量 offline push 每条 mutation 一个事务，这里不再额外写 entity_changes，
  // 避免 1k 批量场景多出三套账本索引写入；REST 在线编辑仍由 recordChange 桥接事件。
  appendSyncEvent(db, {
    teamId: row.team_id,
    entityType: 'issue',
    entityId,
    op: 'update',
    fields: merged.fields,
    version: nextVersion,
    clientId: mutation.clientId,
    deviceId: mutation.deviceId,
    clientAt: mutation.clientAt,
    at: now,
  });

  return {
    mutationId: mutation.id,
    ok: true,
    entityId,
    version: nextVersion,
    accepted: merged.accepted,
    conflicts: merged.conflicts,
  };
}

function applyIssueCreate(db: DbHandle['sqlite'], mutation: SyncMutation): PushResult {
  const teamId =
    typeof mutation.fields['teamId'] === 'string' ? mutation.fields['teamId'].trim() : '';
  if (!teamId) {
    return {
      mutationId: mutation.id,
      ok: false,
      entityId: mutation.entityId,
      error: 'create 缺少 teamId',
    };
  }
  try {
    const result = createIssueFromLocal(db, {
      teamId,
      localId: mutation.entityId,
      localVersion: Math.max(0, mutation.baseVersion),
      fields: mutation.fields,
      clientId: mutation.clientId,
      // 新建字段的 LWW 基线用客户端时间，保证紧接着的离线 update 能按时间顺序生效。
      now: mutation.clientAt,
    });
    return {
      mutationId: mutation.id,
      ok: true,
      entityId: result.cloudId,
      version: result.version,
      accepted: Object.keys(mutation.fields),
    };
  } catch (error) {
    return {
      mutationId: mutation.id,
      ok: false,
      entityId: mutation.entityId,
      error: error instanceof Error ? error.message : '创建事项失败',
    };
  }
}

function applyIssueDelete(db: DbHandle['sqlite'], mutation: SyncMutation): PushResult {
  const entityId = resolveIssueId(db, mutation.entityId);
  const tombstone = findTombstone(db, 'issue', entityId);
  if (tombstone) {
    // 已经删过：重放/重复删除都是成功 no-op，返回墓碑版本。
    return {
      mutationId: mutation.id,
      ok: true,
      entityId,
      version: tombstone.version,
    };
  }
  const row = db.prepare('SELECT id, team_id, version FROM issues WHERE id = ?').get(entityId) as
    { id: string; team_id: string; version: number } | undefined;
  if (!row) {
    return {
      mutationId: mutation.id,
      ok: false,
      entityId,
      error: 'issue 不存在',
    };
  }

  const nextVersion = row.version + 1;
  const now = new Date().toISOString();
  appendSyncEvent(db, {
    teamId: row.team_id,
    entityType: 'issue',
    entityId,
    op: 'delete',
    fields: { deleted: true },
    version: nextVersion,
    clientId: mutation.clientId,
    deviceId: mutation.deviceId,
    clientAt: mutation.clientAt,
    at: now,
  });
  recordTombstone(db, {
    entityType: 'issue',
    entityId,
    teamId: row.team_id,
    version: nextVersion,
    deletedAt: now,
    clientId: mutation.clientId,
    deviceId: mutation.deviceId,
  });
  db.prepare('DELETE FROM issues WHERE id = ?').run(entityId);

  return {
    mutationId: mutation.id,
    ok: true,
    entityId,
    version: nextVersion,
  };
}

function projectFieldsForMutation(
  db: DbHandle['sqlite'],
  row: NonNullable<ReturnType<typeof getProjectRow>>,
  incoming: Record<string, unknown>,
): Record<string, unknown> {
  const fields: Record<string, unknown> = {
    name: row.name,
    description: row.description,
    state: row.state,
    priority: row.priority,
    health: row.health,
    leadId: row.lead_id,
    startAt: row.start_at,
    targetAt: row.target_at,
    archivedAt: row.archived_at,
    slug: row.slug,
    teamIds: projectTeamIds(db, row.id),
    ...incoming,
  };
  if (incoming['archived'] === true && incoming['archivedAt'] === undefined) {
    fields['archivedAt'] = new Date().toISOString();
  } else if (incoming['archived'] === false && incoming['archivedAt'] === undefined) {
    fields['archivedAt'] = null;
  }
  if (incoming['teamId'] !== undefined && incoming['teamIds'] === undefined) {
    fields['teamIds'] = [incoming['teamId']];
  }
  return fields;
}

function milestoneFieldsForMutation(
  row: NonNullable<ReturnType<typeof getMilestoneRow>>,
  incoming: Record<string, unknown>,
): Record<string, unknown> {
  return {
    projectId: row.project_id,
    name: row.name,
    description: row.description,
    targetAt: row.target_at,
    state: row.state,
    position: row.position,
    ...incoming,
  };
}

function applyProject(db: DbHandle['sqlite'], mutation: SyncMutation): PushResult {
  const teamId = mutationTargetTeam(db, mutation).teamId;
  if (!teamId) {
    return {
      mutationId: mutation.id,
      ok: false,
      entityId: mutation.entityId,
      error: 'project 缺少可写入的团队',
    };
  }
  try {
    if (mutation.op === 'create') {
      const result = createProjectFromLocal(db, {
        teamId,
        localId: mutation.entityId,
        localVersion: Math.max(0, mutation.baseVersion),
        fields: mutation.fields,
        clientId: mutation.clientId,
        now: mutation.clientAt,
      });
      return {
        mutationId: mutation.id,
        ok: true,
        entityId: result.cloudId,
        version: result.version,
        accepted: Object.keys(mutation.fields),
      };
    }
    const cloudId = findIdMapByLocal(db, 'project', mutation.entityId)?.cloudId ?? mutation.entityId;
    if (mutation.op === 'delete') {
      const result = deleteProjectFromLocal(db, cloudId, {
        clientId: mutation.clientId,
        deviceId: mutation.deviceId,
        now: mutation.clientAt,
      });
      return { mutationId: mutation.id, ok: true, entityId: cloudId, version: result.version };
    }
    const row = getProjectRow(db, cloudId);
    if (!row) {
      return { mutationId: mutation.id, ok: false, entityId: cloudId, error: 'project 不存在' };
    }
    const result = updateProjectFromLocal(db, {
      teamId,
      map: { localId: mutation.entityId, cloudId },
      localVersion: Math.max(0, mutation.baseVersion),
      fields: projectFieldsForMutation(db, row, mutation.fields),
      clientId: mutation.clientId,
      now: mutation.clientAt,
    });
    return {
      mutationId: mutation.id,
      ok: true,
      entityId: result.cloudId,
      version: result.version,
      accepted: result.changed ? Object.keys(mutation.fields) : [],
    };
  } catch (error) {
    return {
      mutationId: mutation.id,
      ok: false,
      entityId: mutation.entityId,
      error: error instanceof Error ? error.message : '项目同步失败',
    };
  }
}

function applyMilestone(db: DbHandle['sqlite'], mutation: SyncMutation): PushResult {
  const teamId = mutationTargetTeam(db, mutation).teamId;
  if (!teamId) {
    return {
      mutationId: mutation.id,
      ok: false,
      entityId: mutation.entityId,
      error: 'milestone 缺少可写入的团队',
    };
  }
  try {
    if (mutation.op === 'create') {
      const result = createMilestoneFromLocal(db, {
        teamId,
        localId: mutation.entityId,
        localVersion: Math.max(0, mutation.baseVersion),
        fields: mutation.fields,
        clientId: mutation.clientId,
        now: mutation.clientAt,
      });
      return {
        mutationId: mutation.id,
        ok: true,
        entityId: result.cloudId,
        version: result.version,
        accepted: Object.keys(mutation.fields),
      };
    }
    const cloudId =
      findIdMapByLocal(db, 'milestone', mutation.entityId)?.cloudId ?? mutation.entityId;
    if (mutation.op === 'delete') {
      const result = deleteMilestoneFromLocal(db, cloudId, {
        clientId: mutation.clientId,
        deviceId: mutation.deviceId,
        now: mutation.clientAt,
      });
      return { mutationId: mutation.id, ok: true, entityId: cloudId, version: result.version };
    }
    const row = getMilestoneRow(db, cloudId);
    if (!row) {
      return { mutationId: mutation.id, ok: false, entityId: cloudId, error: 'milestone 不存在' };
    }
    const result = updateMilestoneFromLocal(db, {
      teamId,
      map: { localId: mutation.entityId, cloudId },
      localVersion: Math.max(0, mutation.baseVersion),
      fields: milestoneFieldsForMutation(row, mutation.fields),
      clientId: mutation.clientId,
      now: mutation.clientAt,
    });
    return {
      mutationId: mutation.id,
      ok: true,
      entityId: result.cloudId,
      version: result.version,
      accepted: result.changed ? Object.keys(mutation.fields) : [],
    };
  } catch (error) {
    return {
      mutationId: mutation.id,
      ok: false,
      entityId: mutation.entityId,
      error: error instanceof Error ? error.message : '里程碑同步失败',
    };
  }
}

function applyTeamMapping(db: DbHandle['sqlite'], mutation: SyncMutation): PushResult {
  const teamId = mutationTargetTeam(db, mutation).teamId;
  if (!teamId) {
    return {
      mutationId: mutation.id,
      ok: false,
      entityId: mutation.entityId,
      error: '云端不存在可映射的团队',
    };
  }
  try {
    const result = linkTeamFromLocal(db, {
      teamId,
      localId: mutation.entityId,
      localVersion: Math.max(0, mutation.baseVersion),
      fields: mutation.fields,
      clientId: mutation.clientId,
      now: mutation.clientAt,
    });
    return {
      mutationId: mutation.id,
      ok: true,
      entityId: result.cloudId,
      version: result.version,
    };
  } catch (error) {
    return {
      mutationId: mutation.id,
      ok: false,
      entityId: mutation.entityId,
      error: error instanceof Error ? error.message : '团队映射失败',
    };
  }
}

function applyComment(
  db: DbHandle['sqlite'],
  mutation: SyncMutation,
  actorId: string | null = null,
): PushResult {
  const localParent = String(mutation.fields['issueId'] ?? mutation.entityId);
  const issueId = resolveIssueId(db, localParent);
  const issue = db.prepare('SELECT id, team_id FROM issues WHERE id = ?').get(issueId) as
    | { id: string; team_id: string }
    | undefined;
  if (!issue) {
    return {
      mutationId: mutation.id,
      ok: false,
      entityId: issueId,
      error: 'issue 不存在',
    };
  }

  // 评论 mutation 的 entityId 历史上是父事项；评论 id 由 fields.commentId 指定，
  // 旧客户端没有该字段时退回 mutation.id（与创建路径的 id 约定一致）。
  const commentId = String(mutation.fields['commentId'] ?? mutation.id);
  try {
    if (mutation.op === 'delete') {
      const result = deleteCommentFromLocal(db, commentId, {
        clientId: mutation.clientId,
        deviceId: mutation.deviceId,
        now: mutation.clientAt,
      });
      return {
        mutationId: mutation.id,
        ok: true,
        entityId: issueId,
        version: result.version,
      };
    }
    if (mutation.op === 'update') {
      const current = getCommentRow(db, commentId);
      if (!current) {
        return {
          mutationId: mutation.id,
          ok: false,
          entityId: issueId,
          error: '评论不存在',
        };
      }
      const result = updateCommentFromLocal(db, {
        teamId: issue.team_id,
        map: { localId: commentId, cloudId: commentId },
        localVersion: Math.max(0, mutation.baseVersion),
        fields: {
          body: current.body,
          authorType: current.author_type,
          authorId: current.author_id,
          parentId: current.parent_id,
          ...mutation.fields,
          issueId,
        },
        clientId: mutation.clientId,
        now: mutation.clientAt,
      });
      return {
        mutationId: mutation.id,
        ok: true,
        entityId: issueId,
        version: result.version,
        accepted: result.changed
          ? Object.keys(mutation.fields).filter((field) => field !== 'commentId')
          : [],
      };
    }

    const authorTypeRaw = mutation.fields['authorType'];
    const authorType =
      authorTypeRaw === 'agent' || authorTypeRaw === 'system' ? authorTypeRaw : 'user';
    const result = createCommentFromLocal(db, {
      teamId: issue.team_id,
      localId: commentId,
      localVersion: Math.max(0, mutation.baseVersion),
      fields: {
        ...mutation.fields,
        issueId,
        authorType,
        authorId:
          typeof mutation.fields['authorId'] === 'string'
            ? mutation.fields['authorId']
            : (actorId ?? mutation.clientId),
      },
      clientId: mutation.clientId,
      now: mutation.clientAt,
    });
    return {
      mutationId: mutation.id,
      ok: true,
      entityId: issueId,
      version: result.version,
      accepted: Object.keys(mutation.fields).filter((field) => field !== 'commentId'),
    };
  } catch (error) {
    return {
      mutationId: mutation.id,
      ok: false,
      entityId: issueId,
      error: error instanceof Error ? error.message : '评论同步失败',
    };
  }
}

function applyActivity(db: DbHandle['sqlite'], mutation: SyncMutation): PushResult {
  const issueId = resolveIssueId(db, mutation.entityId);
  const issue = db.prepare('SELECT id, team_id FROM issues WHERE id = ?').get(issueId) as
    { id: string; team_id: string } | undefined;
  if (!issue)
    return {
      mutationId: mutation.id,
      ok: false,
      entityId: issueId,
      error: 'issue 不存在',
    };
  appendSyncEvent(db, {
    teamId: issue.team_id,
    entityType: 'activity',
    entityId: issueId,
    op: mutation.op === 'delete' ? 'delete' : 'create',
    fields: mutation.fields,
    version: mutation.baseVersion,
    clientId: mutation.clientId,
    deviceId: mutation.deviceId,
    clientAt: mutation.clientAt,
  });
  return { mutationId: mutation.id, ok: true, entityId: issueId };
}
