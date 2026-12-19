import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { AppError } from '../../http/errors.ts';
import { TeamError } from '../teams/service.ts';
import {
  ApplyIssueTemplateSchema,
  ArchiveTemplateFieldSchema,
  CopyIssueTemplateSchema,
  CreateIssueTemplateSchema,
  IssueTemplateServiceError,
  ListIssueTemplatesQuerySchema,
  TeamTemplatePolicyUpdateSchema,
  UpdateIssueTemplateSchema,
  VersionBodySchema,
} from './schemas.ts';
import type { IssueTemplateService } from './service.ts';

const IdSchema = z.string().trim().min(1).max(128);
const FieldKeySchema = z
  .string()
  .trim()
  .min(1)
  .max(64)
  .regex(/^[a-zA-Z][a-zA-Z0-9_]*$/, '字段 key 需以字母开头，仅含字母、数字和下划线');

export type IssueTemplateAccessAction = 'read' | 'write' | 'admin' | 'issueWrite';

export interface IssueTemplateAccessContext {
  userId: string;
  teamId: string | null;
  localAdmin: boolean;
}

/**
 * 与标签模块共用一套身份解析：JWT 必须带真实团队上下文，桌面静态令牌为本地管理员；
 * 工作区模板（teamId=null）的写操作要求 owner。
 */
export interface IssueTemplateAccess {
  resolve(request: FastifyRequest, declaredTeamId?: string | null): IssueTemplateAccessContext;
  authorize(request: FastifyRequest, teamId: string | null, action: IssueTemplateAccessAction): void;
}

export interface IssueTemplateRoutesDeps {
  service: () => IssueTemplateService;
  access: IssueTemplateAccess;
}

