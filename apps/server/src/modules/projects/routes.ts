import type { FastifyInstance, FastifyReply } from 'fastify';
import type { DbHandle } from '../../db/client.ts';
import { z } from 'zod';
import { appError } from '../../http/errors.ts';
import { can, isRole } from '../teams/roles.ts';
import {
  AddProjectMemberSchema,
  CreateMilestoneSchema,
  CreateProjectDependencySchema,
  CreateProjectSchema,
  CreateProjectUpdateSchema,
  EditProjectUpdateSchema,
  RevokeProjectUpdateSchema,
  ReplaceProjectMembersSchema,
  ReorderMilestonesSchema,
  UpdateMilestoneSchema,
  UpdateProjectLeadSchema,
  UpdateProjectMemberRoleSchema,
  UpdateProjectSchema,
} from './schemas.ts';
import { ProjectAgentError, type ProjectAgentService } from './agents.ts';
import { ProjectMemberError, ProjectMemberService } from './members.ts';
import { ProjectServiceError, type ProjectService } from './service.ts';
import {
  DEFAULT_PROGRESS_TIMEZONE,
  MAX_PROGRESS_DAYS,
  ProgressHistoryError,
  buildProgressHistory,
  isIsoDate,
} from './progress-history.ts';
import { ProjectLabelServiceError } from '../project-labels/schemas.ts';
import { ANONYMOUS_PROJECT_ACTOR } from '../project-labels/visibility.ts';
import { addProjectDependency, listProjectDependencies, removeProjectDependency } from './dependencies.ts';
import {
  CreateChecklistItemSchema,
  CreateResourceSchema,
  ReorderSchema,
  UpdateChecklistItemSchema,
  UpdateResourceSchema,
  createChecklistItem,
  createResource,
  deleteChecklistItem,
  deleteResource,
  listChecklistItems,
  listKbDocumentOptions,
  listResources,
  reorderChecklistItems,
  reorderResources,
  updateChecklistItem,
  updateResource,
} from './assets.ts';
import {
  actorTeamIds,
  canAccessProject,
  projectTeamIds,
  type ProjectActor,
} from './teams.ts';
import { listChanges } from '../changes/ledger.ts';

const IdSchema = z.string().trim().min(1).max(128);
/** TAN-11090：动态列表按 keyset 游标翻页，避免同日同名事件重复。 */
const ListUpdatesQuerySchema = z.object({
  limit: z.coerce.number().int().min(1).max(100).optional(),
  before: z.string().trim().min(1).max(256).optional(),
}).strict();
/** TAN-11017：删除也走乐观锁，避免协作者在过期视图上静默删掉别人的改动。 */
const VersionQuerySchema = z.object({ version: z.coerce.number().int().min(1) });

