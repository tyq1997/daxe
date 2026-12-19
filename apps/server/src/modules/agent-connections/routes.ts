import { randomUUID } from 'node:crypto';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import type { DbHandle } from '../../db/client.ts';
import { appError } from '../../http/errors.ts';
import { actorIdFromRequest, type AuthzRoutesDeps } from '../authz/routes.ts';
import { visibleAgentIds } from '../agents/visibility.ts';
import { membershipTeams } from '../authz/middleware.ts';
import { resolveRole } from '../authz/policy.ts';
import type { SecretVault } from '../secrets/vault.ts';
import { RunServiceError, type RunView } from '../runs/schemas.ts';
import type { RunService } from '../runs/service.ts';
import { readAgentConnectionModelCatalog } from './model-catalog.ts';
import type { AgentConnectionService, AgentConnectionView } from './service.ts';

/**
 * TAN-11070 (D03)：C01 `agent_connections` 的最小只读 HTTP 入口。
 *
 * - 只提供列表与详情，不暴露任何写操作；
 * - 响应只含 vault 引用（accountRef），不含明文/密文凭据；
 * - JWT + `x-daex-team` 由服务端校验成员关系，无法靠前端筛选跨团队读取；
 * - 无 JWT 的本地静态 token 模式只返回未归属团队的连接。
 */

const ListQuery = z
  .strictObject({
    agentId: z.string().trim().min(1).max(128).optional(),
    state: z.string().trim().min(1).max(64).optional(),
    platformId: z.string().trim().min(1).max(64).optional(),
    deviceId: z.string().trim().min(1).max(128).optional(),
    teamId: z.string().trim().min(1).max(128).optional(),
  })
  .optional();

const IdSchema = z.string().trim().min(1).max(128);

/** TAN-11073 (D06)：重新绑定只接显式上游会话 ID，且只更新已存在的连接，不新建同名会话。 */
const RebindSchema = z.strictObject({
  upstreamSessionId: z.string().trim().min(1).max(500),
});

/**
 * TAN-11071 (D04)：向导保存 Agent 连接的唯一写入口。
 *
 * 不创建 Agent / DSH：agentId 必须指向已存在的 Agent，且归属对当前身份可见。
 * credential 只写入 vault，响应只含引用与掩码。
 */
const WizardSchema = z
  .strictObject({
    agentId: z.string().trim().min(1).max(128),
    platformId: z.string().trim().min(1).max(64),
    mode: z.enum(['local', 'cloud', 'api']),
    deviceId: z.string().trim().min(1).max(128),
    sessionKey: z.string().trim().min(1).max(200),
    scope: z.enum(['personal', 'team']).default('personal'),
    credential: z.string().min(8).max(4096).optional(),
    accountRef: z.string().trim().min(1).max(128).optional(),
  });

export interface AgentConnectionReadView extends AgentConnectionView {
  agentName: string;
  teamId: string | null;
  /** 仅为布尔标记 + vault 引用；凭据明文/密文永不进入响应。 */
  authorization: { accountRef: string; configured: boolean };
}

/** D06：原任务查询结果与可执行的恢复动作；不含任何凭据。 */
export interface SessionRecoveryView {
  kind: 'ready' | 'rebind-required' | 'run-missing' | 'quota-exhausted' | 'canceled' | 'failed';
  message: string;
  actions: string[];
}

export type OriginalRunView = Pick<
  RunView,
  'id' | 'issueId' | 'state' | 'exitCode' | 'errorCode' | 'errorMessage' | 'startedAt' | 'finishedAt' | 'workdir'
>;

export interface SessionDetailView extends AgentConnectionReadView {
  originalRun: OriginalRunView | null;
  recovery: SessionRecoveryView;
}

export interface AgentConnectionRoutesDeps {
  db: () => DbHandle;
  auth: AuthzRoutesDeps['auth'];
  service: () => AgentConnectionService;
  /** 向导写入凭据用；未提供时只接受既有 accountRef。 */
  vault?: () => Pick<SecretVault, 'create' | 'get'>;
  /** 保存未验证连接后的调度/派单停用钩子，由应用层注入。 */
  onUnverifiedConnection?: () => void;
  /** D06：按 lastRunId 查原任务，并以 sessionMode=resume 续接同一会话。 */
  runs?: () => Pick<RunService, 'get' | 'start'>;
}

function headerTeam(request: FastifyRequest): string | null {
  const value = request.headers['x-daex-team'];
  return typeof value === 'string' && value.trim() ? value.trim() : null;
}

