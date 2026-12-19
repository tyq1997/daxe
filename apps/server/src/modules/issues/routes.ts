import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import type { IssueQueryService } from './queries.ts';
import type { IssueService } from './service.ts';
import { AssigneeError } from './assignee.ts';
import {
  ActorSchema,
  CreateIssueSchema,
  RelationInputSchema,
  IssueServiceError,
  ListIssuesQuerySchema,
  ListRelationsQuerySchema,
  ReorderIssuesSchema,
  UpdateIssueSchema,
  TriageInputSchema,
  type Actor,
} from './schemas.ts';

export interface IssueRoutesDeps {
  /** TAN-11009：登录后写操作使用服务端验证的 JWT 身份，本地 token 模式保留 actor 头。 */
  actor?: (request: FastifyRequest) => Actor | null;
  /** 同一次懒初始化的两个服务（写/读），共享同一个 SQLite 连接。 */
  services: () => { service: IssueService; queries: IssueQueryService };
  visibleTeamIds?: (request: FastifyRequest) => string[] | undefined;
  authorizeCreate?: (request: FastifyRequest, teamId: string) => void;
  /** TAN-9890：有 JWT 时强制资源级 ACL（无 JWT 返回 null，保持本地 token 模式）。 */
  guard?: (request: FastifyRequest, id: string, action: 'write' | 'delete' | 'triage') => string | null;
  /**
   * TAN-11008 返修：关系对端的访问权限，按对端事项实际归属团队判定。
   * 返回 false 时正向/反向列表隐藏该对端，且拒绝删除该关系。
   */
  canAccessPeer?: (request: FastifyRequest, peerIssueId: string) => boolean;
  /** TAN-9890：写成功后记录审计（before/after）。 */
  audit?: (entry: { action: string; resourceId: string; before: unknown; after: unknown; actorId: string | null }) => void;
}

const IdSchema = z.string().trim().min(1).max(128);
const ListChangesQuerySchema = z
  .object({
    limit: z.coerce.number().int().min(1).max(500).optional(),
    before: z.string().trim().min(1).max(128).optional(),
  })
  .strict();

function actorFrom(request: FastifyRequest): Actor {
  const rawType = request.headers['x-daex-actor-type'];
  const rawId = request.headers['x-daex-actor-id'];
  const parsed = ActorSchema.safeParse({
    type: typeof rawType === 'string' ? rawType : undefined,
    id: typeof rawId === 'string' ? rawId : undefined,
  });
  return parsed.success ? parsed.data : { type: 'user', id: 'local-user' };
}

function fail(reply: FastifyReply, error: unknown): FastifyReply {
  if (error instanceof AssigneeError) {
    return reply.status(error.code === 'NOT_FOUND' ? 404 : 400).send({
      error: { code: error.code, message: error.message },
    });
  }
  if (error instanceof IssueServiceError) {
    const status = error.code === 'NOT_FOUND' ? 404 : error.code === 'CONFLICT' ? 409 : 400;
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
        message: error.issues
          .map((issue) => `${issue.path.join('.') || 'body'}: ${issue.message}`)
          .join('; '),
      },
    });
  }
  throw error;
}

