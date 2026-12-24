import { desktopOverview, saveDesktopRows, readDesktopRows } from './desktop-overview.ts';
import type { DbHandle as OverviewDb } from '../../db/client.ts';
import { basename } from 'node:path';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { AppError, appError } from '../../http/errors.ts';
import { ChatAttachments, Upload } from '../chat/attachments.ts';
import { Id, Settings } from './contracts.ts';
import { PatrolReportSchema } from './report.ts';
import type { PatrolService } from './service.ts';
import { taskSummary } from './task-view.ts';

const Params = z.object({ teamId: Id, id: Id.optional() });
const LogQuery = z.object({ before: z.string().max(16).regex(/^[1-9]\d*$/).transform(Number).refine(Number.isSafeInteger) });
const EnabledState = z.object({ enabled: z.boolean() }).strict();
const PatrolName = z.object({ name: z.string().trim().min(1).max(80) }).strict();
const NewPatrol = z.object({ teamId: Id, requestId: z.uuid().optional(), name: z.string().trim().max(80).optional(), settings: Settings }).strict();
const CapacityPatch = z.object({
  automatic: z.boolean().optional(),
  teamLimit: z.number().int().nonnegative().nullable().optional(),
  devices: z.record(z.string(), z.number().int().nonnegative().nullable()).optional(),
}).strict();
const Feedback = z.object({
  text: z.string().trim().max(8000),
  attachments: z.array(Upload).max(20).default([]),
  archiveConfirmed: z.boolean().optional(),
}).strict().refine(({ text, attachments }) => text.length > 0 || attachments.length > 0);
const BlockerAction = z.object({
  action: z.enum(['retry', 'switch-model', 'retry-quota', 'repair-baseline', 'repair-merge',
    'reconnect-mcp', 'cancel-recovery']),
  model: Id.optional(),
}).strict();
const ConfigUpdate = z.object({
  // TAN-11189：配对客户端必须带 expectedVersion，旧版本不得覆盖较新的配置。
  expectedVersion: z.number().int().min(0),
  settings: Settings,
}).strict();
const Command = z.object({
  commandId: Id,
  type: z.enum(['start', 'pause', 'resume']),
  expectedVersion: z.number().int().min(0),
}).strict();
const CommandQuery = z.object({
  before: z.coerce.number().int().min(1).optional(),
  limit: z.coerce.number().int().min(1).max(100).optional(),
});
const LeaseTtl = z.object({ ttlSeconds: z.number().int().min(10).max(900).optional() }).strict();
const LeaseAck = z.object({
  status: z.enum(['applied', 'failed']).default('applied'),
  detail: z.string().trim().max(1000).optional(),
}).strict();
const LeaseParams = z.object({ teamId: Id, leaseId: Id, commandId: Id.optional() });
const Archive = z.object({ archived: z.boolean(), expectedVersion: z.number().int().min(0).optional() }).strict();

/**
 * TAN-11189：配对客户端能力声明。手机/PC 在发控制命令前先读这里，
 * 明确当前通道必须携带 patrolId（路径）、expectedVersion 和 commandId。
 */
export const PATROL_CLIENT_CAPABILITIES = {
  protocol: 'daxe.patrol.control',
  version: 2,
  capabilities: [
    'patrol.control.patrol-id',
    'patrol.command.expected-version',
    'patrol.command.idempotency',
    'patrol.lease.patrol-id',
    'patrol.report.patrol-id',
    'patrol.archive.soft',
    'patrol.archive.restore-paused',
    'patrol.blocker.receipt',
    'patrol.blocker.attribution',
  ],
  control: {
    requiresPatrolId: true,
    requiresExpectedVersion: true,
    requiresCommandId: true,
    commandTypes: ['start', 'pause', 'resume'],
    leaseTtlSeconds: { default: 90, min: 10, max: 900 },
  },
  archive: { soft: true, restoreState: 'paused', requiresExplicitPatrolId: true },
  blocker: {
    tool: 'resolve_patrol_blocker',
    permission: 'settings.update',
    statuses: ['submitted', 'reviewing', 'resolved', 'failed'],
    archiveConfirmedRequiresUserConsent: true,
  },
  endpoints: {
    capabilities: '/api/automation/patrol/capabilities',
    control: '/api/automation/patrol/:patrolId/control',
    config: 'PUT /api/automation/patrol/:patrolId/config',
    commands: 'POST /api/automation/patrol/:patrolId/commands',
    claim: 'POST /api/automation/patrol/:patrolId/leases/claim',
    heartbeat: 'POST /api/automation/patrol/:patrolId/leases/:leaseId/heartbeat',
    release: 'POST /api/automation/patrol/:patrolId/leases/:leaseId/release',
    ack: 'POST /api/automation/patrol/:patrolId/leases/:leaseId/commands/:commandId/ack',
    report: 'POST /api/automation/patrol/:patrolId/report',
    archive: 'PATCH /api/automation/patrol/:patrolId/archive',
  },
} as const;

