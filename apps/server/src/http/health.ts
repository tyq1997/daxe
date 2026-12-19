import type { FastifyInstance } from 'fastify';

export interface HealthRouteOptions {
  /** 同步探测关键依赖；失败时 /ready 返回 503。 */
  check?: () => void;
}

export function registerHealthRoutes(app: FastifyInstance, options: HealthRouteOptions = {}): void {
  app.get('/health', async () => ({ ok: true }));

  app.get('/ready', async (_request, reply) => {
    try {
      options.check?.();
      return {
        ok: true,
        ready: true,
        uptimeSeconds: Math.round(process.uptime()),
      };
    } catch {
      return reply.status(503).send({
        ok: false,
        ready: false,
        error: { code: 'NOT_READY', message: '关键依赖不可用' },
      });
    }
  });
}
