/**
 * TAN-11118 / F01：论坛 API（公开 / 作者 / 论坛管理三段边界）。
 *
 * 路由前缀约定（与设计稿一致）：
 * - /api/forum/*       游客公开读 + 登录作者写
 * - /api/forum/me/*    作者私有版本
 * - /api/admin/forum/* 论坛审核（moderator 或平台管理员）
 *
 * 管理 API 不因为“已登录”或“团队管理员”放行；角色由服务端数据库策略重新解析。
 */
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import type { DbHandle } from '../../db/client.ts';
import { appError } from '../../http/errors.ts';
import {
  assertCanModerate,
  assertPlatformAdmin,
  resolveForumIdentity,
  type ForumIdentity,
} from './access.ts';
import { ForumService } from './service.ts';

export interface ForumRoutesDeps {
  db: () => DbHandle;
  auth: () => {
    me(token: string): { user: { id: string; name: string; role: string } };
  };
  now?: () => number;
}

const RefSchema = z.string().trim().min(1).max(128);
const VersionSchema = z.number().int().min(1);

const PublicListQuery = z
  .object({
    board: z.string().trim().min(1).max(64).optional(),
    sort: z.enum(['recent', 'active', 'solved']).optional(),
    q: z.string().trim().max(200).optional(),
    limit: z.coerce.number().int().min(1).max(50).optional(),
    cursor: z.string().trim().max(500).optional(),
  })
  .strict();

const OwnListQuery = z
  .object({
    status: z.enum(['draft', 'published', 'hidden']).optional(),
    includeDeleted: z.enum(['0', '1']).optional(),
    limit: z.coerce.number().int().min(1).max(50).optional(),
    cursor: z.string().trim().max(500).optional(),
  })
  .strict();

const CreateSchema = z
  .object({
    boardSlug: z.string().trim().min(1).max(64),
    title: z.string().trim().min(1).max(200),
    bodyMarkdown: z.string().trim().min(1).max(20_000),
    submit: z.boolean().optional(),
  })
  .strict();

const ReviseSchema = z
  .object({
    version: VersionSchema,
    title: z.string().trim().min(1).max(200).optional(),
    bodyMarkdown: z.string().trim().min(1).max(20_000).optional(),
    submit: z.boolean().optional(),
  })
  .strict()
  .refine((body) => body.title !== undefined || body.bodyMarkdown !== undefined, {
    message: '至少修改标题或正文',
  });

const SubmitSchema = z.object({ version: VersionSchema }).strict();

const DecisionSchema = z
  .object({
    revisionId: z.string().trim().min(1).max(128),
    decision: z.enum(['approve', 'reject']),
    reason: z.string().trim().max(1000).optional(),
    version: VersionSchema,
  })
  .strict();

const ActionSchema = z
  .object({
    action: z.enum(['hide', 'restore', 'pin', 'unpin', 'lock', 'unlock', 'delete']),
    version: VersionSchema,
    reason: z.string().trim().max(1000).optional(),
  })
  .strict();

const QueueQuery = z
  .object({
    status: z.enum(['pending', 'published', 'rejected', 'hidden']).optional(),
    limit: z.coerce.number().int().min(1).max(50).optional(),
  })
  .strict();

const AuditQuery = z.object({ limit: z.coerce.number().int().min(1).max(200).optional() }).strict();

const GrantRoleSchema = z
  .object({
    userId: z.string().trim().min(1).max(128),
    role: z.enum(['announcer', 'moderator']),
  })
  .strict();

function bearer(request: FastifyRequest): string | null {
  const header = request.headers.authorization;
  if (typeof header !== 'string') return null;
  const match = /^Bearer\s+(\S+)$/i.exec(header.trim());
  return match?.[1] ?? null;
}

function currentUser(
  request: FastifyRequest,
  deps: ForumRoutesDeps,
): { id: string; name: string; role: string } | null {
  const token = bearer(request);
  if (!token) return null;
  try {
    return deps.auth().me(token).user;
  } catch {
    throw appError('UNAUTHORIZED', '登录已失效');
  }
}

function identityFrom(request: FastifyRequest, deps: ForumRoutesDeps): ForumIdentity {
  const user = currentUser(request, deps);
  if (!user) throw appError('UNAUTHORIZED', '需要登录');
  const identity = resolveForumIdentity(deps.db(), user);
  if (!identity) throw appError('UNAUTHORIZED', '账号不可用');
  return identity;
}

function moderatorFrom(request: FastifyRequest, deps: ForumRoutesDeps): ForumIdentity {
  const identity = identityFrom(request, deps);
  return assertCanModerate(identity);
}

function platformAdminFrom(
  request: FastifyRequest,
  deps: ForumRoutesDeps,
): { id: string; name: string } {
  const user = currentUser(request, deps);
  if (!user) throw appError('UNAUTHORIZED', '需要登录');
  assertPlatformAdmin(deps.db(), user.id);
  return { id: user.id, name: user.name };
}

function service(deps: ForumRoutesDeps): ForumService {
  return new ForumService(deps.db(), deps.now ? { now: deps.now } : {});
}

