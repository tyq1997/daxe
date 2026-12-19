import type { FastifyInstance, FastifyReply } from 'fastify';
import { appError } from '../../http/errors.ts';
import { DslError, searchIssues } from './service.ts';
import type { DbHandle } from '../../db/client.ts';

export interface SearchRoutesDeps {
  db: () => DbHandle;
}

function fail(reply: FastifyReply, error: unknown): FastifyReply {
  if (error instanceof DslError) {
    return reply.status(400).send({
      error: {
        code: 'INVALID_DSL',
        message: error.message,
        position: error.position,
      },
    });
  }
  throw error;
}

/** 全局搜索（TAN-9835）：`GET /api/search?q=state:todo 登录&limit=30`。 */
export function registerSearchRoutes(app: FastifyInstance, deps: SearchRoutesDeps): void {
  app.get('/api/search', async (request, reply) => {
    const query = request.query as { q?: string; limit?: string };
    const raw = (query.q ?? '').trim();
    if (!raw) throw appError('VALIDATION_ERROR', 'q 必填');

    const limit = query.limit ? Number.parseInt(query.limit, 10) : 30;
    if (Number.isNaN(limit) || limit < 1 || limit > 100) {
      throw appError('VALIDATION_ERROR', 'limit 需为 1-100');
    }

    try {
      return searchIssues(deps.db(), raw, { limit });
    } catch (error) {
      return fail(reply, error);
    }
  });
}