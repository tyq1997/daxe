import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import type { Actor } from './schemas.ts';
import {
  CodeReviewCommentBody,
  DeliveryError,
  DiffQuery,
  RollbackBody,
} from './delivery.ts';
import type { IssueDeliveryService } from './delivery.ts';

const Id = z.string().trim().min(1).max(160);

export interface IssueDeliveryRoutesDeps {
  service: () => IssueDeliveryService;
  /**
   * 读取/写评论/回滚三种权限。回滚在 app 层额外要求 settings.update，
   * 因此没有高权限的成员会在这里收到 409/403 之外的明确错误。
   */
  guard?: (request: FastifyRequest, issueId: string, action: 'read' | 'write' | 'rollback') => string | null;
  actor?: (request: FastifyRequest) => Actor | null;
}

function fail(reply: FastifyReply, error: unknown): FastifyReply {
  if (error instanceof DeliveryError) {
    const status = error.code === 'NOT_FOUND' || error.code === 'NO_DELIVERY' ? 404
      : error.code === 'CONFLICT' ? 409
        : error.code === 'FORBIDDEN' ? 403 : 400;
    return reply.status(status).send({
      error: {
        code: error.code,
        message: error.message,
        ...(error.details ? { details: error.details } : {}),
      },
    });
  }
  if (error instanceof z.ZodError) {
    return reply.status(400).send({
      error: {
        code: 'VALIDATION_ERROR',
        message: error.issues.map((issue) => `${issue.path.join('.') || 'body'}: ${issue.message}`).join('; '),
      },
    });
  }
  throw error;
}

function actorFrom(request: FastifyRequest, deps: IssueDeliveryRoutesDeps): Actor {
  const rawType = request.headers['x-daex-actor-type'];
  const rawId = request.headers['x-daex-actor-id'];
  const parsed = z.object({
    type: z.enum(['user', 'agent']).optional(),
    id: z.string().trim().min(1).max(128).optional(),
  }).safeParse({
    type: typeof rawType === 'string' ? rawType : undefined,
    id: typeof rawId === 'string' ? rawId : undefined,
  });
  return deps.actor?.(request) ?? (parsed.success && parsed.data.id
    ? { type: parsed.data.type ?? 'user', id: parsed.data.id }
    : { type: 'user', id: 'local-user' });
}

/**
 * TAN-11195 后端接口：
 * - GET  /api/issues/:id/delivery                代码变更统计 + 测试报告 + 合并记录
 * - GET  /api/issues/:id/diff                    完整/按文件 Git Diff（可截断）
 * - GET  /api/issues/:id/code-review-comments    已落库的行级评论与派发回执
 * - POST /api/issues/:id/code-review-comments    新增行级评论并定向发回执行智能体
 * - POST /api/issues/:id/rollback                未合并重置隔离工作树 / 已合并安全 revert
 */
export function registerIssueDeliveryRoutes(app: FastifyInstance, deps: IssueDeliveryRoutesDeps): void {
  app.get('/api/issues/:id/delivery', async (request, reply) => {
    try {
      const id = Id.parse((request.params as { id?: string }).id);
      deps.guard?.(request, id, 'read');
      return reply.header('cache-control', 'no-store').send(await deps.service().delivery(id));
    } catch (error) {
      return fail(reply, error);
    }
  });

  app.get('/api/issues/:id/diff', async (request, reply) => {
    try {
      const id = Id.parse((request.params as { id?: string }).id);
      const query = DiffQuery.parse(request.query ?? {});
      deps.guard?.(request, id, 'read');
      return reply.header('cache-control', 'no-store').send(await deps.service().diff(id, query));
    } catch (error) {
      return fail(reply, error);
    }
  });

  app.get('/api/issues/:id/code-review-comments', async (request, reply) => {
    try {
      const id = Id.parse((request.params as { id?: string }).id);
      deps.guard?.(request, id, 'read');
      return reply.header('cache-control', 'no-store').send({ items: deps.service().listComments(id) });
    } catch (error) {
      return fail(reply, error);
    }
  });

  app.post('/api/issues/:id/code-review-comments', async (request, reply) => {
    try {
      const id = Id.parse((request.params as { id?: string }).id);
      deps.guard?.(request, id, 'write');
      const input = CodeReviewCommentBody.parse(request.body ?? {});
      const actor = actorFrom(request, deps);
      // 作者身份只取已验证的 actor，绝不接受客户端自报的 agent 身份。
      input.authorType = actor.type;
      input.authorId = actor.id;
      const result = await deps.service().addCodeReviewComment(id, input);
      return reply.status(201).send(result);
    } catch (error) {
      return fail(reply, error);
    }
  });

  app.post('/api/issues/:id/rollback', async (request, reply) => {
    try {
      const id = Id.parse((request.params as { id?: string }).id);
      const actorId = deps.guard?.(request, id, 'rollback') ?? null;
      const input = RollbackBody.parse(request.body ?? {});
      const actor = actorFrom(request, deps);
      if (actorId) actor.id = actorId;
      if (!actorId && input.actorId) actor.id = input.actorId;
      return reply.send(await deps.service().rollback(id, input, { type: actor.type, id: actor.id }));
    } catch (error) {
      return fail(reply, error);
    }
  });
}