function parse<T>(schema: z.ZodType<T>, value: unknown): T {
  const parsed = schema.safeParse(value ?? {});
  if (!parsed.success) {
    throw appError('VALIDATION_ERROR', '参数不合法', {
      issues: parsed.error.issues.map(
        (issue) => `${issue.path.join('.') || 'body'}: ${issue.message}`,
      ),
    });
  }
  return parsed.data;
}

function refParam(request: FastifyRequest): string {
  return parse(RefSchema, (request.params as { ref?: string }).ref);
}

export function registerForumRoutes(app: FastifyInstance, deps: ForumRoutesDeps): void {
  // ---------------------------------------------------------------- public

  app.get('/api/forum/boards', async (_request, reply: FastifyReply) => {
    return reply.send({ items: service(deps).listBoards() });
  });

  app.get('/api/forum/topics', async (request, reply: FastifyReply) => {
    const query = parse(PublicListQuery, request.query);
    return reply.send(service(deps).listPublicTopics(query));
  });

  app.get('/api/forum/topics/:ref', async (request, reply: FastifyReply) => {
    return reply.send(service(deps).getPublicTopic(refParam(request)));
  });

  // ---------------------------------------------------------------- author

  app.get('/api/forum/me/topics', async (request, reply: FastifyReply) => {
    const actor = identityFrom(request, deps);
    const query = parse(OwnListQuery, request.query);
    return reply.send(
      service(deps).listOwnTopics(actor.id, {
        status: query.status,
        includeDeleted: query.includeDeleted === '1',
        limit: query.limit,
        cursor: query.cursor,
      }),
    );
  });

  app.get('/api/forum/me/topics/:ref', async (request, reply: FastifyReply) => {
    const actor = identityFrom(request, deps);
    return reply.send(service(deps).getOwnTopic(actor.id, refParam(request)));
  });

  app.post('/api/forum/topics', async (request, reply: FastifyReply) => {
    const actor = identityFrom(request, deps);
    const body = parse(CreateSchema, request.body);
    return reply.status(201).send(service(deps).createTopic(actor, body));
  });

  app.patch('/api/forum/topics/:ref', async (request, reply: FastifyReply) => {
    const actor = identityFrom(request, deps);
    const body = parse(ReviseSchema, request.body);
    return reply.send(service(deps).reviseTopic(actor, refParam(request), body));
  });

  app.post('/api/forum/topics/:ref/submit', async (request, reply: FastifyReply) => {
    const actor = identityFrom(request, deps);
    const body = parse(SubmitSchema, request.body);
    return reply.send(service(deps).submitTopic(actor, refParam(request), body.version));
  });

  // ---------------------------------------------------------------- admin

  app.get('/api/admin/forum/queue', async (request, reply: FastifyReply) => {
    moderatorFrom(request, deps);
    const query = parse(QueueQuery, request.query);
    return reply.send(service(deps).listModerationQueue(query));
  });

  app.get('/api/admin/forum/topics/:ref', async (request, reply: FastifyReply) => {
    moderatorFrom(request, deps);
    return reply.send(service(deps).getModerationTopic(refParam(request)));
  });

  app.post('/api/admin/forum/topics/:ref/decision', async (request, reply: FastifyReply) => {
    const actor = moderatorFrom(request, deps);
    const body = parse(DecisionSchema, request.body);
    return reply.send(service(deps).decideRevision(actor, refParam(request), body));
  });

  app.post('/api/admin/forum/topics/:ref/actions', async (request, reply: FastifyReply) => {
    const actor = moderatorFrom(request, deps);
    const body = parse(ActionSchema, request.body);
    return reply.send(service(deps).moderateTopic(actor, refParam(request), body));
  });

  app.get('/api/admin/forum/audit', async (request, reply: FastifyReply) => {
    moderatorFrom(request, deps);
    const query = parse(AuditQuery, request.query);
    return reply.send({ items: service(deps).listModerationAudit(query) });
  });

  // 角色授予只允许平台管理员；论坛 moderator 不能扩权。
  app.get('/api/admin/forum/roles', async (request, reply: FastifyReply) => {
    platformAdminFrom(request, deps);
    return reply.send({ items: service(deps).listForumRoles() });
  });

  app.post('/api/admin/forum/roles', async (request, reply: FastifyReply) => {
    const admin = platformAdminFrom(request, deps);
    const body = parse(GrantRoleSchema, request.body);
    service(deps).grantForumRole(admin.id, body.userId, body.role);
    return reply.status(201).send({ items: service(deps).listForumRoles() });
  });

  app.delete('/api/admin/forum/roles/:userId/:role', async (request, reply: FastifyReply) => {
    const admin = platformAdminFrom(request, deps);
    const params = parse(
      z.object({
        userId: z.string().trim().min(1).max(128),
        role: z.enum(['announcer', 'moderator']),
      }),
      request.params,
    );
    service(deps).revokeForumRole(admin.id, params.userId, params.role);
    return reply.send({ items: service(deps).listForumRoles() });
  });
}
