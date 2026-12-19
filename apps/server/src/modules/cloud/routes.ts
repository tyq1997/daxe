/** TAN-11183：桌面云接入状态、重新启用与一键重连。 */

import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { DesktopCloudManager } from './desktop-auto-cloud.ts';

export interface DesktopCloudRoutesDeps {
  manager: () => DesktopCloudManager;
  /** 本机 dashboard token、有效登录 JWT 或关闭鉴权时返回 true。 */
  authorize: (request: FastifyRequest) => boolean;
}

function unauthorized(reply: FastifyReply): FastifyReply {
  return reply.status(401).send({
    error: { code: 'UNAUTHORIZED', message: '需要登录后查看桌面云接入状态' },
  });
}

export function registerDesktopCloudRoutes(
  app: FastifyInstance,
  deps: DesktopCloudRoutesDeps,
): void {
  app.get('/api/desktop/cloud/status', async (request, reply) => {
    if (!deps.authorize(request)) return unauthorized(reply);
    return reply.send({ ok: true, status: deps.manager().status() });
  });

  app.post('/api/desktop/cloud/reconnect', async (request, reply) => {
    if (!deps.authorize(request)) return unauthorized(reply);
    const status = await deps.manager().reconnect();
    return reply.send({ ok: true, status });
  });

  app.post('/api/desktop/cloud/enable', async (request, reply) => {
    if (!deps.authorize(request)) return unauthorized(reply);
    const body = (request.body ?? {}) as { enabled?: unknown };
    if (typeof body.enabled !== 'boolean') {
      return reply.status(400).send({
        error: { code: 'VALIDATION_ERROR', message: 'enabled 必须是布尔值' },
      });
    }
    return reply.send({ ok: true, status: await deps.manager().setEnabled(body.enabled) });
  });
}
