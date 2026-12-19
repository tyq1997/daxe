import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { WorkBuddyGatewayError } from '@daex/adapters';
import type { DbHandle } from '../../db/client.ts';
import { appError, type ErrorCode } from '../../http/errors.ts';
import { actorIdFromRequest, type AuthzRoutesDeps } from '../authz/routes.ts';
import { membershipTeams } from '../authz/middleware.ts';
import { resolveRole } from '../authz/policy.ts';
import type { WorkBuddyCloudService } from './service.ts';

/**
 * TAN-11085：WorkBuddy 云 Open API 的 Daxe HTTP 入口。
 * 只返回引用/掩码/状态，不返回 token、code 或 client_secret。
 */

const AccountSchema = z.strictObject({
  agentId: z.string().trim().min(1).max(128),
  label: z.string().trim().min(1).max(120),
});

const AuthorizeSchema = z.strictObject({
  accountRef: z.string().trim().min(1).max(128),
});

const CreateTaskSchema = z.strictObject({
  accountRef: z.string().trim().min(1).max(128),
  prompt: z.string().min(1).max(20_000),
  name: z.string().trim().min(1).max(200).optional(),
  deviceId: z.string().trim().min(1).max(128).optional(),
});

const ContinueSchema = z.strictObject({
  accountRef: z.string().trim().min(1).max(128),
  prompt: z.string().min(1).max(20_000),
});

const WaitSchema = z.strictObject({
  maxAttempts: z.number().int().min(1).max(100).optional(),
  intervalMs: z.number().int().min(0).max(30_000).optional(),
});

const CallbackQuery = z.strictObject({
  state: z.string().trim().min(1).max(500),
  code: z.string().trim().min(1).max(500).optional(),
  error: z.string().trim().min(1).max(200).optional(),
  error_description: z.string().trim().min(1).max(1000).optional(),
});

export interface WorkBuddyCloudRoutesDeps {
  db: () => DbHandle;
  auth: AuthzRoutesDeps['auth'];
  service: () => WorkBuddyCloudService;
}

interface Scope {
  actorId: string | null;
  teamId: string | null;
  teams: string[];
}

function accessScope(request: FastifyRequest, deps: WorkBuddyCloudRoutesDeps): Scope {
  const actorId = actorIdFromRequest(request, deps.auth);
  const rawTeam = request.headers['x-daex-team'];
  const teamId = typeof rawTeam === 'string' && rawTeam.trim() ? rawTeam.trim() : null;
  if (teamId && !actorId) throw appError('UNAUTHORIZED', '需要登录');
  const db = deps.db();
  if (teamId && actorId && !resolveRole(db, teamId, actorId)) throw appError('FORBIDDEN', '不是该团队成员');
  return { actorId, teamId, teams: actorId ? membershipTeams(db, actorId) : [] };
}

function visible(scope: Scope, teamId: string | null): boolean {
  if (scope.teamId) return teamId === scope.teamId;
  if (scope.actorId) return teamId === null || scope.teams.includes(teamId);
  return teamId === null;
}

function agentTeam(db: DbHandle, agentId: string): string | null | undefined {
  const row = db.sqlite
    .prepare('SELECT team_id AS teamId FROM agents WHERE id = ?')
    .get(agentId) as { teamId: string | null } | undefined;
  return row?.teamId;
}

function requireAgent(request: FastifyRequest, deps: WorkBuddyCloudRoutesDeps, agentId: string): void {
  const scope = accessScope(request, deps);
  const agent = agentTeam(deps.db(), agentId);
  if (agent === undefined || !visible(scope, agent)) throw appError('NOT_FOUND', 'Agent 不存在或无权访问');
}

function requireAccount(request: FastifyRequest, deps: WorkBuddyCloudRoutesDeps, accountRef: string): void {
  const scope = accessScope(request, deps);
  const row = deps.db().sqlite
    .prepare(
      `SELECT a.team_id AS teamId FROM agent_connections c
       JOIN agents a ON a.id = c.agent_id
       WHERE c.account_ref = ? LIMIT 1`,
    )
    .get(accountRef) as { teamId: string | null } | undefined;
  if (!row || !visible(scope, row.teamId)) {
    throw appError('NOT_FOUND', '云连接不存在或无权访问；请先创建账号并完成授权');
  }
}

function mapped(error: unknown): never {
  if (error instanceof WorkBuddyGatewayError) {
    const byCode: Partial<Record<WorkBuddyGatewayError['code'], ErrorCode>> = {
      CLOUD_DISABLED: 'SERVICE_UNAVAILABLE',
      CLOUD_CONFIG_INVALID: 'SERVICE_UNAVAILABLE',
      CLOUD_STATE_MISMATCH: 'VALIDATION_ERROR',
      CLOUD_STATE_EXPIRED: 'VALIDATION_ERROR',
      CLOUD_CONSENT_CANCELED: 'VALIDATION_ERROR',
      CLOUD_SCOPE_INSUFFICIENT: 'FORBIDDEN',
      CLOUD_REVOKED: 'UNAUTHORIZED',
      CLOUD_TOKEN_EXPIRED: 'UNAUTHORIZED',
      CLOUD_REFRESH_EXPIRED: 'UNAUTHORIZED',
      CLOUD_ACP_TICKET_MISSING: 'UNAUTHORIZED',
      CLOUD_ACP_CONNECTION_MISSING: 'SERVICE_UNAVAILABLE',
      CLOUD_STREAM_INTERRUPTED: 'SERVICE_UNAVAILABLE',
      CLOUD_ACP_REFUSED: 'FORBIDDEN',
      CLOUD_ACP_LIMIT_REACHED: 'CONFLICT',
      CLOUD_ACP_STOP_REASON_UNKNOWN: 'SERVICE_UNAVAILABLE',
      BAD_REQUEST: 'VALIDATION_ERROR',
    };
    const code = byCode[error.code] ?? 'INTERNAL';
    throw appError(code, error.message, error.details);
  }
  throw error;
}

