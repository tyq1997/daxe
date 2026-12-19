import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { AppError } from '../../http/errors.ts';
import { TeamError } from '../teams/service.ts';
import {
  CreateLabelGroupSchema,
  CreateLabelSchema,
  LabelServiceError,
  ListLabelGroupsQuerySchema,
  ListLabelsQuerySchema,
  MergeLabelGroupSchema,
  MergeLabelSchema,
  MoveLabelSchema,
  SetIssueLabelsSchema,
  UpdateLabelGroupSchema,
  UpdateLabelSchema,
} from './schemas.ts';
import type { LabelGroupService } from './group-service.ts';
import type { LabelService } from './service.ts';

/**
 * TAN-11011 返修：标签/标签组必须按"实际团队"鉴权。
 *
 * - 云端：身份来自 Bearer JWT，必须带 x-daex-team；非成员/跨团队一律拒绝；
 * - 桌面：有效 x-daex-token（或本地无凭据）视为本地管理员，兼容旧版无团队头读取全部标签；
 * - 请求体/查询里的 teamId 只能声明资源作用域，JWT 路径不能用来提权；
 * - 源资源、目标资源、标签分别走门禁，云端跨团队一律 404；
 * - teamId=null 的全局资源可被所有团队继承读取，但修改需要 owner（桌面本地管理员除外）。
 */
/**
 * - `issueWrite`：事项标签关联是协作动作，按事项实际团队用 issue.write；
 * - `write` / `admin`：标签与标签组配置属于团队设置，沿用 settings.update / owner。
 */
export type LabelAccessAction = 'read' | 'write' | 'admin' | 'issueWrite';

export interface LabelAccessContext {
  userId: string;
  /** 已解析的生效团队；null = 本地桌面无团队上下文，兼容旧版"全部可见"。 */
  teamId: string | null;
  /** 是否来自 JWT（本地静态 token 模式为 false）。 */
  jwt: boolean;
  /** 桌面静态令牌/无凭据：本地管理员，跳过成员关系校验。 */
  localAdmin: boolean;
}

export interface LabelAccess {
  /** declaredTeamId 来自请求参数或资源自身；与当前团队不一致必须抛 404。 */
  resolve(request: FastifyRequest, declaredTeamId?: string | null): LabelAccessContext;
  /** teamId=null 表示全局共享资源；读继承放行，写（admin）要求 owner。 */
  authorize(request: FastifyRequest, teamId: string | null, action: LabelAccessAction): void;
}

export interface LabelRoutesDeps {
  service: () => LabelService;
  groupService?: () => LabelGroupService;
  access: LabelAccess;
}

const IdSchema = z.string().trim().min(1).max(128);