interface Scope {
  actorId: string | null;
  teamId: string | null;
  teams: string[];
  agents: Set<string>;
}

function accessScope(request: FastifyRequest, deps: AgentConnectionRoutesDeps): Scope {
  const actorId = actorIdFromRequest(request, deps.auth);
  const teamId = headerTeam(request);
  if (teamId && !actorId) throw appError('UNAUTHORIZED', '需要登录');
  const db = deps.db();
  if (teamId && actorId && !resolveRole(db, teamId, actorId)) {
    throw appError('FORBIDDEN', '不是该团队成员');
  }
  const teams = actorId ? membershipTeams(db, actorId) : [];
  return { actorId, teamId, teams, agents: visibleAgentIds(db, actorId ?? 'local-user', teamId ? [teamId] : teams) };
}

function visible(scope: Scope, teamId: string | null): boolean {
  if (scope.teamId) return teamId === scope.teamId;
  if (scope.actorId) return teamId === null || scope.teams.includes(teamId);
  return teamId === null;
}

function agentRow(db: DbHandle, agentId: string): { name: string; teamId: string | null } | undefined {
  return db.sqlite
    .prepare('SELECT name, team_id AS teamId FROM agents WHERE id = ?')
    .get(agentId) as { name: string; teamId: string | null } | undefined;
}

function readView(
  db: DbHandle,
  row: AgentConnectionView,
): AgentConnectionReadView | undefined {
  const agent = agentRow(db, row.agentId);
  if (!agent) return undefined;
  return {
    ...row,
    agentName: agent.name,
    teamId: agent.teamId,
    authorization: {
      accountRef: row.accountRef,
      configured: Boolean(row.accountRef),
    },
  };
}

/** D06：详情/日志/回执/重绑共用同一鉴权与可见性判断，避免侧栏绕开团队隔离。 */
function requireVisible(
  request: FastifyRequest,
  deps: AgentConnectionRoutesDeps,
  id: string,
): AgentConnectionReadView {
  const parsedId = IdSchema.safeParse(id);
  if (!parsedId.success) throw appError('VALIDATION_ERROR', '连接 ID 不合法');
  const scope = accessScope(request, deps);
  const row = readView(deps.db(), deps.service().get(parsedId.data));
  if (!row || !scope.agents.has(row.agentId) || !visible(scope, row.teamId)) {
    throw appError('NOT_FOUND', '会话连接不存在或无权访问');
  }
  return row;
}

function classifyRecovery(
  row: AgentConnectionReadView,
  run: OriginalRunView | null,
): SessionRecoveryView {
  if (!row.upstreamSessionId) {
    return {
      kind: 'rebind-required',
      message: '尚未记录上游会话 ID。为避免新建同名会话，请先重新绑定原会话。',
      actions: ['在原平台确认会话 ID 后点「重新绑定原会话」', '不要点新建连接或新建同名会话'],
    };
  }
  if (row.state === 'canceled') {
    return {
      kind: 'canceled',
      message: '该会话的最近一次运行已被取消。',
      actions: ['查看运行日志确认取消位置', '确认后可按原会话续接，不新建会话'],
    };
  }
  if (!run) {
    return {
      kind: 'run-missing',
      message: '未找到该连接最近回执对应的原任务；断线时请先查原任务，不要另开会话。',
      actions: ['点「查找原任务」重新查询', '仍找不到时重新绑定原会话并指定上游会话 ID'],
    };
  }
  const text = `${run.errorCode ?? ''} ${run.errorMessage ?? ''}`.toLocaleLowerCase();
  if (/budget_exceeded|quota|insufficient|402|欠费|额度|余额/.test(text)) {
    return {
      kind: 'quota-exhausted',
      message: `原任务因额度或欠费中断（${run.errorCode ?? '额度不可用'}）。请补足额度后按原会话恢复。`,
      actions: ['前往模型连接/密钥设置补充额度或切换可用模型', '回到会话侧栏点「按原会话续接」，不会新建会话'],
    };
  }
  if (run.state === 'failed') {
    return {
      kind: 'failed',
      message: '原任务已失败，请先查看日志定位原因。',
      actions: ['查看运行日志与结果', '处理完成后按原会话续接，避免新建同名会话'],
    };
  }
  return {
    kind: 'ready',
    message: '已找到原任务与上游会话 ID。',
    actions: ['查看日志与结果', '需要恢复时按原会话续接'],
  };
}

