import type { FastifyInstance, FastifyReply } from 'fastify';
import { z } from 'zod';
import type { McpPolicyService } from './service.ts';

const EvaluateSchema = z
  .object({
    tool: z.string().trim().min(1).max(128),
    args: z.record(z.string(), z.unknown()).optional(),
    sessionId: z.string().trim().min(1).max(128),
    runId: z.string().trim().max(128).nullable().optional(),
    actor: z.string().trim().max(128).optional(),
    /** 批准后重放：带上一次 confirm 返回的确认单 id。 */
    confirmationId: z.string().trim().max(128).nullable().optional(),
  })
  .strict();

const DecisionSchema = z
  .object({
    decision: z.enum(['approved', 'rejected', 'session_allow']),
    actor: z.string().trim().max(128).optional(),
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

/** MCP 工具确认：评估 → 确认单 → 决策；会话授权撤销；最近操作/审计。 */
export function registerMcpPolicyRoutes(
  app: FastifyInstance,
  deps: { service: () => McpPolicyService },
): void {
  app.post('/api/mcp-policy/evaluate', async (request, reply) => {
    try {
      const input = EvaluateSchema.parse(request.body ?? {});
      return reply.send(deps.service().evaluate(input));
    } catch (error) {
      return fail(reply, error);
    }
  });

  app.get('/api/mcp-policy/confirmations', async (request, reply) => {
    const query = request.query as { sessionId?: string };
    return reply.send({ items: deps.service().listPending(query.sessionId) });
  });

  app.get('/api/mcp-policy/confirmations/:id', async (request, reply) => {
    const id = z
      .string()
      .min(1)
      .max(128)
      .parse((request.params as { id?: string }).id);
    const sessionId = (request.query as { sessionId?: string }).sessionId;
    // 带 sessionId 时校验归属：其它 MCP 会话拿同一 id 读不到（返回 404）。
    const item = deps.service().get(id, sessionId);
    if (!item)
      return reply.status(404).send({ error: { code: 'NOT_FOUND', message: '确认单不存在' } });
    return reply.send(item);
  });

  app.post('/api/mcp-policy/confirmations/:id/decision', async (request, reply) => {
    try {
      const id = z
        .string()
        .min(1)
        .max(128)
        .parse((request.params as { id?: string }).id);
      const input = DecisionSchema.parse(request.body ?? {});
      const result = deps.service().resolve(id, input.decision, input.actor ?? 'user');
      if (!result)
        return reply.status(404).send({ error: { code: 'NOT_FOUND', message: '确认单不存在' } });
      return reply.send(result);
    } catch (error) {
      return fail(reply, error);
    }
  });

  app.post('/api/mcp-policy/sessions/:id/revoke', async (request, reply) => {
    const id = z
      .string()
      .min(1)
      .max(128)
      .parse((request.params as { id?: string }).id);
    return reply.send({ revoked: deps.service().revokeSession(id) });
  });

  app.get('/api/mcp-policy/sessions/:id/grants', async (request, reply) => {
    const id = z
      .string()
      .min(1)
      .max(128)
      .parse((request.params as { id?: string }).id);
    return reply.send({ items: deps.service().listGrants(id) });
  });

  app.get('/api/mcp-policy/recent', async (request, reply) => {
    const query = request.query as { limit?: string; sessionId?: string };
    const limit = Number(query.limit ?? 50);
    return reply.send({
      items: deps.service().recent(Number.isFinite(limit) ? limit : 50, query.sessionId),
    });
  });
}