function fail(reply: FastifyReply, error: unknown): FastifyReply {
  if (error instanceof TeamError) {
    return reply.status(error.status).send({
      error: { code: error.code, message: error.message },
    });
  }
  if (error instanceof AppError) {
    return reply.status(error.statusCode).send({
      error: {
        code: error.code,
        message: error.message,
        ...(error.details ? { details: error.details } : {}),
      },
    });
  }
  if (error instanceof LabelServiceError) {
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

/**
 * 统一门禁：先解析调用者与生效团队（跨团队 404），再按资源作用域鉴权。
 * 全局资源的写操作自动升级为 owner 要求。
 */
function gate(
  request: FastifyRequest,
  deps: LabelRoutesDeps,
  declaredTeamId: string | null | undefined,
  action: 'read' | 'write' | 'issueWrite',
): LabelAccessContext {
  const ctx = deps.access.resolve(request, declaredTeamId);
  const scopeAction: LabelAccessAction =
    declaredTeamId === null && action === 'write' ? 'admin' : action;
  // null 必须原样传递：它代表全局共享资源，不能被改写成调用者团队从而绕过 owner 校验。
  const scope = declaredTeamId === undefined ? ctx.teamId : declaredTeamId;
  deps.access.authorize(request, scope, scopeAction);
  return ctx;
}

/** `/api/labels` CRUD + 合并，`/api/label-groups` 组配置，以及 `/api/issues/:id/labels` 多选关联。 */
export function registerLabelRoutes(app: FastifyInstance, deps: LabelRoutesDeps): void {
  const groups = (): LabelGroupService => {
    const service = deps.groupService?.();
    if (!service) throw new LabelServiceError('NOT_FOUND', '标签组服务未初始化');
    return service;
  };

  app.get('/api/label-groups', async (request, reply) => {
    try {
      const query = ListLabelGroupsQuerySchema.parse(request.query);
      const ctx = gate(request, deps, query.teamId ?? null, 'read');
      // 云端始终以生效团队为准，禁止用 query.teamId 越权读取其它团队；
      // 桌面无团队头时保持旧版"全部可见"。
      // 默认 scope=effective：本团队 + 全局继承组，保持全局组的可见性。
      return reply.send({
        items: groups().list({
          ...query,
          teamId: ctx.localAdmin && ctx.teamId === null ? undefined : (ctx.teamId ?? undefined),
          scope: query.scope === 'team' ? 'team' : 'effective',
        }),
      });
    } catch (error) {
      return fail(reply, error);
    }
  });

  app.post('/api/label-groups', async (request, reply) => {
    try {
      const input = CreateLabelGroupSchema.parse(request.body);
      gate(request, deps, input.teamId ?? null, 'write');
      return reply.status(201).send(groups().create(input));
    } catch (error) {
      return fail(reply, error);
    }
  });

  app.get('/api/label-groups/:id', async (request, reply) => {
    try {
      const id = IdSchema.parse((request.params as { id?: string }).id);
      const group = groups().get(id);
      gate(request, deps, group.teamId, 'read');
      return reply.send(group);
    } catch (error) {
      return fail(reply, error);
    }
  });

  app.patch('/api/label-groups/:id', async (request, reply) => {
    try {
      const id = IdSchema.parse((request.params as { id?: string }).id);
      const input = UpdateLabelGroupSchema.parse(request.body);
      const current = groups().get(id);
      // 源组鉴权。
      gate(request, deps, current.teamId, 'write');
      // 停用替换的目标是另一个组：单独校验其作用域与权限。
      if (input.replacesGroupId) {
        const target = groups().get(input.replacesGroupId);
        gate(request, deps, target.teamId, 'write');
      }
      return reply.send(groups().update(id, input));
    } catch (error) {
      return fail(reply, error);
    }
  });

  app.post('/api/label-groups/:id/merge', async (request, reply) => {
    try {
      const id = IdSchema.parse((request.params as { id?: string }).id);
      const { targetId } = MergeLabelGroupSchema.parse(request.body);
      // 源组与目标组分别校验，不能因为其中一个属于当前团队就放过另一个。
      gate(request, deps, groups().get(id).teamId, 'write');
      gate(request, deps, groups().get(targetId).teamId, 'write');
      return reply.send(groups().merge(id, targetId));
    } catch (error) {
      return fail(reply, error);
    }
  });

  app.delete('/api/label-groups/:id', async (request, reply) => {
    try {
      const id = IdSchema.parse((request.params as { id?: string }).id);
      gate(request, deps, groups().get(id).teamId, 'write');
      groups().remove(id);
      return reply.status(204).send();
    } catch (error) {
      return fail(reply, error);
    }
  });

  app.post('/api/labels/:id/move', async (request, reply) => {
    try {
      const id = IdSchema.parse((request.params as { id?: string }).id);
      const { groupId } = MoveLabelSchema.parse(request.body);
      const label = deps.service().get(id);
      // 标签本身、原组、目标组分别校验。
      gate(request, deps, label.teamId, 'write');
      if (label.groupId) gate(request, deps, groups().get(label.groupId).teamId, 'write');
      if (groupId !== null) gate(request, deps, groups().get(groupId).teamId, 'write');
      groups().moveLabel(id, groupId);
      return reply.send(deps.service().get(id));
    } catch (error) {
      return fail(reply, error);
    }
  });

  app.get('/api/labels', async (request, reply) => {
    try {
      const query = ListLabelsQuerySchema.parse(request.query);
      const ctx = gate(request, deps, query.teamId ?? null, 'read');
      return reply.send({
        items: deps.service().list({
          ...query,
          teamId: ctx.localAdmin && ctx.teamId === null ? undefined : (ctx.teamId ?? undefined),
          scope: query.scope === 'team' ? 'team' : 'effective',
        }),
      });
    } catch (error) {
      return fail(reply, error);
    }
  });

  app.post('/api/labels', async (request, reply) => {
    try {
      const input = CreateLabelSchema.parse(request.body);
      gate(request, deps, input.teamId ?? null, 'write');
      return reply.status(201).send(deps.service().create(input));
    } catch (error) {
      return fail(reply, error);
    }
  });

  app.get('/api/labels/:id', async (request, reply) => {
    try {
      const id = IdSchema.parse((request.params as { id?: string }).id);
      const label = deps.service().get(id);
      gate(request, deps, label.teamId, 'read');
      return reply.send(label);
    } catch (error) {
      return fail(reply, error);
    }
  });

  app.patch('/api/labels/:id', async (request, reply) => {
    try {
      const id = IdSchema.parse((request.params as { id?: string }).id);
      const input = UpdateLabelSchema.parse(request.body);
      const label = deps.service().get(id);
      gate(request, deps, label.teamId, 'write');
      if (input.groupId) gate(request, deps, groups().get(input.groupId).teamId, 'write');
      return reply.send(deps.service().update(id, input));
    } catch (error) {
      return fail(reply, error);
    }
  });

  app.post('/api/labels/:id/merge', async (request, reply) => {
    try {
      const id = IdSchema.parse((request.params as { id?: string }).id);
      const { targetId } = MergeLabelSchema.parse(request.body);
      gate(request, deps, deps.service().get(id).teamId, 'write');
      gate(request, deps, deps.service().get(targetId).teamId, 'write');
      return reply.send(deps.service().merge(id, targetId));
    } catch (error) {
      return fail(reply, error);
    }
  });

  app.delete('/api/labels/:id', async (request, reply) => {
    try {
      const id = IdSchema.parse((request.params as { id?: string }).id);
      gate(request, deps, deps.service().get(id).teamId, 'write');
      deps.service().remove(id);
      return reply.status(204).send();
    } catch (error) {
      return fail(reply, error);
    }
  });

  app.get('/api/issues/:id/labels', async (request, reply) => {
    try {
      const id = IdSchema.parse((request.params as { id?: string }).id);
      gate(request, deps, deps.service().issueTeamId(id), 'read');
      return reply.send({ items: deps.service().issueLabels(id) });
    } catch (error) {
      return fail(reply, error);
    }
  });

  app.put('/api/issues/:id/labels', async (request, reply) => {
    try {
      const id = IdSchema.parse((request.params as { id?: string }).id);
      // 事项标签关联按事项实际团队使用 issue.write；标签/组配置才用 settings.update。
      gate(request, deps, deps.service().issueTeamId(id), 'issueWrite');
      const { labelIds } = SetIssueLabelsSchema.parse(request.body);
      return reply.send({ items: deps.service().setIssueLabels(id, labelIds) });
    } catch (error) {
      return fail(reply, error);
    }
  });
}