/** D06：只取该连接历史事件里出现过的 runId，避免靠同名 sessionKey 猜任务。 */
function runsForConnection(deps: AgentConnectionRoutesDeps, row: AgentConnectionReadView): RunView[] {
  if (!deps.runs) return [];
  const ids = new Set<string>();
  if (row.lastRunId) ids.add(row.lastRunId);
  for (const event of deps.service().history(row.id, 100)) {
    if (event.runId) ids.add(event.runId);
  }
  const items: RunView[] = [];
  for (const id of ids) {
    try {
      items.push(deps.runs().get(id));
    } catch {
      // 历史事件可能引用已清理的 run；跳过，不影响其它回执。
    }
  }
  return items.sort((a, b) => (b.createdAt ?? '').localeCompare(a.createdAt ?? ''));
}

export function registerAgentConnectionRoutes(
  app: FastifyInstance,
  deps: AgentConnectionRoutesDeps,
): void {
  app.get('/api/agent-connections', async (request, reply) => {
    const parsed = ListQuery.safeParse(request.query ?? {});
    if (!parsed.success) {
      throw appError('VALIDATION_ERROR', '查询参数不合法', parsed.error.issues);
    }
    const query = parsed.data;
    const scope = accessScope(request, deps);
    if (query?.teamId) {
      if (!visible(scope, query.teamId)) throw appError('FORBIDDEN', '无权访问该团队的连接');
    }
    const db = deps.db();
    const items = deps
      .service()
      .list(query?.agentId)
      .filter((row) => {
        if (query?.state && row.state !== query.state) return false;
        if (query?.platformId && row.platformId !== query.platformId) return false;
        if (query?.deviceId && row.deviceId !== query.deviceId) return false;
        return true;
      })
      .flatMap((row) => {
        const view = readView(db, row);
        return view ? [view] : [];
      })
      .filter((row) => scope.agents.has(row.agentId) && visible(scope, row.teamId));
    return reply.send({ items });
  });

  // D04：向导保存。路径不是 `/api/agent-connections`，D03 的“无写接口”契约保持不变。
  app.post('/api/agent-connections/wizard', async (request, reply) => {
    const parsed = WizardSchema.safeParse(request.body ?? {});
    if (!parsed.success) {
      throw appError('VALIDATION_ERROR', '向导参数不合法', parsed.error.issues);
    }
    const body = parsed.data;
    if (!body.credential && !body.accountRef) {
      throw appError('VALIDATION_ERROR', '请填写凭据或选择已有凭据引用');
    }
    const scope = accessScope(request, deps);
    if (body.scope === 'team' && (!scope.actorId || !scope.teamId)) {
      throw appError('VALIDATION_ERROR', scope.actorId ? '请选择团队' : '需要登录');
    }
    const db = deps.db();
    const agent = agentRow(db, body.agentId);
    if (!agent || !scope.agents.has(body.agentId) || !visible(scope, agent.teamId)) {
      throw appError('NOT_FOUND', 'Agent 不存在或无权访问');
    }

    let accountRef = body.accountRef ?? '';
    let masked: string | null = null;
    if (body.credential) {
      if (!deps.vault) throw appError('INTERNAL', '凭据保险库未就绪');
      const ownerKey =
        body.scope === 'team' ? `team:${scope.teamId}` : `personal:${scope.actorId ?? 'local-user'}`;
      const key = deps.vault().create({
        provider: 'agent-connection',
        label: `${ownerKey}:wizard:${randomUUID()}`,
        secret: body.credential,
      });
      accountRef = key.id;
      masked = key.masked;
    } else if (deps.vault) {
      masked = deps.vault().get(accountRef).masked;
    }

    const connection = deps.service().bind({
      agentId: body.agentId,
      platformId: body.platformId,
      deviceId: body.deviceId,
      accountRef,
      sessionKey: body.sessionKey,
    });
    const view = readView(db, connection);
    if (!view) throw appError('NOT_FOUND', 'Agent 不存在或无权访问');
    deps.onUnverifiedConnection?.();
    return reply.status(201).send({
      ...view,
      mode: body.mode,
      credentialRef: accountRef,
      masked,
      probeStatus: 'unverified',
      scheduling: { paused: true, note: '未验证连接保存时已自动停用周期调度与派单' },
    });
  });

  app.get<{ Params: { id: string } }>('/api/agent-connections/:id', async (request, reply) => {
    return reply.send(requireVisible(request, deps, request.params.id));
  });

  /**
   * TAN-11108 (B08)：连接详情下的只读模型目录。
   * 复用 requireVisible 的团队/JWT 边界；只聚合已落库证据，不做上游探测。
   */
  app.get<{ Params: { id: string } }>('/api/agent-connections/:id/models', async (request, reply) => {
    const row = requireVisible(request, deps, request.params.id);
    return reply.send(readAgentConnectionModelCatalog(deps.db(), row));
  });

  // TAN-11073 (D06)：会话详情 + 断线时的原任务查询与恢复动作。
  app.get<{ Params: { id: string } }>('/api/agent-connections/:id/session', async (request, reply) => {
    const row = requireVisible(request, deps, request.params.id);
    let originalRun: OriginalRunView | null = null;
    if (row.lastRunId && deps.runs) {
      try {
        const run = deps.runs().get(row.lastRunId);
        originalRun = {
          id: run.id,
          issueId: run.issueId,
          state: run.state,
          exitCode: run.exitCode,
          errorCode: run.errorCode,
          errorMessage: run.errorMessage,
          startedAt: run.startedAt,
          finishedAt: run.finishedAt,
          workdir: run.workdir,
        };
      } catch {
        // 原任务已被清理：保留 null，由 recovery 给出明确恢复入口。
      }
    }
    return reply.send({ ...row, originalRun, recovery: classifyRecovery(row, originalRun) });
  });

  // D06：会话事件历史（运行日志的一部分）与该连接名下的 run 回执列表。
  app.get<{ Params: { id: string } }>('/api/agent-connections/:id/history', async (request, reply) => {
    const row = requireVisible(request, deps, request.params.id);
    return reply.send({ items: deps.service().history(row.id, 100) });
  });

  app.get<{ Params: { id: string } }>('/api/agent-connections/:id/runs', async (request, reply) => {
    const row = requireVisible(request, deps, request.params.id);
    return reply.send({ items: runsForConnection(deps, row) });
  });

  // D06：显式重新绑定原会话；只更新现有连接，返回 404 而不是静默新建。
  app.post<{ Params: { id: string } }>('/api/agent-connections/:id/rebind', async (request, reply) => {
    const parsed = RebindSchema.safeParse(request.body ?? {});
    if (!parsed.success) {
      throw appError('VALIDATION_ERROR', '上游会话 ID 不合法', parsed.error.issues);
    }
    const row = requireVisible(request, deps, request.params.id);
    const updated = deps.service().rebind({
      agentId: row.agentId,
      platformId: row.platformId,
      deviceId: row.deviceId,
      accountRef: row.accountRef,
      cwd: row.cwd,
      sessionKey: row.sessionKey,
      upstreamSessionId: parsed.data.upstreamSessionId,
    });
    return reply.send(readView(deps.db(), updated));
  });

  // D06：按原任务与原会话身份续接；sessionMode=resume 找不到原会话时直接失败，绝不新建。
  app.post<{ Params: { id: string } }>(
    '/api/agent-connections/:id/resume-original',
    async (request, reply) => {
      const row = requireVisible(request, deps, request.params.id);
      if (!row.upstreamSessionId) {
        throw appError('VALIDATION_ERROR', '缺少上游会话 ID，请先重新绑定原会话', {
          kind: 'rebind-required',
          action: 'rebind',
        });
      }
      if (!row.lastRunId || !deps.runs) {
        throw appError('NOT_FOUND', '未找到原任务回执，请先查找原任务', {
          kind: 'run-missing',
          action: 'lookup',
        });
      }
      let original: RunView;
      try {
        original = deps.runs().get(row.lastRunId);
      } catch {
        throw appError('NOT_FOUND', '原任务不存在或已被清理，请先查找原任务', {
          kind: 'run-missing',
          action: 'lookup',
        });
      }
      if (!original.issueId) {
        throw appError('VALIDATION_ERROR', '原任务未关联事项，无法续接', {
          kind: 'run-missing',
          action: 'lookup',
        });
      }
      try {
        const run = deps.runs().start(original.issueId, {
          agentId: row.agentId,
          repoPath: row.cwd || undefined,
          sessionKey: row.sessionKey,
          sessionMode: 'resume',
          deviceId: row.deviceId,
          accountRef: row.accountRef,
          platformId: row.platformId,
        });
        return reply.status(202).send(run);
      } catch (cause) {
        if (cause instanceof RunServiceError) {
          const code =
            cause.code === 'NOT_FOUND'
              ? 'NOT_FOUND'
              : cause.code === 'CONFLICT'
                ? 'CONFLICT'
                : 'VALIDATION_ERROR';
          throw appError(code, cause.message, cause.details);
        }
        throw cause;
      }
    },
  );
}