/** REST：/api/issues 增删改查 + 活动流 + 关系 + 评论；写操作需要 x-daex-token（全局鉴权）。 */
export function registerIssueRoutes(app: FastifyInstance, deps: IssueRoutesDeps): void {
  const actor = (request: FastifyRequest): Actor => deps.actor?.(request) ?? actorFrom(request);
  app.post('/api/issues', async (request, reply) => {
    try {
      const input = CreateIssueSchema.parse(request.body);
      deps.authorizeCreate?.(request, input.teamId);
      return reply.status(201).send(deps.services().service.create(input, actor(request)));
    } catch (error) {
      return fail(reply, error);
    }
  });

  app.get('/api/issues', async (request, reply) => {
    try {
      const query = ListIssuesQuerySchema.parse(request.query);
      return reply.send(deps.services().queries.list(query, deps.visibleTeamIds?.(request)));
    } catch (error) {
      return fail(reply, error);
    }
  });

  app.get('/api/issues/:id', async (request, reply) => {
    try {
      const id = IdSchema.parse((request.params as { id?: string }).id);
      const { service } = deps.services();
      return reply.send(service.get(id));
    } catch (error) {
      return fail(reply, error);
    }
  });

  app.get('/api/issues/:id/activities', async (request, reply) => {
    try {
      const id = IdSchema.parse((request.params as { id?: string }).id);
      const { service, queries } = deps.services();
      service.get(id);
      return reply.send({ items: queries.listActivities(id) });
    } catch (error) {
      return fail(reply, error);
    }
  });

  app.get('/api/issues/:id/relations', async (request, reply) => {
    try {
      const { id } = request.params as { id: string };
      const query = ListRelationsQuerySchema.parse(request.query ?? {});
      const canAccessPeer = deps.canAccessPeer
        ? (peerId: string) => deps.canAccessPeer?.(request, peerId) ?? true
        : undefined;
      return reply.send({
        items: deps.services().service.listRelations(id, query.includeReverse === true, canAccessPeer),
      });
    } catch (error) {
      return fail(reply, error);
    }
  });

  app.post('/api/issues/:id/relations', async (request, reply) => {
    try {
      const { id } = request.params as { id: string };
      const input = RelationInputSchema.parse(request.body);
      // AND-6：关系写入同样走资源级写权限，避免只读身份改关联。
      deps.guard?.(request, id, 'write');
      if (deps.canAccessPeer && !deps.canAccessPeer(request, input.relatedIssueId)) {
        return reply.status(404).send({ error: { code: 'NOT_FOUND', message: 'issue 不存在' } });
      }
      return reply
        .status(201)
        .send(deps.services().service.addRelation(id, input.type, input.relatedIssueId, actor(request)));
    } catch (error) {
      return fail(reply, error);
    }
  });

  app.delete('/api/issues/:id/relations/:relationId', async (request, reply) => {
    try {
      const { id, relationId } = request.params as { id: string; relationId: string };
      deps.guard?.(request, id, 'write');
      const canAccessPeer = deps.canAccessPeer
        ? (peerId: string) => deps.canAccessPeer?.(request, peerId) ?? true
        : undefined;
      deps.services().service.removeRelation(id, relationId, actor(request), canAccessPeer);
      return reply.status(204).send();
    } catch (error) {
      return fail(reply, error);
    }
  });

  /** AND-6：事项变更账本（新的在前），与业务写入同事务落库。 */
  app.get<{ Params: { id: string }; Querystring: { limit?: string; before?: string } }>(
    '/api/issues/:id/changes',
    async (request, reply) => {
      try {
        const { id } = request.params as { id: string };
        const query = ListChangesQuerySchema.parse(request.query ?? {});
        if (deps.canAccessPeer && !deps.canAccessPeer(request, id)) {
          return reply.status(404).send({ error: { code: 'NOT_FOUND', message: 'issue 不存在' } });
        }
        return reply.send({
          items: deps.services().service.listEntityChanges(id, query),
        });
      } catch (error) {
        return fail(reply, error);
      }
    },
  );

  /** TAN-11021：分诊动作（入队/接受/延后/标记重复/拒绝）。 */
  app.post('/api/issues/:id/triage', async (request, reply) => {
    try {
      const id = IdSchema.parse((request.params as { id?: string }).id);
      const input = TriageInputSchema.parse(request.body);
      const before = deps.services().queries.findRow(id);
      const actorId = deps.guard?.(request, id, 'triage') ?? null;
      const updated = deps.services().service.triage(id, input, actor(request));
      deps.audit?.({ action: `issue.triage.${input.action}`, resourceId: id, before, after: updated, actorId });
      return reply.send(updated);
    } catch (error) {
      return fail(reply, error);
    }
  });

  /**
   * TAN-10993 返修：一次拖拽的整列顺序单次落库。
   * 每项都过资源级写权限；服务层在同一事务内做版本/归属/列完整性校验。
   */
  app.put('/api/issues/order', async (request, reply) => {
    try {
      const input = ReorderIssuesSchema.parse(request.body);
      const { service, queries } = deps.services();
      const before = input.items.map((item) => ({ id: item.id, row: queries.findRow(item.id) }));
      let actorId: string | null = null;
      for (const item of input.items) {
        actorId = deps.guard?.(request, item.id, 'write') ?? actorId;
      }
      const updated = service.reorderIssues(input, actor(request));
      const after = new Map(updated.map((row) => [row.id, row]));
      for (const entry of before) {
        deps.audit?.({
          action: 'issue.reorder',
          resourceId: entry.id,
          before: entry.row,
          after: after.get(entry.id) ?? null,
          actorId,
        });
      }
      return reply.send({ items: updated });
    } catch (error) {
      return fail(reply, error);
    }
  });

  app.patch('/api/issues/:id', async (request, reply) => {
    try {
      const id = IdSchema.parse((request.params as { id?: string }).id);
      const input = UpdateIssueSchema.parse(request.body);
      const before = deps.services().queries.findRow(id);
      const actorId = deps.guard?.(request, id, 'write') ?? null;
      const updated = deps.services().service.update(id, input, actor(request));
      deps.audit?.({ action: 'issue.update', resourceId: id, before, after: updated, actorId });
      return reply.send(updated);
    } catch (error) {
      return fail(reply, error);
    }
  });

  app.delete('/api/issues/:id', async (request, reply) => {
    try {
      const id = IdSchema.parse((request.params as { id?: string }).id);
      const before = deps.services().queries.findRow(id);
      const actorId = deps.guard?.(request, id, 'delete') ?? null;
      deps.services().service.remove(id, actor(request));
      deps.audit?.({ action: 'issue.delete', resourceId: id, before, after: null, actorId });
      return reply.status(204).send();
    } catch (error) {
      return fail(reply, error);
    }
  });
}