export function registerWorkBuddyCloudRoutes(
  app: FastifyInstance,
  deps: WorkBuddyCloudRoutesDeps,
): void {
  /** 云任务/PC 助理分开显示；未配置也返回明确处理方式。 */
  app.get('/api/workbuddy-cloud/capabilities', async (_request, reply) => {
    try {
      const service = deps.service();
      return reply.send({ modes: service.capabilities(), config: service.diagnostic() });
    } catch (error) {
      mapped(error);
    }
  });

  app.post('/api/workbuddy-cloud/accounts', async (request, reply) => {
    const parsed = AccountSchema.safeParse(request.body ?? {});
    if (!parsed.success) throw appError('VALIDATION_ERROR', '账号参数不合法', parsed.error.issues);
    requireAgent(request, deps, parsed.data.agentId);
    try {
      return reply.status(201).send(deps.service().createAccount({
        agentId: parsed.data.agentId,
        label: parsed.data.label,
      }));
    } catch (error) {
      mapped(error);
    }
  });

  app.post('/api/workbuddy-cloud/oauth/authorize', async (request, reply) => {
    const parsed = AuthorizeSchema.safeParse(request.body ?? {});
    if (!parsed.success) throw appError('VALIDATION_ERROR', '授权参数不合法', parsed.error.issues);
    requireAccount(request, deps, parsed.data.accountRef);
    try {
      return reply.send(deps.service().createAuthorizationUrl(parsed.data.accountRef));
    } catch (error) {
      mapped(error);
    }
  });

  /** OAuth 回调不带 JWT：state 与账号/redirectUri/scope 已绑定，且一次性消费。 */
  app.get('/api/workbuddy-cloud/oauth/callback', async (request, reply) => {
    const parsed = CallbackQuery.safeParse(request.query ?? {});
    if (!parsed.success) throw appError('VALIDATION_ERROR', '回调参数不合法', parsed.error.issues);
    try {
      const account = await deps.service().completeAuthorization({
        state: parsed.data.state,
        code: parsed.data.code,
        error: parsed.data.error,
        errorDescription: parsed.data.error_description,
      });
      return reply.send(account);
    } catch (error) {
      mapped(error);
    }
  });

  app.post('/api/workbuddy-cloud/tasks', async (request, reply) => {
    const parsed = CreateTaskSchema.safeParse(request.body ?? {});
    if (!parsed.success) throw appError('VALIDATION_ERROR', '云任务参数不合法', parsed.error.issues);
    requireAccount(request, deps, parsed.data.accountRef);
    try {
      const task = await deps.service().createTask({
        accountRef: parsed.data.accountRef,
        prompt: parsed.data.prompt,
        name: parsed.data.name,
        deviceId: parsed.data.deviceId,
      });
      return reply.status(201).send(task);
    } catch (error) {
      mapped(error);
    }
  });

  app.get<{ Params: { taskId: string } }>('/api/workbuddy-cloud/tasks/:taskId', async (request, reply) => {
    const query = z.strictObject({ accountRef: z.string().trim().min(1).max(128) }).safeParse(request.query ?? {});
    if (!query.success) throw appError('VALIDATION_ERROR', '缺少 accountRef', query.error.issues);
    requireAccount(request, deps, query.data.accountRef);
    try {
      return reply.send(await deps.service().getTask(query.data.accountRef, request.params.taskId));
    } catch (error) {
      mapped(error);
    }
  });

  app.post<{ Params: { taskId: string } }>(
    '/api/workbuddy-cloud/tasks/:taskId/continue',
    async (request, reply) => {
      const parsed = ContinueSchema.safeParse(request.body ?? {});
      if (!parsed.success) throw appError('VALIDATION_ERROR', '续接参数不合法', parsed.error.issues);
      requireAccount(request, deps, parsed.data.accountRef);
      try {
        return reply.send(await deps.service().continueTask({
          accountRef: parsed.data.accountRef,
          taskId: request.params.taskId,
          prompt: parsed.data.prompt,
        }));
      } catch (error) {
        mapped(error);
      }
    },
  );

  app.post<{ Params: { taskId: string } }>(
    '/api/workbuddy-cloud/tasks/:taskId/wait',
    async (request, reply) => {
      const query = z.strictObject({ accountRef: z.string().trim().min(1).max(128) }).safeParse(request.query ?? {});
      if (!query.success) throw appError('VALIDATION_ERROR', '缺少 accountRef', query.error.issues);
      const parsed = WaitSchema.safeParse(request.body ?? {});
      if (!parsed.success) throw appError('VALIDATION_ERROR', '轮询参数不合法', parsed.error.issues);
      requireAccount(request, deps, query.data.accountRef);
      try {
        return reply.send(
          await deps.service().waitForTerminalStatus(query.data.accountRef, request.params.taskId, parsed.data),
        );
      } catch (error) {
        mapped(error);
      }
    },
  );

  app.post<{ Params: { accountRef: string } }>(
    '/api/workbuddy-cloud/accounts/:accountRef/revoke',
    async (request, reply) => {
      requireAccount(request, deps, request.params.accountRef);
      try {
        return reply.send(deps.service().revoke(request.params.accountRef));
      } catch (error) {
        mapped(error);
      }
    },
  );
}