export function registerPatrolRoutes(app: FastifyInstance, deps: {
  service: () => PatrolService;
  authorize: (request: FastifyRequest, teamId: string, permission: 'team.read' | 'settings.update' | 'run.execute') => string;
  desktop: (request: FastifyRequest) => boolean;
  /** AND-20: a verified mobile/user session may update config and issue control commands. */
  remote?: (request: FastifyRequest) => boolean;
  /** AND-20: resolve a paired PC from device token / JWT + device header for lease routes. */
  device?: (request: FastifyRequest) => { deviceId: string; teamId?: string | null } | null;
  dbPath: () => string;
  overviewDb?: () => OverviewDb;
  overviewDevice?: (request: FastifyRequest) => { deviceId: string; teamId?: string | null; ownerId?: string | null } | null;
}) {
  const path = '/api/automation/patrol/:teamId';
  function scope(request: FastifyRequest, write = false, allowRemote = false, allowArchived = false, allowMultiPatrolRead = false) {
    const parsed = Params.safeParse(request.params);
    if (!parsed.success) throw appError('VALIDATION_ERROR', '团队或事项编号无效');
    if (write && !deps.desktop(request) && !(allowRemote && deps.remote?.(request))) {
      throw appError('FORBIDDEN', '自动派单配置和运行仅限已授权的 Daxe 桌面端');
    }
    const { id } = parsed.data;
    // TAN-11189：路径优先当作轮巡 id；团队 id 只在该团队唯一轮巡时兼容。
    // 多轮巡时写操作/控制面仍由 resolvePatrol 直接 409 AMBIGUOUS_PATROL；
    // 只读聚合视图（如团队级日志分页/导出/事项时间轴）允许按团队 id 读取全部轮巡日志。
    let patrol;
    try {
      patrol = deps.service().resolvePatrol(parsed.data.teamId, { allowArchived });
    } catch (error) {
      const multiPatrolOk = !write && allowMultiPatrolRead && error instanceof AppError && error.code === 'CONFLICT';
      if (!(error instanceof AppError) || (error.code !== 'NOT_FOUND' && !multiPatrolOk)) throw error;
      patrol = null;
    }
    const teamId = patrol?.teamId ?? parsed.data.teamId;
    const actor = deps.authorize(request, teamId, write ? 'settings.update' : 'team.read');
    return { patrol, requestedId: parsed.data.teamId, patrolId: patrol?.id ?? parsed.data.teamId, teamId, id, actor };
  }
  function leaseScope(request: FastifyRequest) {
    const parsed = LeaseParams.safeParse(request.params);
    if (!parsed.success) throw appError('VALIDATION_ERROR', '电脑或租约编号无效');
    const device = deps.device?.(request);
    if (!device) throw appError('UNAUTHORIZED', '需要已配对的电脑身份');
    const patrol = deps.service().resolvePatrol(parsed.data.teamId);
    if (device.teamId !== patrol.teamId) throw appError('FORBIDDEN', '电脑不属于该团队');
    return { ...parsed.data, patrolId: patrol.id, teamId: patrol.teamId, deviceId: device.deviceId };
  }

  /**
   * 兼容首次配置：还没有任何轮巡时，PUT /:teamId 允许用团队 id 创建第一条。
   * 一旦该团队存在轮巡，多轮巡仍走 resolvePatrol 的 409，不会回退到隐式选择。
   */
  function scopeForCreate(request: FastifyRequest) {
    try {
      return scope(request, true, true);
    } catch (error) {
      if (!(error instanceof AppError) || error.code !== 'NOT_FOUND') throw error;
      const parsed = Params.safeParse(request.params);
      if (!parsed.success) throw appError('VALIDATION_ERROR', '团队编号无效');
      if (!deps.desktop(request) && !deps.remote?.(request)) {
        throw appError('FORBIDDEN', '自动派单配置和运行仅限已授权的 Daxe 桌面端');
      }
      const actor = deps.authorize(request, parsed.data.teamId, 'settings.update');
      return { patrol: null, patrolId: parsed.data.teamId, teamId: parsed.data.teamId, id: parsed.data.id, actor };
    }
  }

  // 能力声明允许已登录用户或已配对电脑读取；不返回设备密钥、租约或配置内容。
  for (const url of ['/api/automation/patrol/capabilities', '/api/automation/patrol/client-capabilities']) {
    app.get(url, async (_request, reply) => {
      reply.header('cache-control', 'no-store');
      return PATROL_CLIENT_CAPABILITIES;
    });
  }

  app.post('/api/automation/patrol-desktop', async request => {
    const device = deps.overviewDevice?.(request);
    if (!device?.ownerId || !device.teamId || !deps.overviewDb) throw appError('UNAUTHORIZED', '需要配对电脑凭据');
    const parsed = desktopOverview.safeParse(request.body);
    if (!parsed.success) throw appError('VALIDATION_ERROR', '轮巡摘要格式无效');
    if (device.teamId !== parsed.data.teamId) throw appError('FORBIDDEN', '电脑不属于该团队');
    const db = deps.overviewDb();
    if (!db.sqlite.prepare('SELECT 1 FROM memberships WHERE team_id=? AND user_id=?').get(device.teamId, device.ownerId))
      throw appError('FORBIDDEN', '电脑账号不属于该团队');
    saveDesktopRows(db, device.deviceId, device.ownerId, parsed.data);
    return { accepted: parsed.data.items.length };
  });
  app.get('/api/automation/patrol', async (request, reply) => {
    reply.header('cache-control', 'no-store');
    const service = deps.service();
    const archived = (request.query as { archived?: string }).archived === 'true';
    const items = service.configuredPatrols(archived).flatMap<Record<string, unknown>>((patrol) => {
      try {
        deps.authorize(request, patrol.teamId, 'team.read');
      } catch (error) {
        if (error instanceof AppError && (error.code === 'FORBIDDEN' || error.code === 'NOT_FOUND')) return [];
        throw error;
      }
      if (archived) return [{ id: patrol.id, teamId: patrol.teamId, teamName: patrol.teamName,
        name: patrol.name || '项目轮巡 · ' + patrol.id.slice(0, 8), archived: true }];
      const overview = service.overview(patrol.id);
      return overview ? [{ teamId: patrol.teamId, teamName: patrol.teamName, ...overview }] : [];
    });
    const team = request.headers['x-daex-team'];
    if (deps.overviewDb && typeof team === 'string' && team && !deps.desktop(request)) {
      const actor = deps.authorize(request, team, 'team.read');
      const existing = new Set(items.filter(item => item['teamId'] === team).map(item => item['id']));
      for (const row of readDesktopRows(deps.overviewDb(), team, actor, archived)) {
        if (!existing.has(row.id)) items.push({ ...row, id: 'desktop:' + row.deviceId + ':' + row.id });
      }
    }
    return { items };
  });

  app.get('/api/automation/patrol-repositories/:teamId/:projectId', async (request, reply) => {
    const params = z.object({ teamId: Id, projectId: Id }).safeParse(request.params);
    if (!params.success) throw appError('VALIDATION_ERROR', '团队或项目编号无效');
    const { teamId, projectId } = params.data;
    const actor = deps.authorize(request, teamId, 'team.read');
    reply.header('cache-control', 'no-store');
    return deps.service().projectRepositoryOptions(teamId, actor, projectId);
  });

  app.post('/api/automation/patrols', async (request) => {
    if (!deps.desktop(request)) throw appError('FORBIDDEN', '自动派单配置和运行仅限已授权的 Daxe 桌面端');
    const parsed = NewPatrol.safeParse(request.body);
    if (!parsed.success) throw appError('VALIDATION_ERROR', '新轮巡配置无效，请检查名称、智能体、档位和项目。');
    const actor = deps.authorize(request, parsed.data.teamId, 'settings.update');
    const service = deps.service();
    await service.checkNewPatrolRepositoryOptions(parsed.data.teamId, actor, parsed.data.settings, parsed.data.requestId);
    const config = service.createPatrol(parsed.data.teamId, actor, { requestId: parsed.data.requestId, name: parsed.data.name, settings: parsed.data.settings });
    if (config?.settings.enabled) void service.tick(config.id).catch(() => undefined);
    return { id: config?.id, name: config?.name, settings: config?.settings };
  });

  app.patch(path + '/archive', async request => {
    const { patrolId, actor } = scope(request, true, false, true);
    const body = Archive.safeParse(request.body);
    if (!body.success) throw appError('VALIDATION_ERROR', '请指定归档或恢复');
    return deps.service().setArchived(patrolId, actor, body.data.archived, body.data.expectedVersion);
  });

  app.patch(path + '/name', async (request) => {
    const { patrolId, actor } = scope(request, true);
    const parsed = PatrolName.safeParse(request.body);
    if (!parsed.success) throw appError('VALIDATION_ERROR', '轮巡名称无效');
    const config = deps.service().renamePatrol(patrolId, actor, parsed.data.name);
    return { id: config?.id, name: config?.name };
  });

  app.patch(path + '/capacity', async (request) => {
    const { patrolId, actor } = scope(request, true);
    const parsed = CapacityPatch.safeParse(request.body);
    if (!parsed.success) throw appError('VALIDATION_ERROR', '并发配置无效');
    const config = deps.service().updateCapacity(patrolId, actor, parsed.data);
    return { settings: config?.settings };
  });

  app.get(path, async (request, reply) => {
    const { patrol, patrolId, requestedId, teamId } = scope(request, false, false, false, true);
    const service = deps.service();
    // No selected patrol: the board polls a team-wide, read-only snapshot.
    // Leave commands, settings, lease and control state scoped to explicit IDs.
    if (!patrol && service.configuredPatrols(false).some(item => item.teamId === teamId)) {
      reply.header('cache-control', 'no-store');
      const archived = new Set(service.configuredPatrols(true).filter(item => item.teamId === teamId).map(item => item.id));
      return { id: null, settings: null, name: '', nextAt: null, projects: service.projects(teamId),
        milestones: service.milestones(teamId), tasks: service.tasks(teamId).filter(task => !task.patrolId || !archived.has(task.patrolId)).map(task =>
          service.taskView(task)),
        ...service.logPage(teamId) };
    }
    const config = service.config(patrolId);
    const control = service.control.snapshot(patrolId);
    const localTasks = service.tasksForPatrol(patrolId);
    const remote = localTasks.length ? null : service.remoteReport(patrolId);
    const logs = service.logPage(requestedId);
    reply.header('cache-control', 'no-store');
    return { settings: config?.settings ?? null, name: config?.name ?? '', id: config?.id ?? null,
      nextAt: remote?.nextAt ?? config?.nextAt ?? null, capacity: service.capacityViews(patrolId),
      version: control.version, state: control.state, waitingForComputer: control.waitingForComputer, lease: control.lease,
      commands: control.commands, latestCommand: control.latestCommand,
      projects: service.projects(patrolId), milestones: service.milestones(patrolId),
      tasks: localTasks.length ? localTasks.map((task) => service.taskView(task))
        : remote?.tasks ?? [],
      signals: service.signals(patrolId), health: service.lineHealth(patrolId), quota: service.quotaStatus(patrolId),
      finalVerification: config && deps.desktop(request) ? service.finalVerification(config, localTasks) : undefined,
      baselineRepairs: service.baselineRepairViews(teamId),
      overlap: service.overlapState(patrolId), ...logs };
  });
  app.get(path + '/control', async (request, reply) => {
    const { patrolId } = scope(request);
    const service = deps.service();
    const control = service.control.snapshot(patrolId);
    reply.header('cache-control', 'no-store');
    return { ...control, projects: service.projects(patrolId), milestones: service.milestones(patrolId),
      scopeIssueCount: control.config ? service.scopeIssues(patrolId, control.config.settings).length : 0 };
  });
  app.get(path + '/commands', async (request, reply) => {
    const { patrolId } = scope(request);
    const query = CommandQuery.safeParse(request.query ?? {});
    if (!query.success) throw appError('VALIDATION_ERROR', '命令分页参数无效');
    reply.header('cache-control', 'no-store');
    return deps.service().control.commands(patrolId, query.data.before, query.data.limit);
  });
  app.get(path + '/health', async (request, reply) => {
    const { patrolId } = scope(request);
    reply.header('cache-control', 'no-store');
    return { items: deps.service().lineHealth(patrolId) };
  });
  // TAN-11165：验证缓存冷/热耗时、命中率与最近事件，供验收和排障查看。
  app.get(path + '/verification-cache', async (request, reply) => {
    scope(request);
    reply.header('cache-control', 'no-store');
    return deps.service().verificationCache();
  });
  app.get(path + '/scope', async (request, reply) => {
    const { patrolId } = scope(request);
    const service = deps.service();
    const settings = service.config(patrolId)?.settings;
    reply.header('cache-control', 'no-store');
    return { items: settings ? service.orderedScopeIssues(patrolId, settings) : [] };
  });
  app.get(path + '/queue', async (request, reply) => {
    const { patrolId } = scope(request);
    reply.header('cache-control', 'no-store');
    return deps.service().queue(patrolId) ?? { generatedAt: null, executable: [], waiting: [], cycles: [] };
  });
  app.put(path, async (request) => {
    const { patrolId, actor } = scopeForCreate(request);
    const parsed = Settings.safeParse(request.body);
    if (!parsed.success) throw appError('VALIDATION_ERROR', '自动派单配置无效，请检查智能体、档位和项目。');
    const service = deps.service();
    const result = service.save(patrolId, actor, parsed.data);
    if (parsed.data.enabled) void service.tick(patrolId).catch(() => undefined);
    return { settings: result?.settings };
  });
  app.put(path + '/config', async (request) => {
    const { patrolId, actor } = scopeForCreate(request);
    const parsed = ConfigUpdate.safeParse(request.body);
    if (!parsed.success) throw appError('VALIDATION_ERROR', '轮巡配置无效，请检查范围、间隔、调度、执行和审核配置。');
    return deps.service().control.updateConfig(patrolId, actor, parsed.data.settings, parsed.data.expectedVersion);
  });
  app.post(path + '/commands', async (request, reply) => {
    const { patrolId, actor } = scope(request, true, true);
    const parsed = Command.safeParse(request.body);
    if (!parsed.success) throw appError('VALIDATION_ERROR', '轮巡命令无效，请提供 commandId 和 start/pause/resume 类型。');
    const result = deps.service().control.command(patrolId, actor, parsed.data);
    return reply.status(result.replayed ? 200 : 201).send(result);
  });
  app.post(path + '/leases/claim', async (request, reply) => {
    const device = deps.device?.(request);
    if (!device) throw appError('UNAUTHORIZED', '需要已配对的电脑身份');
    const patrol = deps.service().resolvePatrol(String((request.params as { teamId?: string }).teamId ?? ''));
    if (device.teamId !== patrol.teamId) throw appError('FORBIDDEN', '电脑不属于该团队');
    const parsed = LeaseTtl.safeParse(request.body ?? {});
    if (!parsed.success) throw appError('VALIDATION_ERROR', '租约时长无效');
    const result = deps.service().control.claimLease(patrol.id, device.deviceId, parsed.data.ttlSeconds);
    return reply.status(result.created ? 201 : 200).send(result);
  });
  app.post(path + '/leases/:leaseId/heartbeat', async (request) => {
    const { patrolId, leaseId, deviceId } = leaseScope(request);
    const parsed = LeaseTtl.safeParse(request.body ?? {});
    if (!parsed.success) throw appError('VALIDATION_ERROR', '租约时长无效');
    return deps.service().control.heartbeatLease(patrolId, leaseId, deviceId, parsed.data.ttlSeconds);
  });
  app.post(path + '/leases/:leaseId/release', async (request) => {
    const { patrolId, leaseId, deviceId } = leaseScope(request);
    return deps.service().control.releaseLease(patrolId, leaseId, deviceId);
  });
  app.post(path + '/leases/:leaseId/commands/:commandId/ack', async (request) => {
    const { patrolId, leaseId, commandId, deviceId } = leaseScope(request);
    if (!commandId) throw appError('VALIDATION_ERROR', '命令编号无效');
    const parsed = LeaseAck.safeParse(request.body ?? {});
    if (!parsed.success) throw appError('VALIDATION_ERROR', '命令确认内容无效');
    return deps.service().control.ackCommand(patrolId, leaseId, deviceId, commandId, parsed.data);
  });
  // AND-21：只有当前持有执行租约的电脑能回传状态与日志，避免旧执行器迟到覆盖。
  app.post(path + '/report', { bodyLimit: 8 * 1024 * 1024 }, async (request) => {
    const device = deps.device?.(request);
    if (!device) throw appError('UNAUTHORIZED', '需要已配对的电脑身份');
    const service = deps.service();
    const patrol = service.resolvePatrol(String((request.params as { teamId?: string }).teamId ?? ''));
    if (device.teamId !== patrol.teamId) throw appError('FORBIDDEN', '电脑不属于该团队');
    const lease = service.control.currentLease(patrol.id);
    if (!lease || lease.deviceId !== device.deviceId) {
      throw appError('CONFLICT', '执行租约不在本机，不能回传轮巡状态', { code: 'LEASE_REQUIRED' });
    }
    const parsed = PatrolReportSchema.safeParse(request.body);
    if (!parsed.success) throw appError('VALIDATION_ERROR', '轮巡回传内容无效');
    return { ok: true, ...service.saveReport(patrol.id, device.deviceId, {
      ...parsed.data, deviceId: device.deviceId,
    }) };
  });
  app.post(path + '/verify', async (request, reply) => {
    const { patrolId, teamId, actor } = scope(request, true);
    deps.authorize(request, teamId, 'run.execute');
    if (request.body != null && !z.object({}).strict().safeParse(request.body).success) {
      throw appError('VALIDATION_ERROR', '验证只使用轮巡记录的仓库与项目脚本');
    }
    return reply.status(202).send(deps.service().startFinalVerification(patrolId, actor));
  });
  app.post(path + '/tick', async (request) => {
    const { patrolId } = scope(request, true);
    return { started: await deps.service().tick(patrolId, true) };
  });
  app.patch(path + '/state', async (request) => {
    const { patrolId, actor } = scope(request, true);
    const parsed = EnabledState.safeParse(request.body);
    if (!parsed.success) throw appError('VALIDATION_ERROR', '轮巡启停状态无效');
    const result = deps.service().setEnabled(patrolId, actor, parsed.data.enabled);
    return { settings: result.settings, changed: result.changed, nextAt: result.nextAt };
  });
  app.post(path + '/quota/retry', async (request) => {
    const { patrolId, actor } = scope(request, true);
    return deps.service().retryQuota(patrolId, actor);
  });
  app.get(path + '/models/:id', async (request) => {
    const { patrolId, actor, id } = scope(request, false, false, false, true);
    return deps.service().models(patrolId, actor, id!);
  });
  app.get(path + '/status', async (request, reply) => {
    const { patrol, patrolId, teamId } = scope(request, false, false, false, true);
    reply.header('cache-control', 'no-store');
    const service = deps.service();
    const localTasks = patrol ? service.tasksForPatrol(patrolId) : service.tasks(teamId);
    const remote = localTasks.length || !patrol ? null : service.remoteReport(patrolId);
    const patrolItems = localTasks.length
      ? localTasks.filter((task) => task.phase !== 'done')
        .map((task) => service.taskView(task))
      : (remote?.tasks ?? []).filter((task) => task.phase !== 'done');
    const config = patrol ? service.config(patrolId) : null;
    const scopeIds = config ? new Set(service.scopeIssues(patrolId, config.settings).map(({ issueId }) => issueId)) : null;
    const runs = service.runningIssues(patrol ? patrolId : teamId)
      .filter((run) => !scopeIds || scopeIds.has(run.issueId))
      .map((run) => ({ ...run, phase: 'working', active: true, repairs: 0, blocker: null, queued: false }));
    return { items: [...patrolItems, ...runs] };
  });
  app.get(path + '/logs', async (request, reply) => {
    const { requestedId } = scope(request, false, false, false, true);
    const query = LogQuery.safeParse(request.query);
    if (!query.success) throw appError('VALIDATION_ERROR', '日志编号必须是正整数');
    reply.header('cache-control', 'no-store');
    return deps.service().logPage(requestedId, query.data.before);
  });
  // 事项时间轴：悬停轮巡状态时展示该事项从最开始到现在的全部记录。
  app.get(path + '/issues/:id/timeline', async (request, reply) => {
    const { requestedId, id } = scope(request, false, false, false, true);
    if (!id) throw appError('VALIDATION_ERROR', '事项编号无效');
    reply.header('cache-control', 'no-store');
    return deps.service().issueTimeline(requestedId, id);
  });
  app.get(path + '/log', async (request, reply) => {
    const { requestedId } = scope(request, false, false, false, true);
    const service = deps.service();
    const filename = basename(service.logFile(requestedId));
    return reply.header('cache-control', 'no-store').send({ filename,
      content: service.logs(requestedId).reverse().map((row) => JSON.stringify(row)).join('\n') + '\n' });
  });
  app.post(path + '/blockers/:id/answer', async (request) => {
    const { patrolId, id } = scope(request, true);
    return deps.service().answerQuestion(patrolId, id!, request.body);
  });

  app.post(path + '/blockers/:id/cancel', async (request, reply) => {
    const { patrolId, id } = scope(request, true);
    return reply.status(202).send(taskSummary(deps.service().cancelRecovery(patrolId, id!)));
  });
  app.post(path + '/blockers/:id/actions', async (request, reply) => {
    const { patrolId, id, actor } = scope(request, true);
    const parsed = BlockerAction.safeParse(request.body ?? {});
    if (!parsed.success) throw appError('VALIDATION_ERROR', '请选择有效的推荐解决方案');
    return reply.status(202).send(await deps.service().runBlockerAction(
      patrolId, id!, actor, parsed.data.action, { model: parsed.data.model },
    ));
  });
  app.post(path + '/tasks/:id/cancel', async (request, reply) => {
    const { patrolId, id } = scope(request, true);
    return reply.status(202).send(taskSummary(deps.service().cancelExecution(patrolId, id!)));
  });
  app.post(path + '/blockers/:id', { bodyLimit: 120 * 1024 * 1024 }, async (request, reply) => {
    const { patrolId, id } = scope(request, true);
    const service = deps.service();
    const config = service.config(patrolId);
    const task = service.task(patrolId, id!);
    if (!config || task?.phase !== 'blocked') throw appError('NOT_FOUND', '阻塞事项不存在');
    if (task.resolution && task.resolutionReceipt?.status !== 'failed' &&
      task.resolutionReceipt?.status !== 'resolved') throw appError('CONFLICT', '处理说明已在队列中');
    const parsed = Feedback.safeParse(request.body);
    if (!parsed.success) throw appError('VALIDATION_ERROR', '请输入处理说明或添加有效的文件');
    const prepared = await new ChatAttachments(deps.dbPath(), config.settings.dispatch.agentId)
      .prepare(parsed.data.text, parsed.data.attachments);
    const queued = service.queueResolution(patrolId, id!, { text: prepared.text, images: prepared.imagePaths,
      names: prepared.attached.map(({ name }) => name), archiveConfirmed: parsed.data.archiveConfirmed });
    return reply.status(202).send(taskSummary(queued));
  });
}
