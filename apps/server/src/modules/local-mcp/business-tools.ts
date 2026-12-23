/**
 * TAN-10999：官方 MCP 的核心业务工具。
 *
 * 只调用现有业务 service，不另造数据源。对外统一使用稳定标识（团队 key、
 * 事项 identifier、项目 slug）与统一错误结构 { code, message, details }；
 * 外部标识在这里解析为内部 ID，跨团队引用与版本冲突有明确错误。
 */
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import type { PatrolService } from '../automation-patrol/service.ts';
import type { RunService } from '../runs/service.ts';
import { RUN_STATES } from '../runs/schemas.ts';
import { readRemoteLoad, remoteTurn } from '../chat/remote-load.ts';
import { patrolQuestion, questionBlocker } from '../chat/remote-questions.ts';
import { stopRemoteChat } from '../chat/remote-chat.ts';
import { Settings as PatrolSettingsSchema, type Settings as PatrolSettings } from '../automation-patrol/contracts.ts';
import { blockerView } from '../automation-patrol/blocker-attribution.ts';
import type { DbHandle } from '../../db/client.ts';
import { resolveTeamReference } from '../teams/reference.ts';
import { appError, AppError } from '../../http/errors.ts';
import { authorize, resolveRole, type ResourceAction, type ResourceType } from '../authz/policy.ts';
import { can } from '../teams/roles.ts';
import { IssueQueryService } from '../issues/queries.ts';
import {
  CreateIssueSchema,
  IssueStateKeySchema,
  ListIssuesQuerySchema,
  UpdateIssueSchema,
} from '../issues/schemas.ts';
import { IssueService } from '../issues/service.ts';
import { LabelService } from '../labels/service.ts';
import { CreateLabelSchema, ListLabelsQuerySchema, UpdateLabelSchema } from '../labels/schemas.ts';
import { canWorkerDelegate, type McpIdentity } from '../mcp-auth/service.ts';
import {
  CreateMilestoneSchema,
  CreateProjectSchema,
  UpdateMilestoneSchema,
  UpdateProjectSchema,
} from '../projects/schemas.ts';
import { ProjectService } from '../projects/service.ts';
import { CycleService } from '../cycles/service.ts';
import { TeamsService } from '../teams/service.ts';
import { agentModelsInput, agentSessionsInput, dispatchIssueInput, readAgentSessionInput, registerAgentModelsInput, type McpDelegation } from './delegation.ts';

const Id = z.string().trim().min(1).max(128);
const TeamRef = z.string().trim().min(1).max(128);

function remoteTurnStatus(handle: DbHandle, session?: { id: string; agentId: string }) {
  if (!session) return null;
  const row = remoteTurn(handle, session.agentId, session.id, Date.now());
  return row ? { turnId: row.id, status: row.status, updatedAt: row.updatedAt, offline: row.offline, reason: row.reason } : null;
}

/**
 * 工具执行守卫：由 local-mcp 路由注入，先做作用域/团队/角色门禁再执行。
 * recheck 在幂等回放命中时调用，用当前凭据/资源状态重做一次资源级授权。
 */
export type BusinessToolGuard = (
  name: string,
  args: Record<string, unknown>,
  run: () => Promise<unknown>,
  recheck?: () => void,
) => Promise<unknown>;

/** run 的 dry-run：只做参数解析与外部 ID 解析后的资源级授权，不写库。 */
type RunFn<T> = (input: T, handle: DbHandle, identity: McpIdentity, dryRun: boolean) => Promise<unknown> | unknown;

export interface BusinessToolDeps {
  db: () => DbHandle;
  identity: () => McpIdentity;
  guard: BusinessToolGuard;
  delegation?: () => McpDelegation;
  runs?: () => Pick<RunService, 'cancel'>;
  patrol?: () => Pick<
    PatrolService,
    'config' | 'queueResolution' | 'scopeIssues' | 'tasksForPatrol' | 'createPatrol' | 'updateCapacity' | 'setEnabled' | 'notify'
    | 'resolvePatrol' | 'renamePatrol' | 'setArchived' | 'tick' | 'runBlockerAction' | 'cancelExecution' | 'cancelRecovery'
    | 'capacityViews' | 'lineHealth' | 'queue' | 'runningIssues' | 'isProcessing' | 'isVerifying'
  >;
}

interface ToolTextResult {
  [key: string]: unknown;
  content: Array<{ type: 'text'; text: string }>;
  structuredContent?: Record<string, unknown>;
  isError?: boolean;
}

/** 业务 service 抛的是各自的错误类；统一转成 AppError 以复用 MCP 结构化错误出口。 */
function fromService<T>(run: () => T): T {
  try {
    return run();
  } catch (error) {
    if (error instanceof AppError) throw error;
    const code = (error as { code?: unknown })?.code;
    const message = error instanceof Error ? error.message : String(error);
    const details = (error as { details?: unknown })?.details;
    if (code === 'CONFLICT' || code === 'NOT_FOUND' || code === 'VALIDATION_ERROR') {
      throw appError(code, message, details);
    }
    throw error;
  }
}

/** 团队外部 ID（uuid 或 key）→ 内部 id，并检查凭据团队范围。 */
export function resolveTeam(handle: DbHandle, identity: McpIdentity, ref: string): string {
  return resolveTeamReference(handle, ref, identity.teamIds);
}

/** 未指定 teamId 时，凭据只授权一个团队则可推断，否则必须显式给出。 */
export function requireTeam(
  handle: DbHandle,
  identity: McpIdentity,
  input: { teamId?: string },
): string {
  if (input.teamId) return resolveTeam(handle, identity, input.teamId);
  if (identity.teamIds.length === 1) return identity.teamIds[0]!;
  throw appError('VALIDATION_ERROR', '该凭据可访问多个团队，请显式指定 teamId');
}

export interface IssueRow {
  id: string;
  identifier: string;
  teamId: string;
  projectId: string | null;
}

/** 事项外部 ID（uuid 或 DCL-12 形式 identifier）→ 内部行。 */
export function resolveIssue(handle: DbHandle, ref: string, teamId?: string): IssueRow {
  const row = handle.sqlite
    .prepare('SELECT id, identifier, team_id AS teamId, project_id AS projectId FROM issues WHERE id = ? OR identifier = ?')
    .get(ref, ref) as IssueRow | undefined;
  if (!row) throw appError('NOT_FOUND', `事项不存在：${ref}`);
  if (teamId && row.teamId !== teamId) {
    throw appError('NOT_FOUND', `事项 ${ref} 不属于团队 ${teamId}`);
  }
  return row;
}

interface ProjectRow {
  id: string;
  slug: string;
}

/** 项目外部 ID（uuid 或 slug）→ 内部行。 */
function resolveProject(handle: DbHandle, ref: string, teamId?: string): ProjectRow {
  const row = handle.sqlite
    .prepare('SELECT id, slug FROM projects WHERE id = ? OR slug = ?')
    .get(ref, ref) as ProjectRow | undefined;
  if (!row) throw appError('NOT_FOUND', `项目不存在：${ref}`);
  if (teamId) {
    const teams = handle.sqlite
      .prepare('SELECT team_id AS teamId FROM project_teams WHERE project_id = ?')
      .all(row.id) as Array<{ teamId: string }>;
    const ids = teams.map((entry) => entry.teamId);
    if (!ids.includes(teamId)) {
      const legacy = handle.sqlite
        .prepare('SELECT team_id AS teamId FROM projects WHERE id = ?')
        .get(row.id) as { teamId: string | null } | undefined;
      if (!legacy?.teamId || legacy.teamId !== teamId) {
        throw appError('NOT_FOUND', `项目 ${ref} 不属于团队 ${teamId}`);
      }
    }
  }
  return row;
}

/** 资源级权限复核：外部 ID 解析后必须用内部 ID 校验，避免绕过 authorizeTool。 */
export function assertResource(
  handle: DbHandle,
  identity: McpIdentity,
  input: { teamId?: string },
  resourceType: ResourceType,
  resourceId: string,
  action: ResourceAction,
  ownerTeamId?: string,
): string {
  const teamId = requireTeam(handle, identity, ownerTeamId ? { teamId: ownerTeamId } : input);
  const userId = identity.actingUserId ?? (identity.kind === 'user' ? identity.id : undefined);
  if (!userId) {
    if (!identity.teamIds.includes(teamId) || (ownerTeamId && ownerTeamId !== teamId)) {
      throw appError('NOT_FOUND', '资源不存在');
    }
    return teamId;
  }
  const result = authorize(handle, {
    userId,
    teamId,
    resourceType,
    resourceId,
    action,
  });
  if (!result.allowed) {
    throw appError(result.status === 404 ? 'NOT_FOUND' : 'FORBIDDEN', result.reason ?? '无权访问资源');
  }
  return teamId;
}

