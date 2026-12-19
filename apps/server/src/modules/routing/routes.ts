import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { GatewayError } from '../gateway/types.ts';
import { ModelRouter, type ModelLookup } from './router.ts';
import { RoutingStore } from './store.ts';
import {
  RouteRequestSchema,
  RoutingConfigSchema,
  RoutingError,
} from './types.ts';

export interface RoutingRoutesDeps {
  store?: RoutingStore;
  lookup?: ModelLookup;
  /** 与 /v1 入口共用的 router（可选；缺省按 store+lookup 新建）。 */
  router?: ModelRouter;
  /** 命中日志的落点（默认 console 结构化 JSON）。 */
  log?: (hit: unknown) => void;
}

function fail(reply: FastifyReply, error: unknown): FastifyReply {
  if (error instanceof RoutingError) {
    const status = error.code === 'BUDGET_EXCEEDED' ? 402 : error.code === 'NO_MODEL_FITS' ? 422 : 400;
    return reply.status(status).send({
      error: { code: error.code, message: error.message, ...(error.details ? { details: error.details } : {}) },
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
  if (error instanceof GatewayError) {
    return reply.status(error.status).send(error.toJSON());
  }
  throw error;
}

/**
 * 路由 API：
 * - `GET /api/routing` 读配置（热加载后的当前值）
 * - `PUT /api/routing` 校验并写盘（立即生效，无需重启）
 * - `POST /api/routing/resolve` 预演：命中哪条规则、实际链、预估成本、被跳过的目标
 * - `GET /api/routing/hits` 最近命中日志
 */
export function registerRoutingRoutes(app: FastifyInstance, deps: RoutingRoutesDeps = {}): void {
  const store = deps.store ?? new RoutingStore();
  const lookup: ModelLookup = deps.lookup ?? (() => undefined);
  const log = deps.log ?? ((hit) => app.log.info({ routingHit: hit }, 'routing hit'));

  app.get('/api/routing', async (_request: FastifyRequest, reply: FastifyReply) => {
    try {
      return reply.send(store.get());
    } catch (error) {
      return fail(reply, error);
    }
  });

  app.put('/api/routing', async (request: FastifyRequest, reply: FastifyReply) => {
    try {
      const input = RoutingConfigSchema.parse(request.body);
      return reply.send(store.save(input));
    } catch (error) {
      return fail(reply, error);
    }
  });

  app.post('/api/routing/resolve', async (request: FastifyRequest, reply: FastifyReply) => {
    try {
      const input = RouteRequestSchema.parse(request.body ?? {});
      const router = deps.router ?? new ModelRouter({ store, lookup, complete: async () => undefined });
      return reply.send(router.plan(input));
    } catch (error) {
      return fail(reply, error);
    }
  });

  app.get('/api/routing/hits', async (request: FastifyRequest, reply: FastifyReply) => {
    const limit = Number((request.query as { limit?: string } | undefined)?.limit ?? 50);
    return reply.send({ items: store.listHits(Number.isFinite(limit) ? Math.min(Math.max(limit, 1), 200) : 50) });
  });

  // 供上层（agent loop / 网关调用点）复用同一个 store 与日志出口。
  app.decorate('modelRouting', {
    store,
    router: deps.router ?? new ModelRouter({ store, lookup, complete: async () => undefined, onHit: log }),
  });
}

declare module 'fastify' {
  interface FastifyInstance {
    modelRouting: { store: RoutingStore; router: ModelRouter };
  }
}

export { RoutingStore, ModelRouter };
export type { ModelLookup };
