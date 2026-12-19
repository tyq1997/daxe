/**
 * 资源级权限与审计路由（TAN-9890 / M7-3）。
 *
 * - actor 从 M7 JWT（Authorization: Bearer）解析；team 从 `x-daex-team` 头取并要求成员关系；
 * - `POST /api/authz/check`：当前用户对资源的权限（不信任 body.userId）；
 * - `GET /api/authz/audit`：当前用户/团队范围内的审计；
 * - `enforcePermission()`：真实写路径（issue PATCH/DELETE）在调用前强制校验。
 */
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { appError } from '../../http/errors.ts';
import type { DbHandle } from '../../db/client.ts';
import { listAudit } from '../../lib/audit.ts';
import { projectTeamIds } from '../projects/teams.ts';
import { authorize, authorizeTeam, resolveRole, type ResourceAction, type ResourceType } from './policy.ts';

const CheckSchema = z
  .object({
    teamId: z.string().trim().min(1).max(128),
    resourceType: z.enum(['issue', 'project', 'projectUpdate', 'agent', 'kb']),
    resourceId: z.string().trim().min(1).max(128),
    action: z.enum(['read', 'write', 'delete']),
    /** 仅兼容旧客户端；有 JWT 时忽略并与当前用户校验一致。 */
    userId: z.string().trim().min(1).max(128).optional(),
  })
  .strict();

const AuditQuerySchema = z.object({
  teamId: z.string().trim().min(1).max(128).optional(),
  resourceType: z.string().trim().min(1).max(64).optional(),
  resourceId: z.string().trim().min(1).max(128).optional(),
  actorId: z.string().trim().min(1).max(128).optional(),
  limit: z.coerce.number().int().min(1).max(500).optional(),
});

export interface AuthzRoutesDeps {
  db: () => DbHandle;
  /** M7 JWT：从 Authorization: Bearer 解析当前用户。 */
  auth?: () => { me(token: string): { user: { id: string } } };
}

function bearer(request: FastifyRequest): string | null {
  const header = request.headers.authorization;
  if (typeof header !== 'string' || !header.startsWith('Bearer ')) return null;
  return header.slice('Bearer '.length).trim() || null;
}

function headerTeam(request: FastifyRequest): string | null {
  const value = request.headers['x-daex-team'];
  return typeof value === 'string' && value.trim() ? value.trim() : null;
}

/** 解析当前用户；无 JWT 返回 null（旧本地 token 模式由调用方决定是否放行）。 */
export function actorIdFromRequest(
  request: FastifyRequest,
  auth: AuthzRoutesDeps['auth'],
): string | null {
  const token = bearer(request);
  if (!token || !auth) return null;
  try {
    return auth().me(token).user.id;
  } catch (error) {
    // TAN-11176：保留过期语义，云端刷新器只对 TOKEN_EXPIRED 自动续期重放。
    if ((error as { code?: string }).code === 'TOKEN_EXPIRED') {
      throw appError('TOKEN_EXPIRED', '会话已过期');
    }
    throw appError('UNAUTHORIZED', '登录已失效');
  }
}

/** 在写操作前强制校验；无权限/跨租户分别抛 403/404。 */
export function enforcePermission(
  handle: DbHandle,
  input: {
    userId: string;
    teamId: string;
    resourceType: ResourceType;
    resourceId: string;
    action: ResourceAction;
  },
): void {
  const result = authorize(handle, input);
  if (result.allowed) return;
  if (result.status === 404) throw appError('NOT_FOUND', '资源不存在');
  throw appError('FORBIDDEN', result.reason ?? '无权限');
}

export function registerAuthzRoutes(app: FastifyInstance, deps: AuthzRoutesDeps): void {
  app.post('/api/authz/check', async (request, reply: FastifyReply) => {
    const parsed = CheckSchema.safeParse(request.body ?? {});
    if (!parsed.success) {
      throw appError('VALIDATION_ERROR', '权限参数不合法', {
        issues: parsed.error.issues.map((issue) => issue.message),
      });
    }
    const body = parsed.data;
    const actor = actorIdFromRequest(request, deps.auth);
    const userId = actor ?? body.userId;
    if (!userId) throw appError('UNAUTHORIZED', '需要登录');
    if (actor && body.userId && body.userId !== actor) {
      throw appError('FORBIDDEN', '只能查询自己的权限');
    }
    // 团队成员校验：非成员不能拿别人的 team 做判断。
    if (!resolveRole(deps.db(), body.teamId, userId)) {
      throw appError('FORBIDDEN', '不是该团队成员');
    }
    const result = authorize(deps.db(), {
      userId,
      teamId: body.teamId,
      resourceType: body.resourceType,
      resourceId: body.resourceId,
      action: body.action,
    });
    return reply.send({
      allowed: result.allowed,
      role: result.role,
      status: result.status ?? (result.allowed ? 200 : 403),
      ...(result.reason ? { reason: result.reason } : {}),
      ...(result.resourceTeamId ? { resourceTeamId: result.resourceTeamId } : {}),
    });
  });

  app.get('/api/authz/audit', async (request, reply: FastifyReply) => {
    const parsed = AuditQuerySchema.safeParse(request.query ?? {});
    if (!parsed.success) throw appError('VALIDATION_ERROR', '审计查询参数不合法');
    const actor = actorIdFromRequest(request, deps.auth);
    const queryTeam = parsed.data.teamId ?? headerTeam(request);
    if (deps.auth && !actor) throw appError('UNAUTHORIZED', '需要登录');
    if (!queryTeam) throw appError('VALIDATION_ERROR', '缺少 teamId 或 x-daex-team');
    if (actor && !resolveRole(deps.db(), queryTeam, actor)) {
      throw appError('FORBIDDEN', '不是该团队成员');
    }
    const items = listAudit(deps.db(), { ...parsed.data, teamId: queryTeam });
    return reply.send({ items });
  });
}

