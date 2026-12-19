import { z } from 'zod';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { AppError } from '../../http/errors.ts';
import type { AgentStatusService, AgentStatusSnapshot } from './status.ts';

export interface AgentStatusRoutesDeps {
  service: () => AgentStatusService;
  filter?: (request: FastifyRequest, items: AgentStatusSnapshot[]) => AgentStatusSnapshot[];
  /** 按 deviceId/teamId 查询时先校验归属；跨账号 404、跨团队 403。 */
  authorizeQuery?: (request: FastifyRequest) => void;
}

const HeartbeatSchema = z
  .object({
    runId: z.string().trim().min(1).max(128).optional(),
    progress: z.number().min(0).max(100).optional(),
    message: z.string().max(2000).optional(),
  })
  .strict();

function fail(reply: FastifyReply, error: unknown): FastifyReply {
  if (error instanceof AppError) {
    return reply
      .status(error.statusCode)
      .send({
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

/** 状态聚合 + 心跳 + SSE。状态本身由 status.ts 从 agents/runs 重新计算。 */
export function registerAgentStatusRoutes(app: FastifyInstance, deps: AgentStatusRoutesDeps): void {
  const clients = new Set<{ request: FastifyRequest; reply: FastifyReply }>();
  const snapshot = (request: FastifyRequest, all = deps.service().list()) => {
    const items = deps.filter ? deps.filter(request, all) : all;
    const counts = { offline: 0, idle: 0, working: 0, error: 0, paused: 0 };
    for (const item of items) counts[item.status]++;
    return { items, counts };
  };
  const broadcast = (): void => {
    if (clients.size === 0) return;
    const all = deps.service().list();
    for (const client of clients) {
      try {
        client.reply.raw.write(
          `data: ${JSON.stringify({ type: 'agent_status', ...snapshot(client.request, all) })}\n\n`,
        );
      } catch {
        client.reply.raw.end();
        clients.delete(client);
      }
    }
  };
  const timer = setInterval(broadcast, 1_000);
  timer.unref?.();
  app.addHook('onClose', async () => {
    clearInterval(timer);
    clients.clear();
  });

  app.get('/api/agents/status', async (request, reply) => {
    try {
      deps.authorizeQuery?.(request);
      return reply.send(snapshot(request));
    } catch (error) {
      return fail(reply, error);
    }
  });

  app.post('/api/agents/:id/heartbeat', async (request, reply) => {
    try {
      const id = z
        .string()
        .trim()
        .min(1)
        .max(128)
        .parse((request.params as { id?: string }).id);
      const input = HeartbeatSchema.parse(request.body ?? {});
      const result = deps.service().heartbeat(id, input);
      broadcast();
      return reply.send(result);
    } catch (error) {
      return fail(reply, error);
    }
  });

  app.get('/api/agents/stream', (request: FastifyRequest, reply: FastifyReply) => {
    const initial = snapshot(request);
    reply.hijack();
    reply.raw.writeHead(200, {
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-cache, no-transform',
      connection: 'keep-alive',
      'x-accel-buffering': 'no',
    });
    const client = { request, reply };
    clients.add(client);
    reply.raw.write(`data: ${JSON.stringify({ type: 'agent_status', ...initial })}\n\n`);
    const close = () => {
      clients.delete(client);
      try {
        reply.raw.end();
      } catch {
        // socket 已关闭
      }
    };
    request.raw.once('close', close);
    return reply;
  });
}
