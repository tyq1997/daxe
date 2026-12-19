/**
 * TAN-11065 (C10)：OpenClaw Gateway 授权会话 HTTP 入口。
 *
 * 返修（轮巡）后的授权边界：
 * - 身份来自 JWT，团队上下文只认显式的 `x-daex-team`，并校验真实成员关系与角色；
 * - Agent 归属决定当前团队/个人作用域；跨团队一律拒绝，个人 Agent 走凭据个人归属；
 * - `credentialRef` 必须是已批准给该 Agent 的 Gateway 凭据（vault 引用 + owner 前缀 + 既有连接）；
 * - 授权/发送/撤销分别校验写权限，读/工具列表校验读权限；工具 scope 再与角色取交集；
 * - 列表严格遵守显式团队上下文：带团队头只看该团队，不带团队头只看个人会话。
 * 响应只含 scope 哈希与 vault 引用，不含令牌。
 */
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import type { AuthzRoutesDeps } from '../authz/routes.ts';
import { membershipTeams } from '../authz/middleware.ts';
import { resolveRole } from '../authz/policy.ts';
import { can, type Permission, type Role } from '../teams/roles.ts';
import { resolveConnectionOwner } from '../connections/service.ts';
import { appError } from '../../http/errors.ts';
import type { DbHandle } from '../../db/client.ts';
import type { SecretVault } from '../secrets/vault.ts';
import type { OpenClawGatewayService, OpenClawGatewaySessionView } from './service.ts';

const AuthorizeSchema = z.strictObject({
  agentId: z.string().trim().min(1).max(128),
  credentialRef: z.string().trim().min(1).max(128),
  deviceId: z.string().trim().min(1).max(128),
  sessionKey: z.string().trim().min(1).max(200),
  scopes: z.array(z.string().trim().min(1).max(64)).min(1).max(16),
});

const IdSchema = z.string().trim().min(1).max(128);
const WaitSchema = z.strictObject({
  events: z.array(z.string().trim().min(1).max(80)).min(1).max(20),
  timeoutMs: z.number().int().min(1).max(300_000).optional(),
});
const SendSchema = z.strictObject({ text: z.string().trim().min(1).max(8000) });
const EventsQuery = z
  .strictObject({
    cursor: z.coerce.number().int().min(0).optional(),
    limit: z.coerce.number().int().min(1).max(200).optional(),
    timeoutMs: z.coerce.number().int().min(1).max(300_000).optional(),
  })
  .optional();

export interface OpenClawGatewayRoutesDeps {
  db: () => DbHandle;
  auth: AuthzRoutesDeps['auth'];
  /** 凭据批准校验；未提供时 fail-closed，不允许授权新 Gateway 会话。 */
  vault?: () => Pick<SecretVault, 'get'>;
  service: () => OpenClawGatewayService;
}

interface Access {
  actorId: string;
  teamId: string | null;
  teamIds: string[];
  ownerKeys: string[];
}

/** 授权/发送/撤销各走各的写权限，不用成员关系代替写权限。 */
export const GATEWAY_PERMISSIONS = {
  // 授权/发送是执行类写操作（member 及以上）；撤销授权是配置类写操作（admin 及以上）。
  authorize: 'run.execute',
  send: 'run.execute',
  revoke: 'settings.update',
  read: 'team.read',
} as const satisfies Record<string, Permission>;

type Action = keyof typeof GATEWAY_PERMISSIONS;

function access(request: FastifyRequest, deps: OpenClawGatewayRoutesDeps): Access {
  const owner = resolveConnectionOwner(deps.db(), deps.auth, request);
  if (!owner.actorId) throw appError('UNAUTHORIZED', '需要登录');
  return {
    actorId: owner.actorId,
    teamId: owner.teamId,
    teamIds: membershipTeams(deps.db(), owner.actorId),
    ownerKeys: owner.ownerKeys,
  };
}

interface AgentScope {
  agentId: string;
  teamId: string | null;
  role: Role | null;
}