/**
 * 真实写路径守卫：有 JWT 时强制 ACL（并返回 actor 供审计）；无 JWT 时保持旧本地 token 模式。
 * 返回 actorId（无 JWT 为 null）。
 */
export function guardWrite(
  handle: DbHandle,
  request: FastifyRequest,
  auth: AuthzRoutesDeps['auth'],
  input: { resourceType: ResourceType; resourceId: string; action: ResourceAction },
): string | null {
  const actor = actorIdFromRequest(request, auth);
  if (!actor) return null;
  const requestTeam = headerTeam(request);
  if (input.resourceType === 'project' || input.resourceType === 'projectUpdate') {
    // 与项目路由共用 project_teams 归属：选团队时必须在归属集合内；未选团队时取
    // 用户成员团队与项目归属的交集，越权一律 404。
    const exists = handle.sqlite.prepare('SELECT id FROM projects WHERE id = ?').get(input.resourceId);
    if (!exists) throw appError('NOT_FOUND', '资源不存在');
    const owners = projectTeamIds(handle.sqlite, input.resourceId);
    const members = handle.sqlite
      .prepare('SELECT team_id AS teamId FROM memberships WHERE user_id = ?')
      .all(actor) as Array<{ teamId: string }>;
    const candidates = requestTeam ? [requestTeam] : members.map((row) => row.teamId);
    const visible = owners.length === 0
      ? candidates
      : candidates.filter((teamId) => owners.includes(teamId));
    if (visible.length === 0) throw appError('NOT_FOUND', '资源不存在');
    enforcePermission(handle, { userId: actor, teamId: visible[0] ?? '', ...input });
    return actor;
  }
  // 资源所在表随类型而定：issue → issues，cycle → cycles（TAN-11022 修复：
  // 之前 cycle 也查 issues，导致周期 PATCH/add-issue 在 JWT 场景必然 404）。
  const table = input.resourceType === 'cycle' ? 'cycles' : 'issues';
  const row = handle.sqlite
    .prepare(`SELECT team_id FROM ${table} WHERE id = ?`)
    .get(input.resourceId) as { team_id?: string } | undefined;
  if (!row) throw appError('NOT_FOUND', '资源不存在');
  const teamId = row.team_id ?? requestTeam;
  if (!teamId) throw appError('NOT_FOUND', '资源不存在');
  // 跨租户：资源 team 与请求 team 不一致时统一 404（不泄露存在性）。
  if (requestTeam && requestTeam !== row.team_id) throw appError('NOT_FOUND', '资源不存在');
  enforcePermission(handle, { userId: actor, teamId, ...input });
  return actor;
}

/**
 * 按请求体/查询里的「目标团队」授权（TAN-11022）：周期列表/创建/结转尚无资源 id，
 * 不能用 guardWrite 的资源查询。有 JWT 时强制校验目标团队成员与权限，跨团队 404；
 * 无 JWT 返回 null（本地 token 模式）。
 */
export function guardTeam(
  handle: DbHandle,
  request: FastifyRequest,
  auth: AuthzRoutesDeps['auth'],
  teamId: string,
  resourceType: ResourceType,
  action: ResourceAction,
): string | null {
  const actor = actorIdFromRequest(request, auth);
  if (!actor) return null;
  const requestTeam = headerTeam(request);
  // 跨租户：请求头团队与操作目标团队不一致时统一 404。
  if (requestTeam && requestTeam !== teamId) throw appError('NOT_FOUND', '资源不存在');
  const result = authorizeTeam(handle, { userId: actor, teamId, resourceType, action });
  if (result.allowed) return actor;
  if (result.status === 404) throw appError('NOT_FOUND', '资源不存在');
  throw appError('FORBIDDEN', result.reason ?? '无权限');
}