function fail(reply: FastifyReply, error: unknown): FastifyReply {
  if (error instanceof TeamError || error instanceof AppError) {
    const status = error instanceof TeamError ? error.status : error.statusCode;
    const details = error instanceof AppError ? error.details : undefined;
    return reply.status(status).send({
      error: {
        code: error.code,
        message: error.message,
        ...(details ? { details } : {}),
      },
    });
  }
  if (error instanceof IssueTemplateServiceError) {
    const status =
      error.code === 'NOT_FOUND' ? 404 : error.code === 'CONFLICT' ? 409 : 400;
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

function gate(
  request: FastifyRequest,
  deps: IssueTemplateRoutesDeps,
  declaredTeamId: string | null | undefined,
  action: 'read' | 'write' | 'issueWrite',
): IssueTemplateAccessContext {
  const ctx = deps.access.resolve(request, declaredTeamId);
  const scopeAction: IssueTemplateAccessAction =
    declaredTeamId === null && action === 'write' ? 'admin' : action;
  const scope = declaredTeamId === undefined ? ctx.teamId : declaredTeamId;
  deps.access.authorize(request, scope, scopeAction);
  return ctx;
}

/** `/api/issue-templates` 管理/应用，以及团队模板字段策略。 */
export function registerIssueTemplateRoutes(app: FastifyInstance, deps: IssueTemplateRoutesDeps): void {
  const service = (): IssueTemplateService => deps.service();

  app.get('/api/issue-templates', async (request, reply) => {
    try {
      const query = ListIssueTemplatesQuerySchema.parse(request.query ?? {});
      const ctx = gate(request, deps, query.teamId, 'read');
      const teamId = ctx.localAdmin && ctx.teamId === null ? undefined : (ctx.teamId ?? undefined);
      return reply.send({ items: service().list({ ...query, ...(teamId ? { teamId } : {}) }) });
    } catch (error) {
      return fail(reply, error);
    }
  });

  app.get('/api/issue-templates/default', async (request, reply) => {
    try {
      const { teamId } = z.object({ teamId: IdSchema }).strict().parse(request.query ?? {});
      gate(request, deps, teamId, 'read');
      return reply.send({ item: service().defaultFor(teamId) });
    } catch (error) {
      return fail(reply, error);
    }
  });

  app.post('/api/issue-templates', async (request, reply) => {
    try {
      const input = CreateIssueTemplateSchema.parse(request.body ?? {});
      const ctx = gate(request, deps, input.teamId ?? null, 'write');
      return reply.status(201).send(service().create(input, ctx.userId));
    } catch (error) {
      return fail(reply, error);
    }
  });

  app.get('/api/issue-templates/:id', async (request, reply) => {
    try {
      const id = IdSchema.parse((request.params as { id?: string }).id);
      const current = service().get(id);
      const ctx = gate(request, deps, current.teamId, 'read');
      return reply.send(service().get(id, ctx.teamId ?? undefined));
    } catch (error) {
      return fail(reply, error);
    }
  });

  app.patch('/api/issue-templates/:id', async (request, reply) => {
    try {
      const id = IdSchema.parse((request.params as { id?: string }).id);
      const input = UpdateIssueTemplateSchema.parse(request.body ?? {});
      const current = service().get(id);
      const ctx = gate(request, deps, current.teamId, 'write');
      return reply.send(service().update(id, input, ctx.userId));
    } catch (error) {
      return fail(reply, error);
    }
  });

  app.post('/api/issue-templates/:id/copy', async (request, reply) => {
    try {
      const id = IdSchema.parse((request.params as { id?: string }).id);
      const input = CopyIssueTemplateSchema.parse(request.body ?? {});
      const current = service().get(id);
      gate(request, deps, current.teamId, 'read');
      const targetTeamId = input.teamId === undefined ? current.teamId : input.teamId;
      const ctx = gate(request, deps, targetTeamId, 'write');
      return reply.status(201).send(service().copy(id, input, ctx.userId));
    } catch (error) {
      return fail(reply, error);
    }
  });

  app.post('/api/issue-templates/:id/deactivate', async (request, reply) => {
    try {
      const id = IdSchema.parse((request.params as { id?: string }).id);
      const { version } = VersionBodySchema.parse(request.body ?? {});
      const current = service().get(id);
      const ctx = gate(request, deps, current.teamId, 'write');
      return reply.send(service().deactivate(id, version, ctx.userId));
    } catch (error) {
      return fail(reply, error);
    }
  });

  app.post('/api/issue-templates/:id/default', async (request, reply) => {
    try {
      const id = IdSchema.parse((request.params as { id?: string }).id);
      const { version } = VersionBodySchema.parse(request.body ?? {});
      const current = service().get(id);
      const ctx = gate(request, deps, current.teamId, 'write');
      return reply.send(service().setDefault(id, version, ctx.userId));
    } catch (error) {
      return fail(reply, error);
    }
  });

  app.post('/api/issue-templates/:id/apply', async (request, reply) => {
    try {
      const id = IdSchema.parse((request.params as { id?: string }).id);
      const input = ApplyIssueTemplateSchema.parse(request.body ?? {});
      const current = service().get(id);
      gate(request, deps, current.teamId, 'read');
      // 应用结果落在目标团队事项上，按事项写入权限单独校验。
      deps.access.resolve(request, input.teamId);
      deps.access.authorize(request, input.teamId, 'issueWrite');
      return reply.send(service().apply(id, input));
    } catch (error) {
      return fail(reply, error);
    }
  });

  app.get('/api/teams/:teamId/template-policy', async (request, reply) => {
    try {
      const teamId = IdSchema.parse((request.params as { teamId?: string }).teamId);
      gate(request, deps, teamId, 'read');
      return reply.send({ teamId, policy: service().policyFor(teamId) });
    } catch (error) {
      return fail(reply, error);
    }
  });

  app.put('/api/teams/:teamId/template-policy', async (request, reply) => {
    try {
      const teamId = IdSchema.parse((request.params as { teamId?: string }).teamId);
      const input = TeamTemplatePolicyUpdateSchema.parse(request.body ?? {});
      gate(request, deps, teamId, 'write');
      return reply.send(service().updatePolicy(teamId, input));
    } catch (error) {
      return fail(reply, error);
    }
  });

  app.post('/api/teams/:teamId/template-fields/:key/archive', async (request, reply) => {
    try {
      const params = request.params as { teamId?: string; key?: string };
      const teamId = IdSchema.parse(params.teamId);
      const key = FieldKeySchema.parse(params.key);
      const input = ArchiveTemplateFieldSchema.parse(request.body ?? {});
      gate(request, deps, teamId, 'write');
      return reply.send(service().archiveField(teamId, key, input));
    } catch (error) {
      return fail(reply, error);
    }
  });

  app.post('/api/teams/:teamId/template-fields/:key/restore', async (request, reply) => {
    try {
      const params = request.params as { teamId?: string; key?: string };
      const teamId = IdSchema.parse(params.teamId);
      const key = FieldKeySchema.parse(params.key);
      gate(request, deps, teamId, 'write');
      return reply.send(service().restoreField(teamId, key));
    } catch (error) {
      return fail(reply, error);
    }
  });
}
