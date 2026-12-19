/** TAN-10998：作用域凭据的签发/轮换/撤销与审计查询（仅用户会话可用）。 */
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import type { DbHandle } from '../../db/client.ts';
import { appError } from '../../http/errors.ts';
import { resolveRole } from '../authz/policy.ts';
import { can } from '../teams/roles.ts';
import { listMcpAudit } from './audit.ts';
import { CreateCredentialInput, type McpAuthService } from './service.ts';

declare module 'fastify' {
  interface FastifyContextConfig {
    /** 自带用户会话校验，不走静态 token / ACL 钩子。 */
    daexMcp?: true;
  }
}

export interface McpAuthRoutesOptions {
  service: () => McpAuthService;
  db: () => DbHandle;
  authenticate: (request: FastifyRequest) => { userId: string; displayName: string };
}

const IdParam = z.object({ id: z.string().trim().min(1) });
const RotateBody = z.strictObject({
  ttlSeconds: z.number().int().min(30).max(30 * 24 * 3600).optional(),
});
const AuditQuery = z.strictObject({
  scope: z.enum(['self', 'team-workers']).default('self'),
  teamId: z.string().trim().min(1).optional(),
  limit: z.coerce.number().int().min(1).max(500).optional(),
});

function parseOrThrow<T>(schema: z.ZodType<T>, value: unknown): T {
  const result = schema.safeParse(value);
  if (!result.success) throw appError('VALIDATION_ERROR', '请检查输入参数', result.error.issues);
  return result.data;
}

export function registerMcpAuthRoutes(app: FastifyInstance, options: McpAuthRoutesOptions): void {
  const routeOptions = { config: { daexMcp: true as const } };
  const actor = (request: FastifyRequest) => options.authenticate(request);

  app.post('/api/mcp/credentials', routeOptions, async (request, reply) => {
    const user = actor(request);
    const input = parseOrThrow(CreateCredentialInput, request.body);
    const issued = options.service().issue(user.userId, input);
    return reply.header('cache-control', 'no-store').status(201).send(issued);
  });

  app.get('/api/mcp/credentials', routeOptions, async (request) => {
    const user = actor(request);
    return { items: options.service().list(user.userId) };
  });

  app.post('/api/mcp/credentials/:id/rotate', routeOptions, async (request, reply) => {
    const user = actor(request);
    const { id } = parseOrThrow(IdParam, request.params);
    const body = request.body === undefined ? {} : request.body;
    const { ttlSeconds } = parseOrThrow(RotateBody, body);
    const rotated = options.service().rotate(user.userId, id, ttlSeconds ?? 86400);
    return reply.header('cache-control', 'no-store').send(rotated);
  });

  app.delete('/api/mcp/credentials/:id', routeOptions, async (request, reply) => {
    const user = actor(request);
    const { id } = parseOrThrow(IdParam, request.params);
    options.service().revoke(user.userId, id);
    return reply.status(204).send();
  });

  app.get('/api/mcp/audit', routeOptions, async (request) => {
    const user = actor(request);
    const query = parseOrThrow(AuditQuery, request.query);
    const teamRole = query.teamId && resolveRole(options.db(), query.teamId, user.userId);
    if (query.teamId && !teamRole) {
      throw appError('FORBIDDEN', '不是该团队成员');
    }
    if (query.scope === 'team-workers') {
      if (!query.teamId) throw appError('VALIDATION_ERROR', '团队 Worker 审计需要 teamId');
      if (!teamRole || !can(teamRole, 'settings.update')) throw appError('FORBIDDEN', '需要团队管理权限');
      return { items: listMcpAudit(options.db(), { workerTeamId: query.teamId, ...(query.limit ? { limit: query.limit } : {}) }) };
    }
    return {
      items: listMcpAudit(options.db(), {
        actorId: user.userId,
        ...(query.teamId ? { teamId: query.teamId } : {}),
        ...(query.limit ? { limit: query.limit } : {}),
      }),
    };
  });
}