function fail(reply: FastifyReply, error: unknown): FastifyReply {
  if (error instanceof ProjectServiceError || error instanceof ProjectMemberError) {
    const status = error.code === 'NOT_FOUND' ? 404 : error.code === 'CONFLICT' ? 409 : 400;
    return reply.status(status).send({
      error: {
        code: error.code,
        message: error.message,
        ...(error.details ? { details: error.details } : {}),
      },
    });
  }
  if (error instanceof ProjectLabelServiceError) {
    const status =
      error.code === 'NOT_FOUND'
        ? 404
        : error.code === 'FORBIDDEN'
          ? 403
          : error.code === 'CONFLICT'
            ? 409
            : 400;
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

export interface ProjectRoutesDeps {
  service: () => ProjectService;
  sqlite?: () => DbHandle['sqlite'];
  agents?: () => ProjectAgentService;
  /** TAN-11014：项目人类成员服务；缺省用项目业务库构造。 */
  members?: () => ProjectMemberService;
  /** 团队鉴权：静态 token = admin；JWT 用户需属于项目归属团队之一。 */
  authorize?: (request: { headers: Record<string, unknown> }) => ProjectActor | null;
}

function notFound(what: string): ProjectServiceError {
  return new ProjectServiceError('NOT_FOUND', `不存在：${what}`);
}

/**
 * 项目与里程碑 CRUD 的团队隔离：admin 可见全部；普通用户必须属于项目归属团队之一。
 * 第三团队与非成员统一返回 404，不泄漏项目是否存在。
 */
function assertProjectAccess(
  sqlite: DbHandle['sqlite'],
  projectId: string,
  authorize: ProjectRoutesDeps['authorize'],
  request: { headers: Record<string, unknown> },
): void {
  if (!authorize) return;
  const exists = sqlite.prepare('SELECT id FROM projects WHERE id = ?').get(projectId);
  if (!exists) throw notFound(`项目：${projectId}`);
  const actor = authorize(request);
  if (!canAccessProject(sqlite, projectId, actor)) throw notFound(`项目：${projectId}`);
}

function assertMilestoneAccess(
  sqlite: DbHandle['sqlite'],
  milestoneId: string,
  authorize: ProjectRoutesDeps['authorize'],
  request: { headers: Record<string, unknown> },
): void {
  if (!authorize) return;
  const row = sqlite
    .prepare('SELECT project_id AS projectId FROM milestones WHERE id = ?')
    .get(milestoneId) as { projectId: string } | undefined;
  if (!row) throw notFound(`里程碑：${milestoneId}`);
  assertProjectAccess(sqlite, row.projectId, authorize, request);
}

function authorizedActor(
  authorize: ProjectRoutesDeps['authorize'],
  request: { headers: Record<string, unknown> },
): ProjectActor | null {
  return authorize?.(request) ?? null;
}

/**
 * 只读入口的 viewer：未解析出登录用户时显式匿名，不能把 null 当作受信任的内部 service 调用，
 * 否则项目 DTO 会绕过标签可见性规则返回团队私有标签。
 */
function requestViewer(
  authorize: ProjectRoutesDeps['authorize'],
  request: { headers: Record<string, unknown> },
): ProjectActor {
  return authorizedActor(authorize, request) ?? ANONYMOUS_PROJECT_ACTOR;
}

function agentFail(reply: FastifyReply, error: unknown): FastifyReply {
  if (error instanceof ProjectAgentError) {
    return reply.status(error.status).send({
      error: { code: error.code, message: error.message },
    });
  }
  return fail(reply, error);
}

export function registerProjectRoutes(app: FastifyInstance, deps: ProjectRoutesDeps): void {
  const agents = (): ProjectAgentService => {
    if (!deps.agents) throw new Error('project agents service 未注入');
    return deps.agents();
  };
  const members = (): ProjectMemberService =>
    deps.members?.() ?? new ProjectMemberService({ sqlite: accessSqlite() });
  const accessSqlite = (): DbHandle['sqlite'] => {
    if (deps.sqlite) return deps.sqlite();
    return agents().sqliteHandle;
  };
  const assertAccess = (projectId: string, request: { headers: Record<string, unknown> }): void => {
    assertProjectAccess(accessSqlite(), projectId, deps.authorize, request);
  };
  const assertTeamPermission = (actor: ProjectActor, teamIds: string[], permission: 'issue.write' | 'team.update'): void => {
    const roleForTeam = accessSqlite().prepare('SELECT role FROM memberships WHERE team_id = ? AND user_id = ?');
    for (const teamId of teamIds) {
      const row = roleForTeam.get(teamId, actor.actorId) as { role: unknown } | undefined;
      if (!row || !isRole(row.role) || !can(row.role, permission)) {
        throw appError('FORBIDDEN', '没有目标团队的项目操作权限');
      }
    }
  };

  /**
   * TAN-11018：日期调整要求 admin 或任一项目参与团队具备 team.update（与项目写入策略一致）。
   * 列表/详情一并返回该判定，前端据此隐藏无权限的编辑入口；写入时再次服务端校验。
   */
  const canEditProjectDates = (projectId: string, actor: ProjectActor | null): boolean => {
    if (!actor || actor.admin) return true;
    const roleForTeam = accessSqlite().prepare('SELECT role FROM memberships WHERE team_id = ? AND user_id = ?');
    return projectTeamIds(accessSqlite(), projectId).some((teamId) => {
      const row = roleForTeam.get(teamId, actor.actorId) as { role: unknown } | undefined;
      return Boolean(row && isRole(row.role) && can(row.role, 'team.update'));
    });
  };
  const withDatePermission = <T extends { id: string }>(project: T, actor: ProjectActor | null): T & { canEditDates: boolean } => ({
    ...project,
    canEditDates: canEditProjectDates(project.id, actor),
  });

  /** 成员/负责人写入：admin 或任一项目参与团队的 team.update 权限即可。 */
  const assertMemberWritePermission = (projectId: string, actor: ProjectActor): void => {
    if (actor.admin) return;
    const roleForTeam = accessSqlite().prepare('SELECT role FROM memberships WHERE team_id = ? AND user_id = ?');
    const allowed = projectTeamIds(accessSqlite(), projectId).some((teamId) => {
      const row = roleForTeam.get(teamId, actor.actorId) as { role: unknown } | undefined;
      return Boolean(row && isRole(row.role) && can(row.role, 'team.update'));
    });
    if (!allowed) throw appError('FORBIDDEN', '没有项目成员管理权限');
  };

  /** TAN-11020：发布更新属于 issue.write（普通成员），只读用户无权。 */
  const hasProjectPermission = (projectId: string, actor: ProjectActor, permission: 'issue.write' | 'team.update'): boolean => {
    if (actor.admin) return true;
    const roleForTeam = accessSqlite().prepare('SELECT role FROM memberships WHERE team_id = ? AND user_id = ?');
    return projectTeamIds(accessSqlite(), projectId).some((teamId) => {
      const row = roleForTeam.get(teamId, actor.actorId) as { role: unknown } | undefined;
      return Boolean(row && isRole(row.role) && can(row.role, permission));
    });
  };

  const assertUpdateWrite = (projectId: string, request: { headers: Record<string, unknown> }): ProjectActor => {
    assertAccess(projectId, request);
    const actor = authorizedActor(deps.authorize, request);
    if (!actor) throw appError('FORBIDDEN', '需要登录才能发布项目更新');
    if (!hasProjectPermission(projectId, actor, 'issue.write')) {
      throw appError('FORBIDDEN', '没有发布项目更新的权限');
    }
    return actor;
  };

  /** 编辑/撤销自己的更新用 issue.write；改他人的更新需要 team.update。 */
  const assertUpdateManage = (
    projectId: string,
    updateId: string,
    request: { headers: Record<string, unknown> },
  ): ProjectActor => {
    const actor = assertUpdateWrite(projectId, request);
    const row = accessSqlite()
      .prepare('SELECT author_id AS authorId FROM project_updates WHERE id = ? AND project_id = ?')
      .get(updateId, projectId) as { authorId: string | null } | undefined;
    if (!row) throw notFound(`项目更新：${updateId}`);
    if (row.authorId !== actor.actorId && !hasProjectPermission(projectId, actor, 'team.update')) {
      throw appError('FORBIDDEN', '只能编辑或撤销自己发布的更新');
    }
    return actor;
  };

  const updateViewOptions = (projectId: string, request: { headers: Record<string, unknown> }) => {
    const actor = authorizedActor(deps.authorize, request);
    return {
      viewerId: actor?.actorId ?? null,
      canEdit: actor ? hasProjectPermission(projectId, actor, 'issue.write') : false,
      canEditAny: actor ? hasProjectPermission(projectId, actor, 'team.update') : false,
    };
  };

  app.get<{ Params: { id: string } }>('/api/projects/:id/agents', async (request, reply) => {
    try {
      const id = IdSchema.parse(request.params.id);
      if (deps.agents) assertProjectAccess(agents().sqliteHandle, id, deps.authorize, request);
      const project = deps.service().getProject(id, requestViewer(deps.authorize, request));
      return reply.send({
        items: agents().list(id),
        defaultAgentId: project.defaultAgentId,
        autoAssignNewIssues: project.autoAssignNewIssues,
      });
    } catch (error) {
      return agentFail(reply, error);
    }
  });

  const AgentsBody = z
    .object({
      defaultAgentId: z.string().trim().min(1).max(128).nullable(),
      autoAssignNewIssues: z.boolean(),
      agents: z
        .array(
          z.object({
            agentId: z.string().trim().min(1).max(128),
            role: z.enum(['lead', 'member']).optional(),
          }),
        )
        .max(50),
    })
    .strict();

  app.put<{ Params: { id: string } }>('/api/projects/:id/agents', async (request, reply) => {
    try {
      const id = IdSchema.parse(request.params.id);
      if (deps.agents) assertProjectAccess(agents().sqliteHandle, id, deps.authorize, request);
      const input = AgentsBody.parse(request.body);
      return reply.send(agents().set(id, input));
    } catch (error) {
      return agentFail(reply, error);
    }
  });

  app.get<{ Params: { id: string }; Querystring: { limit?: string } }>(
    '/api/projects/:id/agents/preview',
    async (request, reply) => {
      try {
        const id = IdSchema.parse(request.params.id);
      if (deps.agents) assertProjectAccess(agents().sqliteHandle, id, deps.authorize, request);
        const limit = Number.parseInt(request.query.limit ?? '50', 10) || 50;
        return reply.send(agents().preview(id, limit));
      } catch (error) {
        return agentFail(reply, error);
      }
    },
  );

  app.post<{ Params: { id: string } }>('/api/projects/:id/agents/assign', async (request, reply) => {
    try {
      const id = IdSchema.parse(request.params.id);
      if (deps.agents) assertProjectAccess(agents().sqliteHandle, id, deps.authorize, request);
      const headerType = request.headers['x-daex-actor-type'];
      const headerId = request.headers['x-daex-actor-id'];
      const actor = {
        type: typeof headerType === 'string' ? headerType : 'user',
        id: typeof headerId === 'string' ? headerId : 'local-user',
      };
      return reply.send(agents().assign(id, actor));
    } catch (error) {
      return agentFail(reply, error);
    }
  });
  // TAN-11014：人类项目成员与 Agent 成员池分开管理，候选来自项目参与团队。
  app.get<{ Params: { id: string } }>('/api/projects/:id/members', async (request, reply) => {
    try {
      const id = IdSchema.parse(request.params.id);
      assertAccess(id, request);
      return reply.send(members().list(id));
    } catch (error) {
      return fail(reply, error);
    }
  });

  app.put<{ Params: { id: string } }>('/api/projects/:id/members', async (request, reply) => {
    try {
      const id = IdSchema.parse(request.params.id);
      assertAccess(id, request);
      const actor = authorizedActor(deps.authorize, request);
      if (actor) assertMemberWritePermission(id, actor);
      const input = ReplaceProjectMembersSchema.parse(request.body);
      return reply.send(
        members().replace(id, input, {
          allowAnyUser: actor?.admin === true,
          actorId: actor?.actorId,
        }),
      );
    } catch (error) {
      return fail(reply, error);
    }
  });

  app.post<{ Params: { id: string } }>('/api/projects/:id/members', async (request, reply) => {
    try {
      const id = IdSchema.parse(request.params.id);
      assertAccess(id, request);
      const actor = authorizedActor(deps.authorize, request);
      if (actor) assertMemberWritePermission(id, actor);
      const input = AddProjectMemberSchema.parse(request.body);
      return reply
        .status(201)
        .send(
          members().add(
            id,
            input.userId,
            actor?.admin === true,
            input.role,
            actor?.actorId,
          ),
        );
    } catch (error) {
      return fail(reply, error);
    }
  });

  app.patch<{ Params: { id: string; userId: string } }>(
    '/api/projects/:id/members/:userId',
    async (request, reply) => {
      try {
        const id = IdSchema.parse(request.params.id);
        const userId = IdSchema.parse(request.params.userId);
        assertAccess(id, request);
        const actor = authorizedActor(deps.authorize, request);
        if (actor) assertMemberWritePermission(id, actor);
        const input = UpdateProjectMemberRoleSchema.parse(request.body);
        return reply.send(
          members().setRole(id, userId, input.role, {
            version: input.version,
            actorId: actor?.actorId,
          }),
        );
      } catch (error) {
        return fail(reply, error);
      }
    },
  );

  app.delete<{ Params: { id: string; userId: string } }>(
    '/api/projects/:id/members/:userId',
    async (request, reply) => {
      try {
        const id = IdSchema.parse(request.params.id);
        const userId = IdSchema.parse(request.params.userId);
        assertAccess(id, request);
        const actor = authorizedActor(deps.authorize, request);
        if (actor) assertMemberWritePermission(id, actor);
        return reply.send(members().remove(id, userId, actor?.actorId));
      } catch (error) {
        return fail(reply, error);
      }
    },
  );

  app.patch<{ Params: { id: string } }>('/api/projects/:id/lead', async (request, reply) => {
    try {
      const id = IdSchema.parse(request.params.id);
      assertAccess(id, request);
      const actor = authorizedActor(deps.authorize, request);
      if (actor) assertMemberWritePermission(id, actor);
      const input = UpdateProjectLeadSchema.parse(request.body);
      return reply.send(members().setLead(id, input.leadId, actor?.admin === true, actor?.actorId));
    } catch (error) {
      return fail(reply, error);
    }
  });

  app.get<{
    Querystring: {
      teamId?: string; q?: string; limit?: string;
      labelIds?: string; labelId?: string; archived?: string;
    };
  }>(
    '/api/projects',
    async (request, reply) => {
      try {
        const actor = authorizedActor(deps.authorize, request);
        // 团队归属筛选只对已登录用户生效；未登录请求仍保留工作区列表，但用显式匿名身份
        // 过滤返回的标签和按标签筛选的结果。
        let teamIds: string[] | undefined;
        if (actor && !actor.admin) {
          teamIds = actorTeamIds(actor);
          if (teamIds.length === 0) return reply.send([]);
          const requested = request.query.teamId?.trim();
          if (requested && !teamIds.includes(requested)) throw notFound(`团队：${requested}`);
        }
        const labelIds = [
          ...(request.query.labelIds ?? '').split(','),
          ...(request.query.labelId ? [request.query.labelId] : []),
        ].map((value) => value.trim()).filter(Boolean);
        const limit = Number.parseInt(request.query.limit ?? '', 10);
        const projects = deps.service().listProjects({
          teamId: request.query.teamId?.trim(),
          teamIds,
          labelIds,
          archived: request.query.archived === 'true',
          q: request.query.q,
          ...(Number.isFinite(limit) ? { limit } : {}),
        }, requestViewer(deps.authorize, request));
        return reply.send(projects.map((project) => withDatePermission(project, actor)));
      } catch (error) {
        return fail(reply, error);
      }
    },
  );

  app.post('/api/projects', async (request, reply) => {
    try {
      let input = CreateProjectSchema.parse(request.body);
      const actor = authorizedActor(deps.authorize, request);
      if (actor && !actor.admin) {
        const allowed = actorTeamIds(actor);
        const requested = input.teamIds ?? (input.teamId ? [input.teamId] : []);
        const unauthorized = requested.filter((teamId) => !allowed.includes(teamId));
        if (unauthorized.length > 0) {
          throw new ProjectServiceError('VALIDATION', `无权将项目归属到团队：${unauthorized.join(', ')}`);
        }
        // 未显式指定团队时，新项目默认归属当前用户的团队（工作区级 admin 可不填）。
        if (requested.length === 0 && allowed.length > 0) input = { ...input, teamId: allowed[0] };
        assertTeamPermission(actor, input.teamIds ?? (input.teamId ? [input.teamId] : []), 'issue.write');
      }
      // 标签归属与写权限由共用的 setProjectLabelLinks 统一校验。
      return reply.status(201).send(deps.service().createProject(input, actor));
    } catch (error) {
      return fail(reply, error);
    }
  });

  app.get<{ Params: { id: string } }>('/api/projects/:id', async (request, reply) => {
    try {
      const id = IdSchema.parse(request.params.id);
      assertAccess(id, request);
      const actor = authorizedActor(deps.authorize, request);
      const project = deps.service().getProject(id, requestViewer(deps.authorize, request));
      return reply.send(withDatePermission(project, actor));
    } catch (error) {
      return fail(reply, error);
    }
  });

  /**
   * TAN-11092：有界历史进度序列。日期为查询时区的本地日历日，时区默认 Asia/Shanghai。
   * 只返回真实测量点；coverageStart 之前不补值，无历史返回空数组。
   */
  app.get<{
    Params: { id: string };
    Querystring: { from?: string; to?: string; timezone?: string; milestoneId?: string; groupBy?: string };
  }>('/api/projects/:id/progress-history', async (request, reply) => {
    try {
      const id = IdSchema.parse(request.params.id);
      assertAccess(id, request);
      const query = z.object({
        from: z.string().refine(isIsoDate, 'from 必须是 YYYY-MM-DD'),
        to: z.string().refine(isIsoDate, 'to 必须是 YYYY-MM-DD'),
        timezone: z.string().optional(),
        milestoneId: z.string().min(1).optional(),
        groupBy: z.enum(['milestone']).optional(),
      }).strict().parse(request.query);
      const start = Date.parse(`${query.from}T00:00:00Z`);
      const end = Date.parse(`${query.to}T00:00:00Z`);
      if (end < start) throw new ProgressHistoryError('VALIDATION', 'from 不能晚于 to');
      if ((end - start) / 86_400_000 + 1 > MAX_PROGRESS_DAYS) {
        throw new ProgressHistoryError('VALIDATION', `日期范围不能超过 ${MAX_PROGRESS_DAYS} 天`);
      }
      return reply.send(buildProgressHistory(accessSqlite(), {
        projectId: id,
        from: query.from,
        to: query.to,
        timezone: query.timezone ?? DEFAULT_PROGRESS_TIMEZONE,
        milestoneId: query.milestoneId,
        groupBy: query.groupBy,
        viewer: requestViewer(deps.authorize, request),
      }));
    } catch (error) {
      if (error instanceof ProgressHistoryError) {
        return reply.status(error.code === 'NOT_FOUND' ? 404 : 400).send({
          error: { code: error.code, message: error.message },
        });
      }
      return fail(reply, error);
    }
  });

  app.patch<{ Params: { id: string } }>('/api/projects/:id', async (request, reply) => {
    try {
      const id = IdSchema.parse(request.params.id);
      assertAccess(id, request);
      const input = UpdateProjectSchema.parse(request.body);
      const actor = authorizedActor(deps.authorize, request);
      const currentProject = deps.service().getProject(id);
      // AND-6：项目写入不再只靠“可见”放行；viewer 等只读角色必须被拒绝。
      if (actor && !actor.admin && !hasProjectPermission(id, actor, 'issue.write')) {
        throw appError('FORBIDDEN', '没有目标团队的项目操作权限');
      }
      if ((input.startAt !== undefined || input.targetAt !== undefined) && !canEditProjectDates(id, actor)) {
        throw appError('FORBIDDEN', '没有权限调整项目日期');
      }
      if (actor && !actor.admin && (input.teamId !== undefined || input.teamIds !== undefined)) {
        const allowed = actorTeamIds(actor);
        const requested = input.teamIds ?? (input.teamId ? [input.teamId] : []);
        const unauthorized = requested.filter((teamId) => !allowed.includes(teamId));
        if (unauthorized.length > 0) {
          throw new ProjectServiceError('VALIDATION', `无权将项目归属到团队：${unauthorized.join(', ')}`);
        }
        if (currentProject.teamIds.some((teamId) => !allowed.includes(teamId))) {
          throw new ProjectServiceError('VALIDATION', '无权修改包含非成员团队的项目归属');
        }
        assertTeamPermission(actor, [...new Set([...currentProject.teamIds, ...requested])], 'team.update');
      }
      // 标签权限由 setProjectLabelLinks 校验；归档仍要求对所有项目团队有写权限。
      if (actor && !actor.admin && input.archived !== undefined) {
        assertTeamPermission(actor, currentProject.teamIds, 'issue.write');
      }
      return deps.service().updateProject(id, input, actor);
    } catch (error) {
      return fail(reply, error);
    }
  });

  // TAN-11016：项目依赖。删除/新增均要求当前项目归属团队具备 issue.write。
  const assertDependencyWrite = (projectId: string, request: { headers: Record<string, unknown> }): void => {
    const actor = authorizedActor(deps.authorize, request);
    if (actor && !actor.admin) {
      assertTeamPermission(actor, projectTeamIds(accessSqlite(), projectId), 'issue.write');
    }
  };

  app.get<{ Params: { id: string } }>('/api/projects/:id/dependencies', async (request, reply) => {
    try {
      const id = IdSchema.parse(request.params.id);
      assertAccess(id, request);
      return reply.send(listProjectDependencies(accessSqlite(), id, authorizedActor(deps.authorize, request)));
    } catch (error) {
      return fail(reply, error);
    }
  });

  app.post<{ Params: { id: string } }>('/api/projects/:id/dependencies', async (request, reply) => {
    try {
      const id = IdSchema.parse(request.params.id);
      assertAccess(id, request);
      const input = CreateProjectDependencySchema.parse(request.body);
      assertDependencyWrite(id, request);
      const actor = authorizedActor(deps.authorize, request);
      return reply.status(201).send(addProjectDependency(accessSqlite(), id, input, actor));
    } catch (error) {
      return fail(reply, error);
    }
  });

  app.delete<{ Params: { id: string; relationId: string } }>(
    '/api/projects/:id/dependencies/:relationId',
    async (request, reply) => {
      try {
        const id = IdSchema.parse(request.params.id);
        const relationId = IdSchema.parse(request.params.relationId);
        assertAccess(id, request);
        assertDependencyWrite(id, request);
        removeProjectDependency(accessSqlite(), id, relationId, authorizedActor(deps.authorize, request));
        return reply.status(204).send();
      } catch (error) {
        return fail(reply, error);
      }
    },
  );

  app.get<{ Params: { id: string }; Querystring: { limit?: string; before?: string } }>(
    '/api/projects/:id/updates',
    async (request, reply) => {
      try {
        const id = IdSchema.parse(request.params.id);
        assertAccess(id, request);
        const query = ListUpdatesQuerySchema.parse(request.query ?? {});
        return reply.send(deps.service().listUpdatesPage(
          id,
          { ...updateViewOptions(id, request), viewer: authorizedActor(deps.authorize, request) },
          { limit: query.limit, before: query.before ?? null },
        ));
      } catch (error) {
        return fail(reply, error);
      }
    },
  );

  app.post<{ Params: { id: string } }>('/api/projects/:id/updates', async (request, reply) => {
    try {
      const id = IdSchema.parse(request.params.id);
      const actor = assertUpdateWrite(id, request);
      const input = CreateProjectUpdateSchema.parse(request.body ?? {});
      return reply.status(201).send(deps.service().createUpdate(id, input, actor));
    } catch (error) {
      return fail(reply, error);
    }
  });

  /** TAN-11020：编辑不覆盖历史，追加 update_edited 事件并同步项目健康度。 */
  app.patch<{ Params: { id: string; updateId: string } }>(
    '/api/projects/:id/updates/:updateId',
    async (request, reply) => {
      try {
        const id = IdSchema.parse(request.params.id);
        const updateId = IdSchema.parse(request.params.updateId);
        const actor = assertUpdateManage(id, updateId, request);
        const input = EditProjectUpdateSchema.parse(request.body ?? {});
        return reply.send(deps.service().editUpdate(id, updateId, input, actor));
      } catch (error) {
        return fail(reply, error);
      }
    },
  );

  /** TAN-11020：撤销追加事件，原更新与历史保留，健康度回退到最近有效更新。 */
  app.post<{ Params: { id: string; updateId: string } }>(
    '/api/projects/:id/updates/:updateId/revoke',
    async (request, reply) => {
      try {
        const id = IdSchema.parse(request.params.id);
        const updateId = IdSchema.parse(request.params.updateId);
        const actor = assertUpdateManage(id, updateId, request);
        const input = RevokeProjectUpdateSchema.parse(request.body ?? {});
        return reply.send(deps.service().revokeUpdate(id, updateId, input, actor));
      } catch (error) {
        return fail(reply, error);
      }
    },
  );

  /**
   * TAN-11017：项目概览清单项与资源。
   * 读：项目可见即可；写：与项目动态一致，要求 issue.write（member 及以上，viewer 拒绝）。
   * 清单项与正式事项分离：这里不写 issues 表，也不分配 DCL 编号。
   */
  const assertAssetWrite = (
    projectId: string,
    request: { headers: Record<string, unknown> },
  ): ProjectActor | null => {
    assertAccess(projectId, request);
    const actor = authorizedActor(deps.authorize, request);
    if (actor && !hasProjectPermission(projectId, actor, 'issue.write')) {
      throw appError('FORBIDDEN', '没有项目清单与资源的操作权限');
    }
    return actor;
  };
  const assetActorId = (request: { headers: Record<string, unknown> }): string | null =>
    authorizedActor(deps.authorize, request)?.actorId ?? null;

  app.get<{ Params: { id: string } }>('/api/projects/:id/checklist', async (request, reply) => {
    try {
      const id = IdSchema.parse(request.params.id);
      assertAccess(id, request);
      const actor = authorizedActor(deps.authorize, request);
      return reply.send({
        items: listChecklistItems(accessSqlite(), id),
        canWrite: actor ? hasProjectPermission(id, actor, 'issue.write') : true,
      });
    } catch (error) {
      return fail(reply, error);
    }
  });

  app.post<{ Params: { id: string } }>('/api/projects/:id/checklist', async (request, reply) => {
    try {
      const id = IdSchema.parse(request.params.id);
      assertAssetWrite(id, request);
      const input = CreateChecklistItemSchema.parse(request.body ?? {});
      return reply.status(201).send(createChecklistItem(accessSqlite(), id, input, assetActorId(request)));
    } catch (error) {
      return fail(reply, error);
    }
  });

  app.put<{ Params: { id: string } }>('/api/projects/:id/checklist/order', async (request, reply) => {
    try {
      const id = IdSchema.parse(request.params.id);
      assertAssetWrite(id, request);
      const input = ReorderSchema.parse(request.body ?? {});
      return reply.send({ items: reorderChecklistItems(accessSqlite(), id, input) });
    } catch (error) {
      return fail(reply, error);
    }
  });

  app.patch<{ Params: { id: string; itemId: string } }>(
    '/api/projects/:id/checklist/:itemId',
    async (request, reply) => {
      try {
        const id = IdSchema.parse(request.params.id);
        const itemId = IdSchema.parse(request.params.itemId);
        assertAssetWrite(id, request);
        const input = UpdateChecklistItemSchema.parse(request.body ?? {});
        return reply.send(updateChecklistItem(accessSqlite(), id, itemId, input));
      } catch (error) {
        return fail(reply, error);
      }
    },
  );

  app.delete<{ Params: { id: string; itemId: string } }>(
    '/api/projects/:id/checklist/:itemId',
    async (request, reply) => {
      try {
        const id = IdSchema.parse(request.params.id);
        const itemId = IdSchema.parse(request.params.itemId);
        assertAssetWrite(id, request);
        const { version } = VersionQuerySchema.parse(request.query ?? {});
        deleteChecklistItem(accessSqlite(), id, itemId, version);
        return reply.status(204).send();
      } catch (error) {
        return fail(reply, error);
      }
    },
  );

  app.get<{ Params: { id: string } }>('/api/projects/:id/resources', async (request, reply) => {
    try {
      const id = IdSchema.parse(request.params.id);
      assertAccess(id, request);
      const actor = authorizedActor(deps.authorize, request);
      return reply.send({
        items: listResources(accessSqlite(), id),
        canWrite: actor ? hasProjectPermission(id, actor, 'issue.write') : true,
      });
    } catch (error) {
      return fail(reply, error);
    }
  });

  /** 关联 Daxe 知识库已有文档：只列文档元数据（id/title/源路径），不拷贝正文。 */
  app.get<{ Params: { id: string } }>('/api/projects/:id/resources/kb-documents', async (request, reply) => {
    try {
      const id = IdSchema.parse(request.params.id);
      assertAccess(id, request);
      const headerTeam = request.headers['x-daex-team-id'] ?? request.headers['x-daex-team'];
      const teamId = typeof headerTeam === 'string' && headerTeam.trim() ? headerTeam.trim() : null;
      return reply.send({ items: listKbDocumentOptions(accessSqlite(), teamId) });
    } catch (error) {
      return fail(reply, error);
    }
  });

  app.post<{ Params: { id: string } }>('/api/projects/:id/resources', async (request, reply) => {
    try {
      const id = IdSchema.parse(request.params.id);
      assertAssetWrite(id, request);
      const input = CreateResourceSchema.parse(request.body ?? {});
      return reply.status(201).send(createResource(accessSqlite(), id, input, assetActorId(request)));
    } catch (error) {
      return fail(reply, error);
    }
  });

  app.put<{ Params: { id: string } }>('/api/projects/:id/resources/order', async (request, reply) => {
    try {
      const id = IdSchema.parse(request.params.id);
      assertAssetWrite(id, request);
      const input = ReorderSchema.parse(request.body ?? {});
      return reply.send({ items: reorderResources(accessSqlite(), id, input) });
    } catch (error) {
      return fail(reply, error);
    }
  });

  app.patch<{ Params: { id: string; resourceId: string } }>(
    '/api/projects/:id/resources/:resourceId',
    async (request, reply) => {
      try {
        const id = IdSchema.parse(request.params.id);
        const resourceId = IdSchema.parse(request.params.resourceId);
        assertAssetWrite(id, request);
        const input = UpdateResourceSchema.parse(request.body ?? {});
        return reply.send(updateResource(accessSqlite(), id, resourceId, input));
      } catch (error) {
        return fail(reply, error);
      }
    },
  );

  /** 只移除项目侧关联行，知识库源文档不受影响。 */
  app.delete<{ Params: { id: string; resourceId: string } }>(
    '/api/projects/:id/resources/:resourceId',
    async (request, reply) => {
      try {
        const id = IdSchema.parse(request.params.id);
        const resourceId = IdSchema.parse(request.params.resourceId);
        assertAssetWrite(id, request);
        const { version } = VersionQuerySchema.parse(request.query ?? {});
        deleteResource(accessSqlite(), id, resourceId, version);
        return reply.status(204).send();
      } catch (error) {
        return fail(reply, error);
      }
    },
  );

  app.delete<{ Params: { id: string } }>('/api/projects/:id', async (request, reply) => {
    try {
      const id = IdSchema.parse(request.params.id);
      assertAccess(id, request);
      const actor = authorizedActor(deps.authorize, request);
      if (actor && !actor.admin) {
        assertTeamPermission(actor, projectTeamIds(accessSqlite(), id), 'issue.write');
      }
      deps.service().deleteProject(id, actor?.actorId);
      return reply.status(204).send();
    } catch (error) {
      return fail(reply, error);
    }
  });

  /** AND-6：项目变更账本（新的在前），供两端增量同步和冲突排查。 */
  app.get<{
    Params: { id: string };
    Querystring: { limit?: string; before?: string; entityType?: string };
  }>('/api/projects/:id/changes', async (request, reply) => {
    try {
      const id = IdSchema.parse(request.params.id);
      assertAccess(id, request);
      const query = z
        .object({
          limit: z.coerce.number().int().min(1).max(500).optional(),
          before: z.string().trim().min(1).max(128).optional(),
          entityType: z.string().trim().min(1).max(64).optional(),
        })
        .strict()
        .parse(request.query);
      return reply.send({
        items: listChanges(accessSqlite(), {
          projectId: id,
          limit: query.limit,
          before: query.before,
          entityType: query.entityType,
        }),
      });
    } catch (error) {
      return fail(reply, error);
    }
  });

  app.get<{ Params: { id: string }; Querystring: { state?: string } }>(
    '/api/projects/:id/issues',
    async (request, reply) => {
      try {
        const id = IdSchema.parse(request.params.id);
        assertAccess(id, request);
        return deps.service().projectIssues(id, request.query.state, requestViewer(deps.authorize, request));
      } catch (error) {
        return fail(reply, error);
      }
    },
  );

  app.post<{ Params: { id: string } }>(
    '/api/projects/:id/milestones',
    async (request, reply) => {
      try {
        const id = IdSchema.parse(request.params.id);
        assertAccess(id, request);
        const actor = authorizedActor(deps.authorize, request);
        if (actor && !actor.admin) {
          assertTeamPermission(actor, projectTeamIds(accessSqlite(), id), 'issue.write');
        }
        const input = CreateMilestoneSchema.parse(request.body);
        return reply.status(201).send(deps.service().createMilestone(id, input, actor?.actorId));
      } catch (error) {
        return fail(reply, error);
      }
    },
  );

  app.put<{ Params: { id: string } }>(
    '/api/projects/:id/milestones/order',
    async (request, reply) => {
      try {
        const id = IdSchema.parse(request.params.id);
        assertAccess(id, request);
        const actor = authorizedActor(deps.authorize, request);
        if (actor && !actor.admin) {
          assertTeamPermission(actor, projectTeamIds(accessSqlite(), id), 'issue.write');
        }
        const input = ReorderMilestonesSchema.parse(request.body);
        return reply.send({ items: deps.service().reorderMilestones(id, input, actor?.actorId) });
      } catch (error) {
        return fail(reply, error);
      }
    },
  );

  app.patch<{ Params: { id: string } }>('/api/milestones/:id', async (request, reply) => {
    try {
        const id = IdSchema.parse(request.params.id);
        assertMilestoneAccess(accessSqlite(), id, deps.authorize, request);
        const actor = authorizedActor(deps.authorize, request);
        if (actor && !actor.admin) {
          const row = accessSqlite()
            .prepare('SELECT project_id AS projectId FROM milestones WHERE id = ?')
            .get(id) as { projectId: string } | undefined;
          if (row) assertTeamPermission(actor, projectTeamIds(accessSqlite(), row.projectId), 'issue.write');
        }
        const input = UpdateMilestoneSchema.parse(request.body);
        return deps.service().updateMilestone(id, input, actor?.actorId);
    } catch (error) {
      return fail(reply, error);
    }
  });

  app.delete<{ Params: { id: string } }>('/api/milestones/:id', async (request, reply) => {
    try {
      const id = IdSchema.parse(request.params.id);
      assertMilestoneAccess(accessSqlite(), id, deps.authorize, request);
      const actor = authorizedActor(deps.authorize, request);
      if (actor && !actor.admin) {
        const row = accessSqlite()
          .prepare('SELECT project_id AS projectId FROM milestones WHERE id = ?')
          .get(id) as { projectId: string } | undefined;
        if (row) assertTeamPermission(actor, projectTeamIds(accessSqlite(), row.projectId), 'issue.write');
      }
      deps.service().deleteMilestone(id, actor?.actorId);
      return reply.status(204).send();
    } catch (error) {
      return fail(reply, error);
    }
  });
}