/** Agent 归属 + 当前团队/个人上下文 + 角色权限，三者缺一不可。 */
function requireAgentScope(
  deps: OpenClawGatewayRoutesDeps,
  scope: Access,
  agentId: string,
  action: Action,
): AgentScope {
  const db = deps.db();
  const row = db.sqlite
    .prepare('SELECT id, team_id AS teamId FROM agents WHERE id = ?')
    .get(agentId) as { id: string; teamId: string | null } | undefined;
  if (!row) throw appError('NOT_FOUND', `Agent 不存在：${agentId}`);
  if (row.teamId) {
    if (scope.teamId && scope.teamId !== row.teamId) {
      throw appError('FORBIDDEN', '请求团队与 Agent 所属团队不一致');
    }
    const role = resolveRole(db, row.teamId, scope.actorId);
    if (!role) throw appError('FORBIDDEN', '不是该 Agent 所属团队成员');
    if (!can(role, GATEWAY_PERMISSIONS[action])) {
      throw appError('FORBIDDEN', `缺少权限：${GATEWAY_PERMISSIONS[action]}`);
    }
    return { agentId: row.id, teamId: row.teamId, role };
  }
  // 个人 Agent 没有团队角色；写权限由「个人凭据归属 + 已批准连接」承担。
  if (scope.teamId) throw appError('FORBIDDEN', '个人 Agent 不支持显式团队上下文');
  return { agentId: row.id, teamId: null, role: null };
}

/**
 * credentialRef 不能只查存在：必须是 Gateway 凭据、owner 前缀属于当前团队/个人，
 * 并且已经通过连接向导批准给该 Agent。只返回布尔与引用，不触碰密文。
 */
function requireApprovedCredential(
  deps: OpenClawGatewayRoutesDeps,
  scope: Access,
  agentScope: AgentScope,
  credentialRef: string,
): void {
  const ref = credentialRef?.trim();
  if (!ref) throw appError('VALIDATION_ERROR', '缺少 vault 凭据引用');
  if (!deps.vault) throw appError('FORBIDDEN', 'Gateway 凭据未批准');
  let key: ReturnType<SecretVault['get']>;
  try {
    key = deps.vault().get(ref);
  } catch {
    // 不存在/损坏的引用一律按未批准处理，不泄露保险库内部错误。
    throw appError('FORBIDDEN', 'Gateway 凭据未批准');
  }
  if (key.provider !== 'gateway' && key.provider !== 'agent-connection') {
    throw appError('FORBIDDEN', '凭据不是 Gateway 凭据');
  }
  const prefix = agentScope.teamId
    ? `team:${agentScope.teamId}:`
    : `personal:${scope.actorId}:`;
  if (!key.label.startsWith(prefix)) {
    throw appError('FORBIDDEN', 'Gateway 凭据不属于当前团队/个人归属');
  }
  const approved = deps.db().sqlite
    .prepare(
      `SELECT id FROM agent_connections
        WHERE agent_id = ? AND account_ref = ? AND state != 'canceled'
          AND platform_id IN ('openclaw', 'openclaud') LIMIT 1`,
    )
    .get(agentScope.agentId, ref);
  if (!approved) throw appError('FORBIDDEN', 'Gateway 凭据未批准给该 Agent');
}

function requireVisible(
  request: FastifyRequest,
  deps: OpenClawGatewayRoutesDeps,
  id: string,
  action: Action,
): { scope: Access; row: OpenClawGatewaySessionView; role: Role | null } {
  const scope = access(request, deps);
  const row = deps.service().get(IdSchema.parse(id));
  if (row.teamId) {
    if (!scope.teamId || scope.teamId !== row.teamId) {
      throw appError('NOT_FOUND', 'Gateway 会话不存在或无权访问');
    }
  } else if (row.ownerId !== scope.actorId) {
    throw appError('NOT_FOUND', 'Gateway 会话不存在或无权访问');
  }
  const connection = deps.db().sqlite
    .prepare('SELECT agent_id AS agentId, account_ref AS accountRef FROM agent_connections WHERE id = ?')
    .get(row.connectionId) as { agentId: string; accountRef: string } | undefined;
  if (!connection) throw appError('NOT_FOUND', 'Gateway 会话连接不存在');
  const agentScope = requireAgentScope(deps, scope, connection.agentId, action);
  if (agentScope.teamId !== row.teamId) throw appError('NOT_FOUND', 'Gateway 会话归属不一致');
  // Operators must still be able to close a session after its credential is removed.
  if (action !== 'revoke') requireApprovedCredential(deps, scope, agentScope, connection.accountRef);
  return { scope, row, role: agentScope.role };
}