/**
 * 注册全部业务工具。返回工具名列表，便于测试与文档核对。
 */
export function registerBusinessTools(server: McpServer, deps: BusinessToolDeps): string[] {
  const names: string[] = [];

  const register = <T>(
    name: string,
    description: string,
    schema: z.ZodType<T>,
    annotations: { readOnlyHint: boolean; destructiveHint: boolean },
    run: RunFn<T>,
  ): void => {
    names.push(name);
    server.registerTool(name, {
      description,
      inputSchema: schema,
      annotations,
    }, async (rawArgs) => {
      // 回放前用「当前」凭据/资源状态重做资源级授权：dryRun 模式复用同一 run，
      // 解析外部 ID 并调用 assertResource，授权通过后立即返回，不触发任何写入。
      const recheck = (): void => {
        const parsed = schema.parse(rawArgs);
        fromService(() => run(parsed, deps.db(), deps.identity(), true));
      };
      const result = await deps.guard(name, rawArgs as Record<string, unknown>, async () => {
        const parsed = schema.parse(rawArgs);
        const handle = deps.db();
        const identity = deps.identity();
        return fromService(() => run(parsed, handle, identity, false));
      }, recheck);
      // 守卫返回的失败结果（isError）必须原样透出，不能再包一层成功响应。
      if (result && typeof result === 'object' && (result as { isError?: unknown }).isError === true) {
        return result as ToolTextResult;
      }
      const payload = (result ?? {}) as Record<string, unknown>;
      const response: ToolTextResult = {
        structuredContent: payload,
        content: [{ type: 'text' as const, text: JSON.stringify(payload, null, 2) }],
      };
      return response;
    });
  };

  // ---- 团队与成员 ----
  register(
    'list_teams',
    '列出当前身份可访问的团队（含团队 key 与角色）',
    z.strictObject({}),
    { readOnlyHint: true, destructiveHint: false },
    (_input, handle, identity) => {
      if (identity.kind === 'user') {
        return { items: new TeamsService(handle).listTeams(identity.id) };
      }
      const rows = handle.sqlite
        .prepare('SELECT id, name, key FROM teams WHERE id = ?')
        .all(identity.teamIds[0] ?? '') as Array<{ id: string; name: string; key: string }>;
      return { items: rows };
    },
  );

  register(
    'list_team_members',
    '列出团队成员与角色',
    z.strictObject({ teamId: TeamRef }),
    { readOnlyHint: true, destructiveHint: false },
    (input, handle, identity) => {
      const teamId = requireTeam(handle, identity, input);
      const rows = handle.sqlite
        .prepare(
          `SELECT m.user_id AS userId, u.name AS displayName, u.email AS email, m.role
             FROM memberships m JOIN users u ON u.id = m.user_id
            WHERE m.team_id = ? ORDER BY m.role, u.name`,
        )
        .all(teamId) as Array<Record<string, unknown>>;
      return { teamId, items: rows };
    },
  );

  // ---- 事项：搜索、读取、建改、关联 ----
  register(
    'search_issues',
    '按团队/状态/负责人分页搜索事项，返回 identifier 与游标',
    z.strictObject({
      teamId: TeamRef.optional(),
      state: IssueStateKeySchema.optional(),
      assigneeId: Id.optional(),
      limit: z.number().int().min(1).max(100).optional(),
      cursor: z.string().max(512).optional(),
    }),
    { readOnlyHint: true, destructiveHint: false },
    (input, handle, identity) => {
      const teamId = requireTeam(handle, identity, input);
      return new IssueQueryService(handle).list(
        ListIssuesQuerySchema.parse({ ...input, teamId }),
      );
    },
  );

  register(
    'get_issue',
    '按 id 或 identifier 读取事项详情',
    z.strictObject({ id: Id, teamId: TeamRef.optional() }),
    { readOnlyHint: true, destructiveHint: false },
    (input, handle, identity) => {
      const row = resolveIssue(handle, input.id);
      assertResource(handle, identity, input, 'issue', row.id, 'read', row.teamId);
      return new IssueService(handle).get(row.id);
    },
  );

  register(
    'create_issue',
    '按 get_daxe_mcp_guide 的规模与并行依赖规则创建事项，包含开发、测试、验收。可绑定项目、里程碑与标签，真实前置用 add_issue_relation 设置（重试幂等）',
    z.strictObject({
      teamId: TeamRef,
      title: z.string().trim().min(1).max(500),
      description: z.string().max(100_000).optional(),
      state: IssueStateKeySchema.optional(),
      priority: z.enum(['none', 'low', 'medium', 'high', 'urgent']).optional(),
      assigneeType: z.enum(['user', 'agent']).nullable().optional(),
      assigneeId: Id.nullable().optional(),
      projectId: Id.nullable().optional(),
      milestoneId: Id.nullable().optional(),
      labelIds: z.array(Id).max(50).optional(),
    }),
    { readOnlyHint: false, destructiveHint: false },
    (input, handle, identity, dryRun) => {
      const teamId = resolveTeam(handle, identity, input.teamId);
      const body: Record<string, unknown> = { ...input, teamId };
      if (input.projectId) {
        body['projectId'] = resolveProject(handle, input.projectId, teamId).id;
      }
      if (dryRun) return undefined;
      const created = new IssueService(handle).create(
        CreateIssueSchema.parse(body),
        { type: identity.kind, id: identity.id },
      );
      return { ...created, refs: { teamId, identifier: created.identifier } };
    },
  );

  register(
    'update_issue',
    '更新事项（version 乐观锁，可改项目/里程碑/负责人）',
    z.strictObject({
      id: Id,
      teamId: TeamRef.optional(),
      version: z.number().int().min(1),
      title: z.string().trim().min(1).max(500).optional(),
      description: z.string().max(100_000).nullable().optional(),
      state: IssueStateKeySchema.optional(),
      priority: z.enum(['none', 'low', 'medium', 'high', 'urgent']).optional(),
      assigneeType: z.enum(['user', 'agent']).nullable().optional(),
      assigneeId: Id.nullable().optional(),
      projectId: Id.nullable().optional(),
      milestoneId: Id.nullable().optional(),
    }),
    { readOnlyHint: false, destructiveHint: false },
    (input, handle, identity, dryRun) => {
      const row = resolveIssue(handle, input.id, input.teamId ? resolveTeam(handle, identity, input.teamId) : undefined);
      assertResource(handle, identity, input, 'issue', row.id, 'write', row.teamId);
      if (dryRun) return undefined;
      // eslint-disable-next-line @typescript-eslint/no-unused-vars -- id/teamId 只用于从 body 中剔除
      const { id: _id, teamId: _teamId, ...body } = input;
      return new IssueService(handle).update(
        row.id,
        UpdateIssueSchema.parse(body),
        { type: identity.kind, id: identity.id },
      );
    },
  );

  register(
    'set_issue_state',
    '只改事项状态（version 乐观锁）',
    z.strictObject({
      id: Id,
      teamId: TeamRef.optional(),
      state: IssueStateKeySchema,
      version: z.number().int().min(1),
    }),
    { readOnlyHint: false, destructiveHint: false },
    (input, handle, identity, dryRun) => {
      const row = resolveIssue(handle, input.id, input.teamId ? resolveTeam(handle, identity, input.teamId) : undefined);
      assertResource(handle, identity, input, 'issue', row.id, 'write', row.teamId);
      if (dryRun) return undefined;
      return new IssueService(handle).update(
        row.id,
        UpdateIssueSchema.parse({ version: input.version, state: input.state }),
        { type: identity.kind, id: identity.id },
      );
    },
  );

  // ---- 项目与里程碑 ----
  register(
    'list_projects',
    '列出可访问项目（含进度与里程碑数）',
    z.strictObject({ teamId: TeamRef.optional() }),
    { readOnlyHint: true, destructiveHint: false },
    (input, handle, identity) => {
      const teamId = requireTeam(handle, identity, input);
      const projects = new ProjectService(handle).listProjects(
        { teamId },
        { actorId: identity.id, teamIds: [...identity.teamIds], admin: false },
      );
      return { items: projects };
    },
  );

  register(
    'get_project',
    '按 id 或 slug 读取项目详情（含里程碑）',
    z.strictObject({ id: Id, teamId: TeamRef.optional() }),
    { readOnlyHint: true, destructiveHint: false },
    (input, handle, identity) => {
      const explicitTeam = input.teamId ? resolveTeam(handle, identity, input.teamId) : undefined;
      const row = resolveProject(handle, input.id, explicitTeam);
      assertResource(handle, identity, input, 'project', row.id, 'read', explicitTeam);
      return new ProjectService(handle).getProject(row.id, {
        actorId: identity.id,
        teamIds: [...identity.teamIds],
        admin: false,
      });
    },
  );

  register(
    'create_project',
    '创建项目并指定归属团队',
    z.strictObject({
      teamId: TeamRef,
      name: z.string().trim().min(1).max(120),
      slug: z.string().trim().min(1).max(120).regex(/^[a-z0-9][a-z0-9-]*$/),
      description: z.string().max(10_000).optional(),
      state: z.enum(['planned', 'in_progress', 'completed', 'canceled']).optional(),
      priority: z.enum(['none', 'low', 'medium', 'high', 'urgent']).optional(),
      targetAt: z.string().datetime({ offset: true }).optional(),
    }),
    { readOnlyHint: false, destructiveHint: false },
    (input, handle, identity, dryRun) => {
      const teamId = resolveTeam(handle, identity, input.teamId);
      if (dryRun) return undefined;
      const created = new ProjectService(handle).createProject(
        CreateProjectSchema.parse({ ...input, teamId, teamIds: [teamId] }),
        { actorId: identity.id, teamIds: [...identity.teamIds], admin: false },
      );
      return { ...created, refs: { teamId, slug: created.slug } };
    },
  );

  register(
    'update_project',
    '更新项目（version 乐观锁）',
    z.strictObject({
      id: Id,
      teamId: TeamRef.optional(),
      version: z.number().int().min(1),
      name: z.string().trim().min(1).max(120).optional(),
      description: z.string().max(10_000).nullable().optional(),
      state: z.enum(['planned', 'in_progress', 'completed', 'canceled']).optional(),
      targetAt: z.string().datetime({ offset: true }).nullable().optional(),
    }),
    { readOnlyHint: false, destructiveHint: false },
    (input, handle, identity, dryRun) => {
      const explicitTeam = input.teamId ? resolveTeam(handle, identity, input.teamId) : undefined;
      const row = resolveProject(handle, input.id, explicitTeam);
      assertResource(handle, identity, input, 'project', row.id, 'write', explicitTeam);
      if (dryRun) return undefined;
      // eslint-disable-next-line @typescript-eslint/no-unused-vars -- id/teamId 只用于从 body 中剔除
      const { id: _id, teamId: _teamId, ...body } = input;
      return new ProjectService(handle).updateProject(
        row.id,
        UpdateProjectSchema.parse(body),
        { actorId: identity.id, teamIds: [...identity.teamIds], admin: false },
      );
    },
  );

  register(
    'list_milestones',
    '列出项目下的里程碑与进度',
    z.strictObject({ projectId: Id, teamId: TeamRef.optional() }),
    { readOnlyHint: true, destructiveHint: false },
    (input, handle, identity) => {
      const explicitTeam = input.teamId ? resolveTeam(handle, identity, input.teamId) : undefined;
      const row = resolveProject(handle, input.projectId, explicitTeam);
      assertResource(handle, identity, input, 'project', row.id, 'read', explicitTeam);
      const project = new ProjectService(handle).getProject(row.id, {
        actorId: identity.id,
        teamIds: [...identity.teamIds],
        admin: false,
      });
      return { projectId: row.id, items: project.milestones ?? [] };
    },
  );

  register(
    'create_milestone',
    '在项目下创建里程碑',
    z.strictObject({
      projectId: Id,
      teamId: TeamRef.optional(),
      name: z.string().trim().min(1).max(120),
      description: z.string().max(10_000).nullable().optional(),
      targetAt: z.string().datetime({ offset: true }).nullable().optional(),
      state: z.enum(['open', 'done', 'canceled']).optional(),
      position: z.number().int().min(0).optional(),
    }),
    { readOnlyHint: false, destructiveHint: false },
    (input, handle, identity, dryRun) => {
      const explicitTeam = input.teamId ? resolveTeam(handle, identity, input.teamId) : undefined;
      const row = resolveProject(handle, input.projectId, explicitTeam);
      assertResource(handle, identity, input, 'project', row.id, 'write', explicitTeam);
      if (dryRun) return undefined;
      // eslint-disable-next-line @typescript-eslint/no-unused-vars -- projectId/teamId 只用于从 body 中剔除
      const { projectId: _projectId, teamId: _teamId, ...body } = input;
      return new ProjectService(handle).createMilestone(
        row.id,
        CreateMilestoneSchema.parse(body),
      );
    },
  );

  register(
    'update_milestone',
    '更新里程碑（version 乐观锁）',
    z.strictObject({
      id: Id,
      projectId: Id,
      teamId: TeamRef.optional(),
      version: z.number().int().min(1),
      name: z.string().trim().min(1).max(120).optional(),
      description: z.string().max(10_000).nullable().optional(),
      targetAt: z.string().datetime({ offset: true }).nullable().optional(),
      state: z.enum(['open', 'done', 'canceled']).optional(),
      position: z.number().int().min(0).optional(),
    }),
    { readOnlyHint: false, destructiveHint: false },
    (input, handle, identity, dryRun) => {
      const explicitTeam = input.teamId ? resolveTeam(handle, identity, input.teamId) : undefined;
      const project = resolveProject(handle, input.projectId, explicitTeam);
      assertResource(handle, identity, input, 'project', project.id, 'write', explicitTeam);
      const milestone = handle.sqlite
        .prepare('SELECT id, project_id AS projectId FROM milestones WHERE id = ?')
        .get(input.id) as { id: string; projectId: string } | undefined;
      if (!milestone || milestone.projectId !== project.id) {
        throw appError('NOT_FOUND', `里程碑不属于项目 ${input.projectId}`);
      }
      if (dryRun) return undefined;
      // eslint-disable-next-line @typescript-eslint/no-unused-vars -- id/projectId/teamId 只用于从 body 中剔除
      const { id: _id, projectId: _projectId, teamId: _teamId, ...body } = input;
      return new ProjectService(handle).updateMilestone(
        milestone.id,
        UpdateMilestoneSchema.parse(body),
      );
    },
  );

  // ---- 标签与评论 ----
  register(
    'list_labels',
    '按团队查询标签',
    z.strictObject({ teamId: TeamRef.optional(), query: z.string().trim().max(64).optional() }),
    { readOnlyHint: true, destructiveHint: false },
    (input, handle, identity) => {
      const teamId = requireTeam(handle, identity, input);
      return { items: new LabelService(handle).list(ListLabelsQuerySchema.parse({ ...input, teamId })) };
    },
  );

  register(
    'set_issue_labels',
    '整组设置事项标签（覆盖语义，标签须属于同一团队）',
    z.strictObject({ id: Id, teamId: TeamRef.optional(), labelIds: z.array(Id).max(50) }),
    { readOnlyHint: false, destructiveHint: false },
    (input, handle, identity, dryRun) => {
      const row = resolveIssue(handle, input.id, input.teamId ? resolveTeam(handle, identity, input.teamId) : undefined);
      assertResource(handle, identity, input, 'issue', row.id, 'write', row.teamId);
      for (const labelId of input.labelIds) {
        const label = handle.sqlite
          .prepare('SELECT team_id AS teamId FROM labels WHERE id = ?')
          .get(labelId) as { teamId: string | null } | undefined;
        if (!label) throw appError('NOT_FOUND', `标签不存在：${labelId}`);
        if (label.teamId && label.teamId !== row.teamId) {
          throw appError('VALIDATION_ERROR', `标签 ${labelId} 属于其它团队`);
        }
      }
      if (dryRun) return undefined;
      return new LabelService(handle).setIssueLabels(row.id, input.labelIds);
    },
  );

  register(
    'list_comments',
    '读取事项下的评论（按时间顺序）',
    z.strictObject({ issueId: Id, teamId: TeamRef.optional() }),
    { readOnlyHint: true, destructiveHint: false },
    (input, handle, identity) => {
      const row = resolveIssue(handle, input.issueId, input.teamId ? resolveTeam(handle, identity, input.teamId) : undefined);
      assertResource(handle, identity, input, 'issue', row.id, 'read', row.teamId);
      return { items: new IssueService(handle).listComments(row.id) };
    },
  );

  register(
    'add_comment',
    '在事项下新增评论',
    z.strictObject({ issueId: Id, teamId: TeamRef.optional(), body: z.string().trim().min(1).max(20_000) }),
    { readOnlyHint: false, destructiveHint: false },
    (input, handle, identity, dryRun) => {
      const row = resolveIssue(handle, input.issueId, input.teamId ? resolveTeam(handle, identity, input.teamId) : undefined);
      assertResource(handle, identity, input, 'issue', row.id, 'write', row.teamId);
      if (dryRun) return undefined;
      return new IssueService(handle).addComment(
        row.id,
        input.body,
        { type: identity.kind, id: identity.id },
      );
    },
  );

  const issueRef = z.strictObject({ id: Id, teamId: TeamRef.optional() });
  const canReadPeer = (handle: DbHandle, identity: McpIdentity, teamId: string, peerId: string) => {
    try {
      const peer = resolveIssue(handle, peerId, teamId);
      assertResource(handle, identity, { teamId }, 'issue', peer.id, 'read', teamId);
      return true;
    } catch { return false; }
  };
  register('list_issue_relations', '读取事项的阻塞、重复与关联关系，包含反向关系',
    issueRef, { readOnlyHint: true, destructiveHint: false }, (input, handle, identity) => {
      const row = resolveIssue(handle, input.id, input.teamId ? resolveTeam(handle, identity, input.teamId) : undefined);
      assertResource(handle, identity, input, 'issue', row.id, 'read', row.teamId);
      return { items: new IssueService(handle).listRelations(row.id, true, (peer) => canReadPeer(handle, identity, row.teamId, peer)) };
    });
  register('add_issue_relation', '关联同团队事项，支持阻塞、被阻塞、重复与相关',
    issueRef.extend({ relatedId: Id, type: z.enum(['blocks', 'blocked_by', 'duplicate', 'related']) }),
    { readOnlyHint: false, destructiveHint: false }, (input, handle, identity, dryRun) => {
      const row = resolveIssue(handle, input.id, input.teamId ? resolveTeam(handle, identity, input.teamId) : undefined);
      const peer = resolveIssue(handle, input.relatedId, row.teamId);
      assertResource(handle, identity, input, 'issue', row.id, 'write', row.teamId);
      assertResource(handle, identity, input, 'issue', peer.id, 'read', peer.teamId);
      if (dryRun) return;
      return new IssueService(handle).addRelation(row.id, input.type, peer.id, { type: identity.kind, id: identity.id });
    });
  register('remove_issue_relation', '按关系 ID 解除两个事项之间的关系',
    issueRef.extend({ relationId: Id }), { readOnlyHint: false, destructiveHint: false }, (input, handle, identity, dryRun) => {
      const row = resolveIssue(handle, input.id, input.teamId ? resolveTeam(handle, identity, input.teamId) : undefined);
      assertResource(handle, identity, input, 'issue', row.id, 'write', row.teamId);
      if (dryRun) return;
      new IssueService(handle).removeRelation(row.id, input.relationId, { type: identity.kind, id: identity.id },
        (peer) => canReadPeer(handle, identity, row.teamId, peer));
      return { id: input.relationId, removed: true };
    });
  register('create_label', '按团队新建标签',
    CreateLabelSchema.extend({ teamId: TeamRef }), { readOnlyHint: false, destructiveHint: false }, (input, handle, identity, dryRun) => {
      const teamId = resolveTeam(handle, identity, input.teamId);
      if (dryRun) return;
      return new LabelService(handle).create({ ...input, teamId });
    });
  register('update_label', '修改团队标签的名字、颜色、描述或分组，需要当前版本号',
    UpdateLabelSchema.extend({ id: Id, teamId: TeamRef }), { readOnlyHint: false, destructiveHint: false }, (input, handle, identity, dryRun) => {
      const teamId = resolveTeam(handle, identity, input.teamId);
      const service = new LabelService(handle);
      const row = service.get(input.id);
      if (row.teamId !== teamId) throw appError('NOT_FOUND', '该团队标签不存在');
      if (dryRun) return;
      // eslint-disable-next-line @typescript-eslint/no-unused-vars -- teamId 只用于从 changes 中剔除
      const { id, teamId: _teamId, ...changes } = input;
      return service.update(id, changes);
    });
  register('list_cycles', '列出团队的周期、进度与起止日期',
    z.strictObject({ teamId: TeamRef.optional() }), { readOnlyHint: true, destructiveHint: false }, (input, handle, identity) => ({
      items: new CycleService(handle).list(requireTeam(handle, identity, input)),
    }));
  const runFields = `SELECT r.id AS runId,r.issue_id AS issueId,i.identifier,r.agent_id AS agentId,
    r.status,r.created_at AS createdAt,r.started_at AS startedAt,r.finished_at AS finishedAt,r.error_code AS errorCode,
    (SELECT max(created_at) FROM run_events WHERE run_id=r.id) AS lastEventAt,
    EXISTS(SELECT 1 FROM run_events WHERE run_id=r.id AND type='cancel_request') AS cancelRequested
    FROM runs r JOIN issues i ON i.id=r.issue_id WHERE i.team_id=?`;
  const runTarget = { teamId: TeamRef, runId: Id };
  const readOnly = { readOnlyHint: true, destructiveHint: false };
  const loadRun = (handle: DbHandle, identity: McpIdentity, input: { teamId: string; runId: string }, write = false) => {
    const team = requireTeam(handle, identity, input);
    const row = handle.sqlite.prepare(runFields + ' AND r.id=?').get(team, input.runId) as
      { runId: string; issueId: string; agentId: string; status: string } | undefined;
    if (!row || (identity.executorIds?.length && !identity.executorIds.includes(row.agentId))) throw appError('NOT_FOUND', '运行不存在');
    const issue = resolveIssue(handle, row.issueId, team);
    if (identity.projectIds?.length && (!issue.projectId || !identity.projectIds.includes(issue.projectId))) throw appError('NOT_FOUND', '运行不存在');
    assertResource(handle, identity, input, 'issue', row.issueId, write ? 'write' : 'read', team);
    return row;
  };
  register('list_runs', '按团队、智能体、事项或状态查询最近的派单运行和最后事件时间，不读取正文。',
    z.strictObject({ teamId: TeamRef, issueId: Id.optional(), agentId: Id.optional(), status: z.enum(RUN_STATES).optional(),
      limit: z.number().int().min(1).max(100).default(30) }), readOnly, (input, handle, identity) => {
      const team = requireTeam(handle, identity, input);
      const args: (string | number)[] = [team];
      let sql = runFields;
      if (input.issueId) {
        const issue = resolveIssue(handle, input.issueId, team);
        assertResource(handle, identity, input, 'issue', issue.id, 'read', team);
        sql += ' AND i.id=?'; args.push(issue.id);
      }
      if (input.agentId) { sql += ' AND r.agent_id=?'; args.push(input.agentId); }
      if (input.status) { sql += ' AND r.status=?'; args.push(input.status); }
      if (identity.projectIds?.length) {
        sql += ' AND i.project_id IN (SELECT value FROM json_each(?))'; args.push(JSON.stringify(identity.projectIds));
      }
      if (identity.executorIds?.length) {
        sql += ' AND r.agent_id IN (SELECT value FROM json_each(?))'; args.push(JSON.stringify(identity.executorIds));
      }
      return { items: handle.sqlite.prepare(sql + ' ORDER BY r.created_at DESC,r.id DESC LIMIT ?').all(...args, input.limit) };
    });
  register('get_run', '按 runId 核对派单运行、所属事项和取消请求。', z.strictObject(runTarget), readOnly,
    (input, handle, identity) => loadRun(handle, identity, input));
  register('list_run_events', '按序号查看运行事件类型和时间，省略原始输出、提示词及凭据。',
    z.strictObject({ ...runTarget, after: z.number().int().nonnegative().default(0), limit: z.number().int().min(1).max(200).default(50) }),
    readOnly, (input, handle, identity) => {
      const run = loadRun(handle, identity, input);
      const rows = handle.sqlite.prepare('SELECT seq,type,created_at AS at FROM run_events WHERE run_id=? AND seq>? ORDER BY seq LIMIT ?')
        .all(run.runId, input.after, input.limit + 1) as { seq: number }[];
      const events = rows.slice(0, input.limit);
      return { run, events, lastSeq: events.at(-1)?.seq ?? input.after, hasMore: rows.length > input.limit };
    });
  register('cancel_run', '仅在用户要求停止或确认残留运行后调用。核对事项与 runId，定向取消运行。取消请求不代表远端已停。',
    z.strictObject({ ...runTarget, issueId: Id }), { readOnlyHint: false, destructiveHint: true },
    (input, handle, identity, dryRun) => {
      const row = loadRun(handle, identity, input, true);
      if (resolveIssue(handle, input.issueId, requireTeam(handle, identity, input)).id !== row.issueId)
        throw appError('CONFLICT', '运行与事项不匹配');
      if (!identity.actingUserId && identity.kind !== 'user') throw appError('FORBIDDEN', '仅用户或代理用户可取消运行');
      if (dryRun || row.status === 'canceled') return row;
      if (!['queued', 'running', 'awaiting_approval'].includes(row.status)) throw appError('CONFLICT', '运行已经结束');
      const runs = deps.runs?.();
      if (!runs) throw appError('INTERNAL', '运行服务不可用');
      runs.cancel(row.runId);
      return loadRun(handle, identity, input);
    });
  register('get_dispatch_status', '按事项编号查询派单、最近运行、会话 ID 和回执状态，不读取会话正文。',
    z.strictObject({ teamId: TeamRef.optional(), id: Id, limit: z.number().int().min(1).max(20).optional() }),
    { readOnlyHint: true, destructiveHint: false }, (input, handle, identity) => {
      const teamId = requireTeam(handle, identity, input);
      const issue = resolveIssue(handle, input.id, teamId);
      const job = handle.sqlite.prepare(`SELECT agent_id AS agentId, state, run_id AS runId, attempts,
        next_attempt_at AS nextAttemptAt, updated_at AS updatedAt FROM dispatch_jobs WHERE issue_id=?`).get(issue.id);
      const runs = handle.sqlite.prepare(`SELECT r.id AS runId, r.agent_id AS agentId, r.status,
        r.started_at AS startedAt, r.finished_at AS finishedAt, r.error_code AS errorCode, r.exit_code AS exitCode,
        (SELECT json_extract(e.payload,'$.sessionId') FROM run_events e WHERE e.run_id=r.id
          AND e.type='new_session' AND json_valid(e.payload) ORDER BY e.seq DESC LIMIT 1) AS sessionId,
        (SELECT max(e.created_at) FROM run_events e WHERE e.run_id=r.id) AS lastEventAt
        FROM runs r WHERE r.issue_id=? ORDER BY r.created_at DESC LIMIT ?`).all(issue.id, input.limit ?? 5);
      return { issue, job: job ?? null, runs };
    });

  register('get_patrol_status', '按事项编号查看轮巡阶段、执行会话、交付提交、验证结果及基线诊断。',
    z.strictObject({ teamId: TeamRef.optional(), id: Id }), { readOnlyHint: true, destructiveHint: false },
    (input, handle, identity) => {
      const teamId = requireTeam(handle, identity, input);
      const issue = resolveIssue(handle, input.id, teamId);
      const row = handle.sqlite.prepare('SELECT data FROM automation_patrol_tasks WHERE team_id=? AND issue_id=?')
        .get(teamId, issue.id) as { data: string } | undefined;
      if (!row) return { issue, patrol: null };
      const t = JSON.parse(row.data) as { phase: string; head?: string; mergedSha?: string; session?: { id: string; agentId: string };
        mergeDiagnosis?: { verdict: string; base: string; matchedTests: string[]; retryAt?: string };
        trace?: { verification?: { status: string }; lastProgressAt?: string }; blocker?: { code?: string }; repairs?: number };
      const question = patrolQuestion(handle, t);
      return { issue, patrol: { phase: question ? 'blocked' : t.phase, agentId: t.session?.agentId, sessionId: t.session?.id, remote: remoteTurnStatus(handle, t.session),
        head: t.head, mergedSha: t.mergedSha, verification: t.trace?.verification?.status, lastProgressAt: t.trace?.lastProgressAt,
        verdict: t.mergeDiagnosis?.verdict, base: t.mergeDiagnosis?.base, matchedTests: t.mergeDiagnosis?.matchedTests,
        retryAt: t.mergeDiagnosis?.retryAt, blockerCode: question ? 'awaiting-answer' : t.blocker?.code, repairs: t.repairs } };
    });

  register('list_patrol_tasks', '列出团队的轮巡、版本、启停状态和下次扫描时间。可选择查看已归档轮巡。',
    z.strictObject({ teamId: TeamRef.optional(), archived: z.boolean().optional() }), { readOnlyHint: true, destructiveHint: false },
    (input, handle, identity) => {
      const teamId = requireTeam(handle, identity, input);
      if (identity.projectIds?.length) throw appError('FORBIDDEN', '项目凭据请按事项查询 get_patrol_status');
      const rows = handle.sqlite.prepare('SELECT id,name,enabled,version,archived_at AS archivedAt,next_at AS nextAt FROM automation_patrol_configs WHERE team_id=? AND (archived_at IS NOT NULL)=? ORDER BY rowid DESC')
        .all(teamId, input.archived ? 1 : 0) as Array<{id: string; name: string; enabled: number; nextAt: number | null}>;
      return { teamId, items: rows.map(row => ({ ...row, enabled: Boolean(row.enabled),
        nextAt: row.nextAt ? new Date(row.nextAt).toISOString() : null })) };
    });

  register('resolve_patrol_blocker', '按事项编号或 ID 将阻塞处理说明排队交给调度智能体，需 settings.update。多条轮巡覆盖同一事项时指定 patrolId。排队不代表已解除，暂停的轮巡恢复后处理。',
    z.strictObject({
      teamId: TeamRef, issueId: Id, patrolId: Id.optional(), text: z.string().trim().min(1).max(8000),
      archiveConfirmed: z.boolean().optional().describe('仅当用户明确确认已手工归档时填写 true'),
    }), { readOnlyHint: false, destructiveHint: false }, (input, handle, identity, dryRun) => {
      const teamId = requireTeam(handle, identity, input);
      const issue = resolveIssue(handle, input.issueId, teamId);
      assertResource(handle, identity, input, 'issue', issue.id, 'write', teamId);
      if (dryRun) return;
      const service = deps.patrol?.();
      if (!service) throw appError('INTERNAL', '轮巡服务不可用');
      const rows = handle.sqlite.prepare('SELECT id FROM automation_patrol_configs WHERE team_id=? AND archived_at IS NULL')
        .all(teamId) as Array<{ id: string }>;
      if (input.patrolId && !rows.some((row) => row.id === input.patrolId)) {
        throw appError('NOT_FOUND', '轮巡不存在、已归档或不属于该团队');
      }
      const configs = rows.filter(r => !input.patrolId || r.id === input.patrolId)
        .map(r => service.config(r.id)).filter(c => c && c.teamId === teamId &&
          service.scopeIssues(c.id, c.settings).some(i => i.issueId === issue.id));
      const config = configs[0];
      if (!config) throw appError('NOT_FOUND', '事项不属于指定轮巡');
      if (configs.length > 1) throw appError('VALIDATION_ERROR', '多条轮巡包含该事项，请指定 patrolId');
      const task = service.queueResolution(config.id, issue.id, {
        text: input.text, names: [], images: [], archiveConfirmed: input.archiveConfirmed,
      });
      return { issue, patrolId: config.id, enabled: config.settings.enabled, queued: true,
        receipt: task.resolutionReceipt, queuedAt: task.resolutionReceipt?.queuedAt, phase: task.phase };
    });

  const patrolPermissionSchema = z.enum(['read-only', 'workspace-write', 'danger-full-access']);
  const patrolRunnerSchema = z.strictObject({
    agentId: Id,
    model: Id.optional(),
    effort: Id.optional(),
    permission: patrolPermissionSchema.optional(),
  });
  const patrolExecutorProfileSchema = z.strictObject({
    agentId: Id,
    model: Id.optional(),
    models: z.array(Id).max(100).optional(),
    effort: Id.optional(),
    permission: z.enum(['auto', 'read-only', 'workspace-write', 'danger-full-access']).optional(),
  });
  const createPatrolSettingsInput = z.strictObject({
    enabled: z.boolean().optional(),
    deviceId: Id.optional(),
    intervalMinutes: z.number().int().min(1).max(1440).optional(),
    capacity: z.strictObject({
      automatic: z.boolean().optional(),
      teamLimit: z.number().int().nonnegative().optional(),
      devices: z.record(z.string().trim().min(1).max(160), z.number().int().nonnegative()).optional(),
    }).optional(),
    dispatch: patrolRunnerSchema,
    executor: z.strictObject({
      agentId: Id.optional(),
      agentIds: z.array(Id).max(1000).optional(),
      agents: z.array(patrolExecutorProfileSchema).max(1000).optional(),
      model: Id.optional(),
      models: z.array(Id).max(100).optional(),
      effort: Id.optional(),
    }).optional(),
    reviewer: z.union([z.literal('dispatch'), patrolRunnerSchema, z.null()]).optional(),
    escalation: patrolRunnerSchema.nullable().optional(),
    projects: z.array(Id).max(1000).nullable().optional(),
    milestoneIds: z.array(Id).max(1000).nullable().optional(),
    issueIds: z.array(Id).max(1000).nullable().optional(),
    repositories: z.array(z.strictObject({
      projectId: Id,
      address: z.string().trim().min(1).max(2048).optional(),
      directory: z.string().trim().min(1).max(2048).optional(),
    })).max(1000).optional(),
    issueRoutes: z.array(z.strictObject({
      issueId: Id,
      agentId: Id,
      model: Id.optional(),
      address: z.string().trim().min(1).max(2048).optional(),
    })).max(1000).optional(),
    workBuddyPaidOnQuota: z.boolean().optional(),
    sessionHandoff: z.enum(['allow', 'forbid']).optional(),
    instructions: z.string().trim().max(4000).optional(),
    syncLinear: z.boolean().optional(),
  });

  const requirePatrolManageActor = (handle: DbHandle, identity: McpIdentity, teamId: string): string => {
    if (identity.projectIds?.length) {
      throw appError('FORBIDDEN', '轮巡管理需要团队级凭据，项目作用域凭据不能创建或修改轮巡');
    }
    const actorId = identity.actingUserId ?? (identity.kind === 'user' ? identity.id : null);
    if (!actorId) {
      throw appError('FORBIDDEN', '轮巡管理仅限具备 settings.update 权限的用户或代理用户凭据');
    }
    const role = resolveRole(handle, teamId, actorId);
    if (!role || !can(role, 'settings.update')) {
      throw appError('FORBIDDEN', '缺少权限：settings.update');
    }
    return actorId;
  };

  const assertPatrolExecutorsInScope = (identity: McpIdentity, settings: PatrolSettings): void => {
    const executors = identity.executorIds ?? [];
    if (!executors.length) return;
    const refs = new Set<string>([settings.dispatch.agentId]);
    if (settings.executor.agentId) refs.add(settings.executor.agentId);
    for (const id of settings.executor.agentIds ?? []) refs.add(id);
    for (const profile of settings.executor.agents ?? []) refs.add(profile.agentId);
    if (settings.reviewer && typeof settings.reviewer === 'object') refs.add(settings.reviewer.agentId);
    if (settings.escalation) refs.add(settings.escalation.agentId);
    for (const route of settings.issueRoutes ?? []) refs.add(route.agentId);
    for (const agentId of refs) {
      if (!executors.includes(agentId)) {
        throw appError('FORBIDDEN', `轮巡配置中的智能体 ${agentId} 不在凭据授权范围内`);
      }
    }
  };

  const resolveTeamPatrolConfig = (
    service: NonNullable<ReturnType<NonNullable<BusinessToolDeps['patrol']>>>,
    teamId: string,
    patrolId?: string,
  ) => {
    const config = service.config(patrolId ?? teamId);
    if (!config || config.teamId !== teamId) throw appError('NOT_FOUND', '轮巡配置不存在');
    return config;
  };

  register(
    'create_patrol_task',
    '在团队下新建自动化轮巡任务（需 settings.update 权限）；支持指定项目/里程碑/事项范围、调度与执行智能体及模型、逐事项路由、指令备注与并发上限。同团队支持同时启用不限数量的轮巡，不会暂停已有轮巡。',
    z.strictObject({
      teamId: TeamRef.optional(),
      requestId: z.uuid().optional().describe('可选幂等请求 UUID，用于重复提交去重'),
      name: z.string().trim().min(1).max(80).optional(),
      settings: createPatrolSettingsInput,
    }),
    { readOnlyHint: false, destructiveHint: false },
    (input, handle, identity, dryRun) => {
      const teamId = requireTeam(handle, identity, input);
      const actorId = requirePatrolManageActor(handle, identity, teamId);
      const raw = input.settings;
      const normalized = {
        ...raw,
        ...(raw.projects ? { projects: raw.projects.map((ref) => resolveProject(handle, ref, teamId).id) } : {}),
        ...(raw.issueIds ? { issueIds: raw.issueIds.map((ref) => resolveIssue(handle, ref, teamId).id) } : {}),
        ...(raw.repositories ? {
          repositories: raw.repositories.map((entry) => ({
            ...entry,
            projectId: resolveProject(handle, entry.projectId, teamId).id,
          })),
        } : {}),
        ...(raw.issueRoutes ? {
          issueRoutes: raw.issueRoutes.map((route) => ({
            ...route,
            issueId: resolveIssue(handle, route.issueId, teamId).id,
          })),
        } : {}),
      };
      const parsedSettings = PatrolSettingsSchema.safeParse(normalized);
      if (!parsedSettings.success) {
        throw appError('VALIDATION_ERROR', '新轮巡配置无效，请检查智能体、模型、范围与并发设置。', parsedSettings.error.issues);
      }
      assertPatrolExecutorsInScope(identity, parsedSettings.data);
      if (dryRun) return;
      const service = deps.patrol?.();
      if (!service) throw appError('INTERNAL', '轮巡服务不可用');
      const config = service.createPatrol(teamId, actorId, {
        requestId: input.requestId,
        name: input.name,
        settings: parsedSettings.data,
      });
      if (!config) throw appError('INTERNAL', '轮巡任务创建失败');
      if (config.settings.enabled) service.notify(config.id, { kind: 'settings' });
      return {
        patrolId: config.id,
        teamId: config.teamId,
        name: config.name,
        enabled: config.settings.enabled,
        version: config.version,
        nextAt: config.nextAt ? new Date(config.nextAt).toISOString() : null,
        capacity: config.settings.capacity ?? { automatic: false },
        settings: config.settings,
      };
    },
  );

  register(
    'update_patrol_capacity',
    '实时调整指定自动化轮巡的并发上限（需 settings.update 权限）：支持团队并发上限（teamLimit）、设备并发上限（devices，如 {"local": 3}）与自适应开关（automatic），写入后立即生效并唤醒扫描。',
    z.strictObject({
      teamId: TeamRef.optional(),
      patrolId: Id.optional().describe('轮巡 ID；省略时作用于当前团队最新启用或最近一条未归档轮巡'),
      automatic: z.boolean().optional(),
      teamLimit: z.number().int().nonnegative().nullable().optional(),
      devices: z.record(z.string().trim().min(1).max(160), z.number().int().nonnegative().nullable()).optional(),
    }),
    { readOnlyHint: false, destructiveHint: false },
    (input, handle, identity, dryRun) => {
      const teamId = requireTeam(handle, identity, input);
      const actorId = requirePatrolManageActor(handle, identity, teamId);
      if (input.automatic === undefined && input.teamLimit === undefined && input.devices === undefined) {
        throw appError('VALIDATION_ERROR', '请至少提供 automatic、teamLimit 或 devices 中的一项并发配置');
      }
      const service = deps.patrol?.();
      if (!service) throw appError('INTERNAL', '轮巡服务不可用');
      const config = resolveTeamPatrolConfig(service, teamId, input.patrolId);
      if (dryRun) return;
      const updated = service.updateCapacity(config.id, actorId, {
        ...(input.automatic !== undefined ? { automatic: input.automatic } : {}),
        ...(input.teamLimit !== undefined ? { teamLimit: input.teamLimit } : {}),
        ...(input.devices !== undefined ? { devices: input.devices } : {}),
      });
      if (!updated) throw appError('NOT_FOUND', '轮巡配置不存在');
      return {
        patrolId: updated.id,
        teamId: updated.teamId,
        name: updated.name,
        enabled: updated.settings.enabled,
        version: updated.version,
        capacity: updated.settings.capacity ?? { automatic: false },
      };
    },
  );

  register(
    'set_patrol_enabled',
    '启动或暂停指定自动化轮巡（需 settings.update 权限）。同团队允许同时启用不限数量的轮巡，启用本条不会暂停其他轮巡；暂停仅停止新派单，保留在途会话与进度。',
    z.strictObject({
      teamId: TeamRef.optional(),
      patrolId: Id.optional().describe('轮巡 ID；省略时作用于当前团队当前轮巡'),
      enabled: z.boolean(),
    }),
    { readOnlyHint: false, destructiveHint: false },
    (input, handle, identity, dryRun) => {
      const teamId = requireTeam(handle, identity, input);
      const actorId = requirePatrolManageActor(handle, identity, teamId);
      const service = deps.patrol?.();
      if (!service) throw appError('INTERNAL', '轮巡服务不可用');
      const config = resolveTeamPatrolConfig(service, teamId, input.patrolId);
      if (dryRun) return;
      const result = service.setEnabled(config.id, actorId, input.enabled);
      return {
        patrolId: config.id,
        teamId: config.teamId,
        name: config.name,
        enabled: result.settings.enabled,
        changed: result.changed,
        version: result.version,
        nextAt: result.nextAt ? new Date(result.nextAt).toISOString() : null,
      };
    },
  );

  const patrolTarget = { teamId: TeamRef, patrolId: Id };
  const patrolAccess = (input: { teamId: string; patrolId: string }, handle: DbHandle, identity: McpIdentity,
    write: boolean, allowArchived = false) => {
    const teamId = requireTeam(handle, identity, input);
    if (identity.projectIds?.length) throw appError('FORBIDDEN', '此操作需要团队级凭据');
    const actor = write ? requirePatrolManageActor(handle, identity, teamId) : '';
    const service = deps.patrol?.();
    if (!service) throw appError('INTERNAL', '轮巡服务不可用');
    if (!handle.sqlite.prepare('SELECT 1 FROM automation_patrol_configs WHERE team_id=? AND id=?').get(teamId, input.patrolId))
      throw appError('NOT_FOUND', '轮巡不存在');
    const config = service.resolvePatrol(input.patrolId, { allowArchived });
    assertPatrolExecutorsInScope(identity, config.settings);
    return { service, config, actor };
  };
  const mutate = { readOnlyHint: false, destructiveHint: false };
  register('get_patrol_queue', '查看轮巡的可开工事项、依赖等待、循环依赖、文件错峰与占用事项的运行 ID。',
    z.strictObject(patrolTarget), readOnly, (input, handle, identity) => {
      const { service, config } = patrolAccess(input, handle, identity, false);
      const scope = new Set(service.scopeIssues(config.id, config.settings).map(i => i.issueId));
      const runs = service.runningIssues(config.id).filter(r => scope.has(r.issueId) &&
        (!identity.executorIds?.length || identity.executorIds.includes(r.agentId)));
      return { patrolId: config.id, enabled: config.settings.enabled, queue: service.queue(config.id), runs };
    });
  register('get_patrol_health', '查看轮巡容量、线路冷却、事项处理、验证和远程领取状态。',
    z.strictObject(patrolTarget), readOnly, (input, handle, identity) => {
      const { service, config } = patrolAccess(input, handle, identity, false);
      const visible = (id: string) => !identity.executorIds?.length || identity.executorIds.includes(id);
      const lines = service.lineHealth(config.id).filter(l => visible(l.agentId))
        .map(({ agentId, provider, model, state, code, until, failures }) => ({ agentId, provider, model, state, code, until, failures }));
      const tasks = service.tasksForPatrol(config.id).filter(t => !t.session || visible(t.session.agentId)).map(t => ({
        issueId: t.issueId, identifier: t.identifier, phase: t.phase, processing: service.isProcessing(t.issueId),
        verifying: service.isVerifying(t.issueId), resolutionStatus: t.resolutionReceipt?.status,
        remote: remoteTurnStatus(handle, t.session), sessionId: t.session?.id,
        review: t.resolutionSession && visible(t.resolutionSession.agentId) ? remoteTurnStatus(handle, t.resolutionSession) : null,
      }));
      return { patrolId: config.id, enabled: config.settings.enabled, version: config.version, lines, tasks,
        capacity: service.capacityViews(config.id).filter(row => visible(row.agentId)).map(row => {
          const load = readRemoteLoad(handle, row.agentId);
          return { ...row, remoteLoad: load ? { cpu: load.cpu, pressure: load.pressure, slots: load.slots,
            availableMiB: load.availableMiB, active: load.active, at: load.at, stale: load.stale } : null };
        }) };
    });
  register('scan_patrol', '立即扫描已启用的轮巡，保留依赖、并发和退避检查。', z.strictObject(patrolTarget), mutate,
    (input, handle, identity, dryRun) => {
      const { service, config } = patrolAccess(input, handle, identity, true);
      if (dryRun) return;
      if (!config.settings.enabled) throw appError('CONFLICT', '轮巡已暂停');
      return service.tick(config.id, true).then(started => ({ patrolId: config.id, started }));
    });
  register('rename_patrol', '修改指定轮巡名称。', z.strictObject({ ...patrolTarget, name: z.string().trim().min(1).max(80) }),
    mutate, (input, handle, identity, dryRun) => {
      const { service, config, actor } = patrolAccess(input, handle, identity, true);
      if (dryRun) return;
      const updated = service.renamePatrol(config.id, actor, input.name);
      return { patrolId: config.id, name: updated?.name, version: updated?.version };
    });
  register('set_patrol_archived', '按版本归档或恢复轮巡。恢复后保持暂停。版本从 list_patrol_tasks 获取。',
    z.strictObject({ ...patrolTarget, archived: z.boolean(), expectedVersion: z.number().int().nonnegative() }),
    { readOnlyHint: false, destructiveHint: true }, (input, handle, identity, dryRun) => {
      const { service, config, actor } = patrolAccess(input, handle, identity, true, true);
      if (dryRun) return;
      return service.setArchived(config.id, actor, input.archived, input.expectedVersion);
    });
  const patrolIssueAccess = (input: { teamId: string; patrolId: string; issueId: string }, handle: DbHandle, identity: McpIdentity) => {
    const access = patrolAccess(input, handle, identity, true);
    const { config, service } = access;
    const issue = resolveIssue(handle, input.issueId, config.teamId);
    assertResource(handle, identity, input, 'issue', issue.id, 'write', config.teamId);
    const task = service.tasksForPatrol(config.id).find(t => t.issueId === issue.id);
    if (!task) throw appError('NOT_FOUND', '事项不属于该轮巡');
    if (task.session && identity.executorIds?.length && !identity.executorIds.includes(task.session.agentId))
      throw appError('FORBIDDEN', '执行智能体不在授权范围内');
    return { ...access, issue, task };
  };
  register('run_patrol_blocker_action', '执行阻塞建议动作，无需另开说明复核。先查看 suggestedActions。retry-quota 将重试团队额度阻塞。',
    z.strictObject({ ...patrolTarget, issueId: Id, action: z.enum(['retry','switch-model','retry-quota','repair-baseline',
      'repair-merge','reconnect-mcp','cancel-recovery']), model: Id.optional() }),
    mutate, (input, handle, identity, dryRun) => {
      const { service, config, actor, issue } = patrolIssueAccess(input, handle, identity);
      if (input.action === 'retry-quota' && identity.executorIds?.length) throw appError('FORBIDDEN', '团队额度重试需要完整执行器范围');
      if (dryRun) return;
      if (input.action === 'cancel-recovery') {
        const result = service.cancelRecovery(config.id, issue.id);
        return { issueId: issue.id, phase: result.phase, action: input.action };
      }
      return service.runBlockerAction(config.id, issue.id, actor, input.action, { model: input.model });
    });
  register('stop_failed_patrol_review', '只停止已经失败且仍占用远端的独立复核回合。先用 get_patrol_health 核对 review.turnId。',
    z.strictObject({ ...patrolTarget, issueId: Id, turnId: Id }), { readOnlyHint: false, destructiveHint: true },
    (input, handle, identity, dryRun) => {
      const { task, issue } = patrolIssueAccess(input, handle, identity);
      const review = task.resolutionSession;
      if (!review || review.id === task.session?.id || task.resolutionReceipt?.status !== 'failed' ||
          (identity.executorIds?.length && !identity.executorIds.includes(review.agentId)) ||
          !task.resolutionReceipt.failedAt || remoteTurnStatus(handle, review)?.turnId !== input.turnId ||
          !handle.sqlite.prepare(`SELECT 1 FROM remote_chat_outbox
            WHERE id=? AND agent_id=? AND session_id=? AND status IN ('pending','running')
              AND created_at BETWEEN ? AND ?
              AND (instr(prompt,'复核 Daxe 阻塞恢复。')=1 OR instr(prompt,'只读诊断以下阻塞，')=1)`)
            .get(input.turnId, review.agentId, review.id, task.resolutionReceipt.queuedAt, task.resolutionReceipt.failedAt))
        throw appError('CONFLICT', '没有匹配的过期复核回合');
      if (dryRun) return;
      const requested = stopRemoteChat(handle, review.agentId, review.id, input.turnId);
      return { issueId: issue.id, turnId: input.turnId, stopRequested: requested };
    });
  register('cancel_patrol_execution', '请求停止轮巡中指定事项的当前执行，必须核对 sessionId，等待实际停止回执。',
    z.strictObject({ ...patrolTarget, issueId: Id, sessionId: Id }), { readOnlyHint: false, destructiveHint: true },
    (input, handle, identity, dryRun) => {
      const { service, config, issue, task } = patrolIssueAccess(input, handle, identity);
      if (task.phase !== 'working' || task.session?.id !== input.sessionId ||
          (task.activity?.sessionId && task.activity.sessionId !== input.sessionId))
        throw appError('CONFLICT', '执行阶段或会话已变化，请重新核对');
      if (dryRun) return;
      service.cancelExecution(config.id, issue.id);
      return { issueId: issue.id, sessionId: input.sessionId, stopRequested: true };
    });

  register('list_patrol_blockers', '查询团队自动化轮巡的阻塞任务（含阻塞原因、建议、关联会话和恢复状态），可选按事项或全部阶段过滤',
    z.strictObject({
      teamId: TeamRef.optional(),
      patrolId: Id.optional(),
      issueId: Id.optional(),
      includeAllPhases: z.boolean().optional(),
    }), { readOnlyHint: true, destructiveHint: false }, (input, handle, identity) => {
      const teamId = requireTeam(handle, identity, input);
      const targetIssueId = input.issueId ? resolveIssue(handle, input.issueId, teamId).id : null;
      if (input.patrolId && !handle.sqlite.prepare('SELECT 1 FROM automation_patrol_configs WHERE id=? AND team_id=? AND archived_at IS NULL')
        .get(input.patrolId, teamId)) throw appError('NOT_FOUND', '轮巡不存在、已归档或不属于该团队');
      const cfg = handle.sqlite
        .prepare(`SELECT id, enabled, next_at AS nextAt FROM automation_patrol_configs
          WHERE team_id = ? AND archived_at IS NULL ${input.patrolId ? 'AND id = ?' : ''}
          ORDER BY enabled DESC, rowid DESC LIMIT 1`)
        .get(...(input.patrolId ? [teamId, input.patrolId] : [teamId])) as
        { id: string; enabled: number; nextAt: number | null } | undefined;
      const service = deps.patrol?.();
      const visible = input.patrolId && service
        ? service.tasksForPatrol(input.patrolId)
        : (handle.sqlite.prepare(
          `SELECT data FROM automation_patrol_tasks
           WHERE team_id = ?${input.patrolId ? " AND json_extract(data, '$.patrolId') = ?" : ''}
           AND NOT EXISTS (SELECT 1 FROM automation_patrol_configs cfg
             WHERE cfg.id = json_extract(automation_patrol_tasks.data, '$.patrolId')
               AND cfg.team_id = automation_patrol_tasks.team_id AND cfg.archived_at IS NOT NULL)
           ${targetIssueId ? 'AND issue_id = ?' : ''} ORDER BY rowid DESC`,
        ).all(...[teamId, input.patrolId, targetIssueId].filter((value) => value != null)) as Array<{ data: string }>)
          .map(({ data }) => JSON.parse(data) as { issueId: string; phase: string });
      const scoped = visible.filter(task => !targetIssueId || task.issueId === targetIssueId)
        .map(task => {
          const question = patrolQuestion(handle, task);
          return question ? { ...task, phase: 'blocked', blocker: questionBlocker(question), remoteQuestion: question } : task;
        }).filter(task => input.includeAllPhases || task.phase === 'blocked');
      // TAN-11199：在原始任务数据上追加归因字段，旧字段 reason/suggestion 等保持不变。
      const items = scoped.map((task) => {
        const record = task as unknown as Record<string, unknown>;
        const blocker = record['blocker'] as Record<string, unknown> | null | undefined;
        if (!blocker || blocker['code'] === 'awaiting-answer') return task;
        const patrolId = record['patrolId'] ?? cfg?.id;
        return {
          ...record,
          blocker: blockerView(blocker as Parameters<typeof blockerView>[0], {
            ...(patrolId ? { patrolId: String(patrolId) } : {}),
            issueId: String(record['issueId'] ?? ''),
          }),
        };
      });
      return {
        teamId,
        patrolId: cfg?.id ?? null,
        enabled: Boolean(cfg?.enabled),
        nextAt: cfg?.nextAt ? new Date(cfg.nextAt).toISOString() : null,
        count: items.length,
        items,
      };
    });
  register('list_patrol_logs', '分页查询团队自动化轮巡日志（按时间倒序），支持按事项、动作关键字和游标 before 过滤',
    z.strictObject({
      teamId: TeamRef.optional(),
      patrolId: Id.optional(),
      issueId: Id.optional(),
      action: z.string().trim().min(1).max(120).optional(),
      before: z.number().int().positive().optional(),
      limit: z.number().int().min(1).max(200).optional(),
    }), { readOnlyHint: true, destructiveHint: false }, (input, handle, identity) => {
      const teamId = requireTeam(handle, identity, input);
      const targetIssueId = input.issueId ? resolveIssue(handle, input.issueId, teamId).id : null;
      const limit = input.limit ?? 50;
      if (input.patrolId && !handle.sqlite.prepare('SELECT 1 FROM automation_patrol_configs WHERE id=? AND team_id=?')
        .get(input.patrolId, teamId)) throw appError('NOT_FOUND', '轮巡不属于该团队');
      const where = [input.patrolId ? 'patrol_id = ?' : 'team_id = ?'];
      const params: Array<string | number> = [input.patrolId ?? teamId];
      if (targetIssueId) { where.push('issue_id = ?'); params.push(targetIssueId); }
      if (input.action) { where.push('action LIKE ?'); params.push(`%${input.action}%`); }
      if (input.before !== undefined) { where.push('id < ?'); params.push(input.before); }
      params.push(limit + 1);
      const rows = handle.sqlite
        .prepare(
          `SELECT id, project_id AS projectId, issue_id AS issueId, action, detail, created_at AS createdAt
           FROM automation_patrol_log WHERE ${where.join(' AND ')} ORDER BY id DESC LIMIT ?`,
        )
        .all(...params) as Array<{
          id: number; projectId: string | null; issueId: string | null;
          action: string; detail: string; createdAt: string;
        }>;
      const logs = rows.slice(0, limit);
      const last = logs[logs.length - 1];
      return {
        teamId,
        logs,
        hasOlderLogs: rows.length > limit,
        ...(rows.length > limit && last ? { nextBefore: last.id } : {}),
      };
    });
  register('list_agents', '列出可分配事项的团队智能体，包含名称、平台和启用状态',
    z.strictObject({ teamId: TeamRef.optional() }), { readOnlyHint: true, destructiveHint: false }, (input, handle, identity) => {
      const teamId = requireTeam(handle, identity, input);
      const items = handle.sqlite.prepare(
        `SELECT a.id, a.name, a.adapter_type AS adapterType, a.enabled FROM agents a WHERE a.seed_source IS NULL
          AND (a.team_id = ? OR EXISTS (SELECT 1 FROM agent_team_memberships m WHERE m.agent_id = a.id AND m.team_id = ?))
          ORDER BY a.name LIMIT 100`,
      ).all(teamId, teamId);
      return { items: identity.executorIds?.length && !canWorkerDelegate(identity)
        ? items.filter(item => identity.executorIds!.includes((item as { id: string }).id)) : items };
    });
  const delegation = deps.delegation;
  if (delegation) {
    register('list_agent_models', '派单前查询目标智能体已配置或已报告的模型和已知价格',
      agentModelsInput, { readOnlyHint: true, destructiveHint: false },
      (input, _handle, identity) => delegation().models(identity, input));
    register('list_agent_sessions', '跨智能体会话列表检索（Codex / DSH / Claude / Gemini / WorkBuddy 等）：优先于用 shell 扫描本地会话目录，只返回会话标题、目录和更新时间（不含正文，省 Token）',
      agentSessionsInput, { readOnlyHint: true, destructiveHint: false },
      (input, _handle, identity) => delegation().sessions(identity, input));
    register('read_agent_session', '读取其他智能体会话正文（支持 sessionRef 如 codex://threads/<id>、dsh://...、claude://...）：用户贴出会话链接或要求继续其他智能体任务时必须优先使用此工具，不要用 shell 扫描本地目录；默认只读尾部裁剪正文，支持 mode="handoff" 交接模式',
      readAgentSessionInput, { readOnlyHint: true, destructiveHint: false },
      (input, _handle, identity) => delegation().readSession(identity, input));
    register('dispatch_issue_to_agent', '通过 Daxe 交给另一智能体执行事项。先查模型目录；用户指定时传 model，否则自动选型。',
      dispatchIssueInput, { readOnlyHint: false, destructiveHint: false },
      (input, _handle, identity, dryRun) => dryRun
        ? delegation().authorizeDispatch(identity, input) : delegation().dispatch(identity, input));
    // TAN-11128：外部 Worker 接入时登记自己的可用模型，否则派单会因“未报告可用模型”被拒。
    register('register_agent_models', 'Worker 接入 Daxe 时登记自己的可用模型（含默认模型），登记后派单才能自动选型。默认与已登记列表合并；未持有 issue:dispatch 的 Worker 只能登记自己。',
      registerAgentModelsInput, { readOnlyHint: false, destructiveHint: false },
      (input, _handle, identity) => delegation().registerModels(identity, input));
  }

  return names;
}
