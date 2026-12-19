/**
 * TAN-11178：桌面后台自动同步状态/操作接口。
 *
 * 这些接口只面向前端状态面板，同步本身由 AutoSyncWorker 在服务端后台执行；
 * 浏览器关闭或没打开设置页时也照常运行。
 */
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { AutoSyncWorker } from './worker.ts';

export interface AutoSyncRoutesDeps {
  worker: () => AutoSyncWorker;
  /** 本机 dashboard token、有效登录 JWT 或关闭鉴权时返回 true。 */
  authorize: (request: FastifyRequest) => boolean;
}

function unauthorized(reply: FastifyReply): FastifyReply {
  return reply.status(401).send({
    error: { code: 'UNAUTHORIZED', message: '需要登录后查看同步状态' },
  });
}

export function registerAutoSyncRoutes(app: FastifyInstance, deps: AutoSyncRoutesDeps): void {
  app.get('/api/sync/status', async (request, reply) => {
    if (!deps.authorize(request)) return unauthorized(reply);
    return reply.send({ ok: true, status: deps.worker().status() });
  });

  app.post('/api/sync/now', async (request, reply) => {
    if (!deps.authorize(request)) return unauthorized(reply);
    const status = await deps.worker().syncNow();
    return reply.send({ ok: true, status });
  });

  app.post('/api/sync/retry', async (request, reply) => {
    if (!deps.authorize(request)) return unauthorized(reply);
    return reply.send({ ok: true, status: deps.worker().retryNow() });
  });

  app.get('/api/sync/conflicts', async (request, reply) => {
    if (!deps.authorize(request)) return unauthorized(reply);
    const query = (request.query ?? {}) as { status?: string };
    const status =
      query.status === 'all' ||
      query.status === 'local' ||
      query.status === 'cloud' ||
      query.status === 'dismissed'
        ? query.status
        : 'open';
    return reply.send({ ok: true, items: deps.worker().listConflicts(status) });
  });

  app.post('/api/sync/conflicts/:id/resolve', async (request, reply) => {
    if (!deps.authorize(request)) return unauthorized(reply);
    const body = (request.body ?? {}) as { choice?: unknown };
    if (body.choice !== 'local' && body.choice !== 'cloud') {
      return reply.status(400).send({
        error: { code: 'VALIDATION_ERROR', message: 'choice 必须是 local 或 cloud' },
      });
    }
    const id = (request.params as { id: string }).id;
    const result = await deps.worker().resolveConflict(id, body.choice);
    if (!result.ok) {
      return reply.status(409).send({
        error: { code: 'CONFLICT_RESOLVE_FAILED', message: result.error ?? '冲突处理失败' },
      });
    }
    return reply.send({ ok: true, conflict: result.conflict ?? null });
  });
}
