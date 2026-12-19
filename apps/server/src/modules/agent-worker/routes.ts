/**
 * TAN-11074：Worker 注册、状态、重连与撤销管理入口。
 *
 * Worker 侧使用既有 worker key 证明 Agent 身份，再用 device token 证明设备身份；
 * 管理侧沿用团队角色门禁。任何 token 都只接受哈希/引用，不落日志与报告。
 */
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { appError } from '../../http/errors.ts';
import type { McpAuthService, McpIdentity } from '../mcp-auth/service.ts';
import { validateMcpTransport } from '../mcp-auth/transport.ts';
import type { DispatchSessionService } from '../dispatcher/session.ts';
import {
  WORKER_CAPABILITIES,
  type WorkerAccessService,
  type WorkerRegistrationView,
} from './service.ts';

export interface AgentWorkerRoutesOptions {
  auth: () => McpAuthService;
  access: WorkerAccessService;
  /** TAN-11078：撤销时同步释放会话并保留历史；查询/恢复入口也走它。 */
  sessions?: DispatchSessionService;
  authorizeTeam: (
    request: FastifyRequest,
    teamId: string,
    permission: 'team.read' | 'settings.update' | 'issue.write',
  ) => string;
  trustForwardedProto?: boolean;
  remoteEnabled?: () => boolean;
}

export const WorkerId = z.string().trim().min(1).max(128);
export const WorkerAccessFields = {
  deviceId: WorkerId.optional(),
  cwd: z.string().trim().max(2000).optional(),
} as const;

export const WorkerAccessSchema = z.object(WorkerAccessFields).strict();
export type WorkerAccessInput = z.infer<typeof WorkerAccessSchema>;

export const WorkerRegisterSchema = z
  .object({
    ...WorkerAccessFields,
    deviceId: WorkerId,
    deviceToken: z.string().trim().min(1).max(4096),
    accountRef: WorkerId,
    allowedDirs: z.array(z.string().trim().min(1).max(2000)).min(1).max(32),
    capabilities: z.array(z.enum(WORKER_CAPABILITIES)).min(1).max(WORKER_CAPABILITIES.length),
    platformId: z.string().trim().min(1).max(64).optional(),
    version: z.string().trim().max(64).optional(),
  })
  .strict();

const TeamQuery = z.strictObject({ teamId: WorkerId });
const HistoryQuery = z.strictObject({ limit: z.coerce.number().int().min(1).max(500).optional() });
const RegistrationParam = z.strictObject({ id: WorkerId });
const SessionQuery = z.strictObject({
  teamId: WorkerId,
  issueId: WorkerId.optional(),
  agentId: WorkerId.optional(),
  limit: z.coerce.number().int().min(1).max(500).optional(),
});

function parse<T>(schema: z.ZodType<T>, value: unknown): T {
  const result = schema.safeParse(value);
  if (!result.success) throw appError('VALIDATION_ERROR', '请检查输入参数', result.error.issues);
  return result.data;
}

interface WorkerActor {
  id: string;
  teamId: string;
  identity: McpIdentity;
}

export function registerAgentWorkerRoutes(app: FastifyInstance, options: AgentWorkerRoutesOptions): void {
  const worker = (request: FastifyRequest): WorkerActor => {
    const identity = options.auth().resolve(request.headers.authorization);
    if (identity.kind !== 'agent' || identity.authMethod !== 'worker_key' || !identity.teamIds[0]) {
      throw appError('UNAUTHORIZED', '需要外部 Agent 的 Worker 密钥');
    }
    validateMcpTransport(
      request,
      identity,
      options.trustForwardedProto ?? false,
      options.remoteEnabled?.() ?? true,
    );
    return { id: identity.id, teamId: identity.teamIds[0]!, identity };
  };

  app.post('/api/agent-worker/register', async (request, reply) => {
    const actor = worker(request);
    const input = parse(WorkerRegisterSchema, request.body);
    const registration = options.access.register({
      agentId: actor.id,
      teamId: actor.teamId,
      deviceId: input.deviceId ?? '',
      deviceToken: input.deviceToken,
      accountRef: input.accountRef,
      allowedDirs: input.allowedDirs,
      capabilities: input.capabilities,
      ...(input.platformId ? { platformId: input.platformId } : {}),
      ...(input.cwd ? { cwd: input.cwd } : {}),
      ...(input.version ? { version: input.version } : {}),
    });
    return reply.header('cache-control', 'no-store').status(201).send(registration);
  });

  app.get('/api/agent-worker/status', async (request) => {
    const actor = worker(request);
    options.access.sweepOffline();
    const items: WorkerRegistrationView[] = options.access
      .list(actor.teamId)
      .filter((item) => item.agentId === actor.id);
    return { items };
  });

  app.post('/api/agent-worker/reconnect', async (request) => {
    const actor = worker(request);
    const input = parse(WorkerAccessSchema, request.body ?? {});
    const registration = options.access.reconnect(actor, input);
    return registration
      ? { registration }
      : { registration: null, message: '该 Agent 尚未注册设备，无需重连' };
  });

  /** 撤销后仍可读：历史入口刻意不要求 active，只校验 Agent 身份与团队。 */
  app.get('/api/agent-worker/history', async (request) => {
    const actor = worker(request);
    const query = parse(HistoryQuery, request.query ?? {});
    return { items: options.access.history(actor, query.limit ?? 100) };
  });

  app.get('/api/agent-worker/registrations', async (request) => {
    const query = parse(TeamQuery, request.query);
    options.authorizeTeam(request, query.teamId, 'team.read');
    return { items: options.access.list(query.teamId) };
  });

  app.post('/api/agent-worker/registrations/:id/revoke', async (request) => {
    const params = parse(RegistrationParam, request.params);
    const row = options.access.get(params.id);
    const actorId = options.authorizeTeam(request, row.teamId, 'settings.update');
    const revoked = options.access.revoke(row.id, actorId);
    // 撤销只拒新任务；已认领的活跃会话释放给其它授权设备，历史仍可读。
    const released = options.sessions?.revoke(row.id) ?? 0;
    return { ...revoked, releasedSessions: released };
  });

  /** TAN-11078：issue-run-session 绑定与结果查询（只读，团队作用域）。 */
  app.get('/api/agent-worker/sessions', async (request) => {
    const query = parse(SessionQuery, request.query);
    options.authorizeTeam(request, query.teamId, 'team.read');
    const items = options.sessions?.list({
      teamId: query.teamId,
      ...(query.issueId ? { issueId: query.issueId } : {}),
      ...(query.agentId ? { agentId: query.agentId } : {}),
      ...(query.limit ? { limit: query.limit } : {}),
    }) ?? [];
    return { items };
  });

  /** TAN-11078：重启/断线后显式触发会话恢复；幂等。 */
  app.post('/api/agent-worker/sessions/recover', async (request) => {
    const query = parse(TeamQuery, request.query);
    options.authorizeTeam(request, query.teamId, 'settings.update');
    return options.sessions?.recover() ?? { recovered: 0, released: 0, rebuilt: 0 };
  });

  app.get('/api/agent-worker/registrations/:id/history', async (request) => {
    const params = parse(RegistrationParam, request.params);
    const row = options.access.get(params.id);
    options.authorizeTeam(request, row.teamId, 'team.read');
    const query = parse(HistoryQuery, request.query ?? {});
    return { items: options.access.registrationHistory(row.id, query.limit ?? 100) };
  });
}
