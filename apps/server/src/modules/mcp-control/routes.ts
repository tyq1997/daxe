import type { FastifyInstance, FastifyReply } from 'fastify';
import { z } from 'zod';
import type { McpControlStore } from './store.ts';
import type { DbHandle } from '../../db/client.ts';

const AuditSchema = z
  .object({
    runId: z.string().trim().min(1).max(128).nullable().optional(),
    actor: z.string().trim().min(1).max(128).optional(),
    tool: z.string().trim().min(1).max(128),
    decision: z.string().trim().min(1).max(64),
    detail: z.unknown().optional(),
  })
  .strict();

function fail(reply: FastifyReply, error: unknown): FastifyReply {
  if (error instanceof z.ZodError) {
    return reply.status(400).send({
      error: {
        code: 'VALIDATION_ERROR',
        message: error.issues
          .map((issue) => `${issue.path.join('.') || 'body'}: ${issue.message}`)
          .join('; '),
      },
    });
  }
  return reply
    .status(400)
    .send({ error: { code: 'VALIDATION_ERROR', message: (error as Error).message } });
}

/** MCP 调用审计 + 服务端 Idempotency-Key 去重/缓存。 */
export function registerMcpControlRoutes(
  app: FastifyInstance,
  deps: { db: () => DbHandle; store: () => McpControlStore },
): void {
  app.post('/api/audit', async (request, reply) => {
    try {
      const input = AuditSchema.parse(request.body ?? {});
      return reply.status(201).send(deps.store().recordAudit(input));
    } catch (error) {
      return fail(reply, error);
    }
  });

  app.get('/api/audit', async (request, reply) => {
    const query = request.query as { runId?: string; limit?: string };
    const limit = Number(query.limit ?? 100);
    return reply.send({
      items: deps.store().listAudit(query.runId, Number.isFinite(limit) ? limit : 100),
    });
  });

  // Idempotency-Key：写请求先占位，成功后缓存响应；重试直接回放。
  app.addHook('onRequest', async (request, reply) => {
    const key = request.headers['idempotency-key'];
    const method = request.method.toUpperCase();
    if (typeof key !== 'string' || !key || method === 'GET' || method === 'HEAD') return;
    if (!request.url.startsWith('/api/')) return;
    const result = deps
      .store()
      .beginIdempotency(key, method, request.url.split('?')[0] ?? request.url);
    if (!result) {
      (request as unknown as { idempotencyKey?: string }).idempotencyKey = key;
      return;
    }
    if ('pending' in result) {
      return reply
        .status(409)
        .send({
          error: { code: 'IDEMPOTENCY_IN_PROGRESS', message: '同一幂等键的请求仍在处理中' },
        });
    }
    const payload = result.body || '{}';
    try {
      return reply.status(result.status).type('application/json').send(JSON.parse(payload));
    } catch {
      return reply.status(result.status).send(payload);
    }
  });

  app.addHook('onSend', async (request, reply, payload) => {
    const key = (request as unknown as { idempotencyKey?: string }).idempotencyKey;
    if (!key) return payload;
    if (reply.statusCode >= 500) {
      // handler 抛 5xx：占位必须清掉，否则同一 key 会永远 409 IDEMPOTENCY_IN_PROGRESS。
      deps.store().failIdempotency(key);
      return payload;
    }
    const body = typeof payload === 'string' ? payload : JSON.stringify(payload);
    deps.store().completeIdempotency(key, reply.statusCode, body);
    return payload;
  });
}
