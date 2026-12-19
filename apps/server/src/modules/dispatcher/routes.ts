import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { appError } from '../../http/errors.ts';
import { AgentAutoModeSchema, DispatchControlSchema } from './schemas.ts';
import type { DispatcherService } from './service.ts';

export interface DispatcherRoutesDeps {
  /** 懒初始化：避免 /health 等基础路径建库。 */
  service: () => DispatcherService;
  loopEnabled?: boolean;
  authorizeMode?: (request: unknown, agentId: string) => void;
  /** TAN-11029：人工接管要记录是谁接手的；缺省回退到 x-daex-actor-id 头。 */
  actor?: (request: FastifyRequest) => { type: string; id: string } | null;
}

const TakeoverSchema = z
  .object({
    /** 接手人；缺省为当前操作者。 */
    assigneeId: z.string().trim().min(1).max(128).optional(),
    note: z.string().trim().max(500).optional(),
  })
  .strict();

function actorOf(request: FastifyRequest, deps: DispatcherRoutesDeps): { type: string; id: string } {
  const verified = deps.actor?.(request);
  if (verified) return verified;
  const header = request.headers['x-daex-actor-id'];
  return { type: 'user', id: typeof header === 'string' && header.trim() ? header.trim() : 'local-user' };
}

/**
 * 自动派单 API：
 * - `GET /api/dispatch/queue`：队列（queued/running）
 * - `GET /api/dispatch/recent`：最近派单
 * - `GET /api/dispatch/audit`：审计
 * - `GET /api/dispatch/blockers`：待派事项 + 领不到的原因（TAN-11029）
 * - `GET /api/dispatch/issues/:id/explain`：单条事项的派单决策解释（TAN-11029）
 * - `POST /api/dispatch/issues/:id/takeover`：人工接管（TAN-11029）
 * - `POST /api/dispatch/tick`：手动触发一轮（cron/测试）
 * - `POST /api/dispatch/control`：全局/按 agent/按项目 暂停与恢复
 * - `PUT /api/agents/:id/auto-mode`：设置自动处理模式与标签
 */
export function registerDispatcherRoutes(app: FastifyInstance, deps: DispatcherRoutesDeps): void {
  app.get('/api/dispatch/status', async () => ({ paused: deps.service().isPaused('global'), loopEnabled: deps.loopEnabled ?? false }));

  app.get('/api/dispatch/queue', async () => ({ items: deps.service().queue() }));

  app.get('/api/dispatch/recent', async (request) => {
    const query = request.query as { limit?: string };
    const limit = Math.min(Math.max(Number.parseInt(query.limit ?? '50', 10) || 50, 1), 200);
    return { items: deps.service().recent(limit) };
  });

  app.get('/api/dispatch/audit', async (request) => {
    const query = request.query as { limit?: string };
    const limit = Math.min(Math.max(Number.parseInt(query.limit ?? '100', 10) || 100, 1), 500);
    return { items: deps.service().auditLog(limit) };
  });

  // TAN-11029：无可用执行者时展示原因，而不是静默跳过。
  app.get('/api/dispatch/blockers', async (request) => {
    const query = request.query as { limit?: string };
    const limit = Math.min(Math.max(Number.parseInt(query.limit ?? '50', 10) || 50, 1), 200);
    return deps.service().blockers(limit);
  });

  app.get('/api/dispatch/issues/:id/explain', async (request) => {
    const { id } = request.params as { id: string };
    return deps.service().explain(id);
  });

  app.post('/api/dispatch/issues/:id/takeover', async (request, reply) => {
    const { id } = request.params as { id: string };
    const parsed = TakeoverSchema.safeParse(request.body ?? {});
    if (!parsed.success) {
      throw appError('VALIDATION_ERROR', '请求参数校验失败', parsed.error.issues);
    }
    const actor = actorOf(request, deps);
    const result = deps.service().takeover(id, {
      actorId: actor.id,
      ...(parsed.data.assigneeId ? { assigneeId: parsed.data.assigneeId } : {}),
      ...(parsed.data.note ? { note: parsed.data.note } : {}),
    });
    return reply.send(result);
  });

  app.post('/api/dispatch/tick', async () => {
    return deps.service().tick();
  });

  app.post('/api/dispatch/control', async (request, reply) => {
    const parsed = DispatchControlSchema.safeParse(request.body ?? {});
    if (!parsed.success) {
      throw appError('VALIDATION_ERROR', '请求参数校验失败', parsed.error.issues);
    }
    const { scope, refId, paused } = parsed.data;
    if (scope !== 'global' && !refId) {
      throw appError('VALIDATION_ERROR', 'scope=agent/project 时必须提供 refId');
    }
    deps.service().setPaused(scope, refId ?? '', paused);
    return reply.send({ scope, refId: refId ?? '', paused });
  });

  app.put('/api/agents/:id/auto-mode', async (request, reply) => {
    const params = request.params as { id: string };
    const parsed = AgentAutoModeSchema.safeParse(request.body ?? {});
    if (!parsed.success) {
      throw appError('VALIDATION_ERROR', '请求参数校验失败', parsed.error.issues);
    }
    if (!deps.service().getAgentMode(params.id)) throw appError('NOT_FOUND', 'agent 不存在');
    if (parsed.data.mode === 'labeled' && !parsed.data.labelIds?.length) throw appError('VALIDATION_ERROR', '请选择至少一个标签');
    deps.authorizeMode?.(request, params.id);
    deps.service().setAgentMode(params.id, parsed.data.mode, parsed.data.labelIds);
    return reply.send({ id: params.id, ...parsed.data });
  });

  app.get('/api/agents/:id/auto-mode', async (request, reply) => {
    const params = request.params as { id: string };
    const mode = deps.service().getAgentMode(params.id);
    if (!mode) throw appError('NOT_FOUND', 'agent 不存在');
    return reply.send({ id: params.id, ...mode });
  });
}