export function registerOpenClawGatewayRoutes(
  app: FastifyInstance,
  deps: OpenClawGatewayRoutesDeps,
): void {
  app.post('/api/openclaw/gateway/sessions', async (request, reply) => {
    const scope = access(request, deps);
    const parsed = AuthorizeSchema.safeParse(request.body ?? {});
    if (!parsed.success) throw appError('VALIDATION_ERROR', '授权参数不合法', parsed.error.issues);
    const agentScope = requireAgentScope(deps, scope, parsed.data.agentId, 'authorize');
    requireApprovedCredential(deps, scope, agentScope, parsed.data.credentialRef);
    const row = await deps.service().authorize({
      actorId: scope.actorId,
      teamId: agentScope.teamId,
      teamIds: scope.teamIds,
      role: agentScope.role,
      ...parsed.data,
    });
    return reply.code(201).send(row);
  });

  app.get('/api/openclaw/gateway/sessions', async (request, reply) => {
    const scope = access(request, deps);
    // 显式团队上下文优先：带团队头只列该团队；不带团队头只列本人个人会话。
    return reply.send({ items: deps.service().list(scope.actorId, scope.teamId) });
  });

  app.get('/api/openclaw/gateway/sessions/:id', async (request, reply) => {
    return reply.send(requireVisible(request, deps, (request.params as { id: string }).id, 'read').row);
  });

  app.get('/api/openclaw/gateway/sessions/:id/events', async (request, reply) => {
    requireVisible(request, deps, (request.params as { id: string }).id, 'read');
    const parsed = EventsQuery.safeParse(request.query ?? {});
    if (!parsed.success) throw appError('VALIDATION_ERROR', '查询参数不合法', parsed.error.issues);
    const result = await deps.service().events((request.params as { id: string }).id, parsed.data ?? {});
    return reply.send(result);
  });

  app.post('/api/openclaw/gateway/sessions/:id/wait', async (request, reply) => {
    requireVisible(request, deps, (request.params as { id: string }).id, 'read');
    const parsed = WaitSchema.safeParse(request.body ?? {});
    if (!parsed.success) throw appError('VALIDATION_ERROR', '等待参数不合法', parsed.error.issues);
    const result = await deps.service().wait(
      (request.params as { id: string }).id,
      parsed.data.events,
      parsed.data.timeoutMs,
    );
    return reply.send(result);
  });

  app.post('/api/openclaw/gateway/sessions/:id/send', async (request, reply) => {
    requireVisible(request, deps, (request.params as { id: string }).id, 'send');
    const parsed = SendSchema.safeParse(request.body ?? {});
    if (!parsed.success) throw appError('VALIDATION_ERROR', '消息参数不合法', parsed.error.issues);
    return reply.send(await deps.service().send((request.params as { id: string }).id, parsed.data.text));
  });

  app.get('/api/openclaw/gateway/sessions/:id/tools', async (request, reply) => {
    const visible = requireVisible(request, deps, (request.params as { id: string }).id, 'read');
    return reply.send(deps.service().tools((request.params as { id: string }).id, visible.role));
  });

  app.post('/api/openclaw/gateway/sessions/:id/revoke', async (request, reply) => {
    requireVisible(request, deps, (request.params as { id: string }).id, 'revoke');
    return reply.send(await deps.service().revoke((request.params as { id: string }).id));
  });
}
