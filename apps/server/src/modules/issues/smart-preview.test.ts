/**
 * TAN-11187 / M7-6：手机智能拆分预览、模型推荐与确认建单授权通道。
 *
 * 覆盖验收：
 * - 能力发现 / 版本兼容 / 无在线电脑 / 越权（手机不得用设备凭据或 MCP key）；
 * - 预览零业务写入、重连重放、取消、超时、去重；
 * - 推荐越界、环形依赖、重复确认只生成一组；
 * - 手机与电脑可按同一编号查询，回执只含真实模型 ID 与候选顺序。
 */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test, { type TestContext } from 'node:test';
import Fastify from 'fastify';
import { openDatabase, closeDatabase } from '../../db/client.ts';
import { migrateDatabase } from '../../db/migrate.ts';
import { appError, registerErrorHandling } from '../../http/errors.ts';
import { AuthService } from '../auth/service.ts';
import { DeviceService } from '../devices/service.ts';
import { TeamError, TeamsService } from '../teams/service.ts';
import { IssueService } from './service.ts';
import { registerSmartIssues } from './smart.ts';
import {
  registerSmartPreviewRoutes,
  SmartPreviewCloudExecutor,
  type SmartPreviewRequest,
} from './smart-preview.ts';

type Ctx = {
  db: ReturnType<typeof openDatabase>;
  app: ReturnType<typeof Fastify>;
  auth: AuthService;
  devices: DeviceService;
  teamId: string;
  ownerId: string;
  otherId: string;
  deviceId: string;
  deviceToken: string;
  agentId: string;
  localAgentId: string;
  ownerToken: string;
  clock: { value: number };
};

const PASSWORD = 'Passw0rd!1234';

async function user(auth: AuthService, email: string) {
  await auth.syncCentralIdentity({ email, password: PASSWORD, emailVerified: true, name: email });
  const login = await auth.login({ email, password: PASSWORD });
  return { id: login.user.id, bearer: `Bearer ${login.tokens.accessToken}` };
}

function row(title: string, dependsOn: number[] = [], candidate = 1) {
  return {
    title,
    development: `实现${title}`,
    tests: `验证${title}`,
    acceptance: `验收${title}`,
    milestone: '交付',
    candidate,
    reason: '能力匹配',
    dependsOn,
  };
}

async function setup(t: TestContext): Promise<Ctx> {
  const db = openDatabase(':memory:');
  migrateDatabase(db);
  const app = Fastify();
  registerErrorHandling(app);
  t.after(async () => {
    await app.close();
    closeDatabase(db);
  });
  const auth = new AuthService(db, { secret: 'tan11187-smart-preview-secret-0123456789' });
  const owner = await user(auth, 'owner@tan11187.test');
  const other = await user(auth, 'other@tan11187.test');
  const teams = new TeamsService(db);
  const team = teams.createTeam(owner.id, { name: '智能预览', key: 'SPV' });
  db.sqlite
    .prepare('INSERT INTO projects (id, name, slug, team_id) VALUES (?, ?, ?, ?)')
    .run('pr-1', '手机协同', 'smart-preview', team.id);

  const clock = { value: Date.parse('2026-12-16T10:00:00.000Z') };
  const devices = new DeviceService(db, { now: () => clock.value });
  const registered = devices.register(
    {
      fingerprint: 'tan11187-pc',
      name: '开发机',
      version: '0.2.27',
      teamId: team.id,
    },
    { ownerId: owner.id, teamId: team.id, teamIds: [team.id] },
  );
  devices.connect(registered.device.id, 'cn-tan11187', { ttlMs: 3_600_000 });
  devices.recordLocalAgentReport(registered.device.id, [
    {
      localAgentId: 'local-planner',
      name: '本机 DSH',
      adapterType: 'dsh',
      teamId: team.id,
      enabled: true,
      status: 'ok',
      models: ['deepseek-v4.1-flash', 'deepseek-v4.1-pro'],
      defaultModel: 'deepseek-v4.1-flash',
      login: 'logged-in',
    },
    {
      localAgentId: 'local-wb',
      name: '本机 WorkBuddy',
      adapterType: 'workbuddy',
      teamId: team.id,
      enabled: true,
      status: 'ok',
      models: ['hy4-flash'],
      login: 'logged-in',
    },
  ]);
  const capability = devices
    .listAgentCapabilities(registered.device.id)
    .find((item) => item.localAgentId === 'local-planner');
  assert.ok(capability?.agentId, '设备能力快照应绑定云端智能体 ID');

  const authorize = (
    request: { headers: Record<string, unknown> },
    teamId: string,
    permission: 'issue.write' | 'run.execute',
  ): string => {
    const raw = request.headers['authorization'];
    const match = /^Bearer\s+(\S+)$/i.exec(typeof raw === 'string' ? raw : '');
    if (!match?.[1]) throw appError('UNAUTHORIZED', '请先登录 Daxe');
    let actorId: string;
    try {
      actorId = auth.me(match[1]).user.id;
    } catch {
      throw appError('UNAUTHORIZED', '登录态无效');
    }
    try {
      new TeamsService(db).requirePermission(teamId, actorId, permission);
    } catch (error) {
      if (error instanceof TeamError) {
        throw appError(error.status === 404 ? 'NOT_FOUND' : 'FORBIDDEN', error.message);
      }
      throw error;
    }
    return actorId;
  };

  registerSmartIssues(app, {
    db: () => db,
    issues: () => new IssueService(db),
    authorize,
    devices: () => devices,
    desktop: () => false,
    catalog: async () => ({ name: '本机 DSH', models: [] }),
    draft: async () => JSON.stringify({ size: 'local', issues: [row('不会用到')] }),
  });
  registerSmartPreviewRoutes(app, {
    db: () => db,
    devices: () => devices,
    authorize,
    now: () => clock.value,
    timeoutMs: 60_000,
    leaseMs: 5_000,
  });

  return {
    db,
    app,
    auth,
    devices,
    teamId: team.id,
    ownerId: owner.id,
    otherId: other.id,
    deviceId: registered.device.id,
    deviceToken: registered.deviceToken,
    agentId: capability.agentId!,
    localAgentId: 'local-planner',
    ownerToken: owner.bearer,
    clock,
  };
}

function counts(ctx: Ctx) {
  const count = (table: string) =>
    (ctx.db.sqlite.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number }).n;
  return {
    projects: count('projects'),
    milestones: count('milestones'),
    issues: count('issues'),
    relations: count('issue_relations'),
    runs: count('runs'),
  };
}

function previewBody(ctx: Ctx, patch: Partial<SmartPreviewRequest> = {}): SmartPreviewRequest {
  return {
    deviceId: ctx.deviceId,
    agentId: ctx.agentId,
    localAgentId: ctx.localAgentId,
    model: 'deepseek-v4.1-flash',
    projectId: 'pr-1',
    candidates: [{ agentId: ctx.agentId, model: 'deepseek-v4.1-pro', deviceId: ctx.deviceId }],
    requirement: '为手机提供智能拆分预览与确认建单',
    size: 'auto',
    strategy: 'standard',
    ...patch,
  };
}

const mobile = (ctx: Ctx, suffix: string) => `/api/smart-issues/${ctx.teamId}${suffix}`;

test('能力发现、版本兼容与手机鉴权边界', async (t) => {
  const ctx = await setup(t);
  const discovery = await ctx.app.inject({
    method: 'GET',
    url: mobile(ctx, '/capabilities'),
    headers: { authorization: ctx.ownerToken },
  });
  assert.equal(discovery.statusCode, 200, discovery.body);
  const body = discovery.json() as {
    protocol: { version: number; minDeviceVersion: string };
    strategies: string[];
    devices: Array<{
      id: string;
      compatible: boolean;
      agents: Array<{ localAgentId: string; models: Array<{ id: string }> }>;
    }>;
  };
  assert.equal(body.protocol.version, 1);
  assert.deepEqual(body.strategies, ['standard', 'fast', 'economy']);
  assert.equal(body.devices[0]!.id, ctx.deviceId);
  assert.equal(body.devices[0]!.compatible, true);
  const planner = body.devices[0]!.agents.find((agent) => agent.localAgentId === ctx.localAgentId);
  assert.deepEqual(
    planner?.models.map((model) => model.id),
    ['deepseek-v4.1-flash', 'deepseek-v4.1-pro'],
  );

  // 手机不得用设备凭据冒充桌面，也不得用 MCP key 换登录态。
  const deviceOnly = await ctx.app.inject({
    method: 'GET',
    url: mobile(ctx, '/capabilities'),
    headers: { 'x-daex-device-token': ctx.deviceToken },
  });
  assert.equal(deviceOnly.statusCode, 403, deviceOnly.body);
  const mcpOnly = await ctx.app.inject({
    method: 'GET',
    url: mobile(ctx, '/capabilities'),
    headers: { 'x-daex-mcp-key': 'mcp-key-not-a-user' },
  });
  assert.equal(mcpOnly.statusCode, 403, mcpOnly.body);
  const anonymous = await ctx.app.inject({ method: 'GET', url: mobile(ctx, '/capabilities') });
  assert.equal(anonymous.statusCode, 401, anonymous.body);

  // 版本低于协议下限：兼容标记明确，预览被拒。
  ctx.db.sqlite.prepare('UPDATE devices SET version = ? WHERE id = ?').run('0.1.9', ctx.deviceId);
  const unsupported = await ctx.app.inject({
    method: 'GET',
    url: mobile(ctx, '/capabilities'),
    headers: { authorization: ctx.ownerToken },
  });
  assert.equal(unsupported.statusCode, 200, unsupported.body);
  assert.equal(
    (unsupported.json() as { devices: Array<{ compatible: boolean; incompatibility: string }> })
      .devices[0]!.compatible,
    false,
  );
  const rejected = await ctx.app.inject({
    method: 'POST',
    url: mobile(ctx, '/previews'),
    headers: { authorization: ctx.ownerToken },
    payload: previewBody(ctx),
  });
  assert.equal(rejected.statusCode, 409, rejected.body);
  ctx.db.sqlite.prepare('UPDATE devices SET version = ? WHERE id = ?').run('0.2.27', ctx.deviceId);

  // 无在线电脑：守卫返回 DEVICE_OFFLINE，不落任何业务数据。
  ctx.devices.disconnect(ctx.deviceId, 'cn-tan11187', 4000, 'test');
  const offline = await ctx.app.inject({
    method: 'POST',
    url: mobile(ctx, '/previews'),
    headers: { authorization: ctx.ownerToken },
    payload: previewBody(ctx),
  });
  assert.equal(offline.statusCode, 409, offline.body);
  assert.equal((offline.json() as { error: { code: string } }).error.code, 'DEVICE_OFFLINE');
  assert.deepEqual(counts(ctx), {
    projects: 1,
    milestones: 0,
    issues: 0,
    relations: 0,
    runs: 0,
  });
  ctx.devices.connect(ctx.deviceId, 'cn-tan11187-2', { ttlMs: 3_600_000 });

  // 非团队成员越权；同团队 viewer 也没有 issue.write/run.execute。
  const outsider = await ctx.app.inject({
    method: 'GET',
    url: mobile(ctx, '/capabilities'),
    headers: {
      authorization: `Bearer ${(await ctx.auth.login({ email: 'other@tan11187.test', password: PASSWORD })).tokens.accessToken}`,
    },
  });
  assert.ok(outsider.statusCode === 403 || outsider.statusCode === 404, outsider.body);
  const viewer = await user(ctx.auth, 'viewer@tan11187.test');
  const now = new Date().toISOString();
  ctx.db.sqlite
    .prepare(
      'INSERT INTO memberships (team_id, user_id, role, created_at, updated_at) VALUES (?, ?, ?, ?, ?)',
    )
    .run(ctx.teamId, viewer.id, 'viewer', now, now);
  const denied = await ctx.app.inject({
    method: 'POST',
    url: mobile(ctx, '/previews'),
    headers: { authorization: viewer.bearer },
    payload: previewBody(ctx),
  });
  assert.equal(denied.statusCode, 403, denied.body);
});

test('预览零写入、重连重放、去重与手机/电脑同编号查询', async (t) => {
  const ctx = await setup(t);
  const before = counts(ctx);
  const requestId = randomUUID();
  const created = await ctx.app.inject({
    method: 'POST',
    url: mobile(ctx, '/previews'),
    headers: { authorization: ctx.ownerToken },
    payload: { ...previewBody(ctx), requestId },
  });
  assert.equal(created.statusCode, 202, created.body);
  const queued = created.json() as {
    requestId: string;
    previewId: string;
    status: string;
    candidates: Array<{ order: number; model: string; agentId: string }>;
  };
  assert.equal(queued.requestId, requestId);
  assert.equal(queued.previewId, requestId);
  assert.equal(queued.status, 'queued');
  assert.equal(queued.candidates[0]!.order, 1);
  assert.equal(queued.candidates[0]!.model, 'deepseek-v4.1-pro');
  assert.deepEqual(counts(ctx), before, '预览不得创建项目/里程碑/事项/依赖/派单');

  // 电脑掉线后手机重试同一 requestId：直接返回原任务，不因目标离线再报错，
  // 也不会生成第二个预览任务。
  ctx.devices.disconnect(ctx.deviceId, 'cn-tan11187', 4000, 'reconnect-test');
  const retryOffline = await ctx.app.inject({
    method: 'POST',
    url: mobile(ctx, '/previews'),
    headers: { authorization: ctx.ownerToken },
    payload: { ...previewBody(ctx), requestId },
  });
  assert.equal(retryOffline.statusCode, 200, retryOffline.body);
  assert.equal((retryOffline.json() as { previewId: string }).previewId, requestId);
  ctx.devices.connect(ctx.deviceId, 'cn-tan11187-3', { ttlMs: 3_600_000 });

  // 手机断线后按同一编号查询仍拿到同一任务。
  const queried = await ctx.app.inject({
    method: 'GET',
    url: mobile(ctx, `/previews/${requestId}`),
    headers: { authorization: ctx.ownerToken },
  });
  assert.equal(queried.statusCode, 200, queried.body);
  assert.equal((queried.json() as { status: string }).status, 'queued');

  // 电脑领取：回执带真实模型 ID、候选顺序和规划提示，不含设备凭据。
  const claimed = await ctx.app.inject({
    method: 'POST',
    url: '/api/smart-preview/cloud/claim',
    headers: { 'x-daex-device-token': ctx.deviceToken },
    payload: { teamId: ctx.teamId, claimId: 'pc-claim-1', limit: 2, protocolVersion: 1 },
  });
  assert.equal(claimed.statusCode, 200, claimed.body);
  const claim = claimed.json() as {
    items: Array<{
      previewId: string;
      actorId: string;
      model: string;
      prompt: string;
      candidates: Array<{ order: number; model: string }>;
      resume: boolean;
    }>;
  };
  assert.equal(claim.items.length, 1);
  assert.equal(claim.items[0]!.previewId, requestId);
  assert.equal(claim.items[0]!.actorId, ctx.ownerId);
  assert.equal(claim.items[0]!.model, 'deepseek-v4.1-flash');
  assert.equal(claim.items[0]!.candidates[0]!.model, 'deepseek-v4.1-pro');
  assert.match(claim.items[0]!.prompt, /为手机提供智能拆分预览/);
  assert.ok(!claimed.body.includes(ctx.deviceToken), '领取回执不得包含设备凭据');

  // 同一 claimId 重连只续领（resume），不会生成第二个任务。
  const resumed = await ctx.app.inject({
    method: 'POST',
    url: '/api/smart-preview/cloud/claim',
    headers: { 'x-daex-device-token': ctx.deviceToken },
    payload: { teamId: ctx.teamId, claimId: 'pc-claim-1' },
  });
  assert.equal(resumed.statusCode, 200, resumed.body);
  const resume = resumed.json() as { items: Array<{ previewId: string; resume: boolean }> };
  assert.equal(resume.items.length, 1);
  assert.equal(resume.items[0]!.previewId, requestId);
  assert.equal(resume.items[0]!.resume, true);
  assert.equal(counts(ctx).issues, 0);

  const plan = {
    size: 'flow',
    issues: [row('接口'), row('客户端', [1]), row('服务端', [1])],
  };
  const result = await ctx.app.inject({
    method: 'POST',
    url: `/api/smart-preview/cloud/previews/${requestId}/result`,
    headers: { 'x-daex-device-token': ctx.deviceToken },
    payload: {
      teamId: ctx.teamId,
      claimId: 'pc-claim-1',
      status: 'succeeded',
      plan,
      milestones: ['交付'],
    },
  });
  assert.equal(result.statusCode, 200, result.body);
  const receipt = result.json() as {
    duplicate: boolean;
    receipt: { status: string; plan: { issues: unknown[] }; candidates: Array<{ order: number }> };
  };
  assert.equal(receipt.duplicate, false);
  assert.equal(receipt.receipt.status, 'succeeded');
  assert.equal(receipt.receipt.plan.issues.length, 3);
  assert.equal(receipt.receipt.candidates[0]!.order, 1);

  // 相同结果重放只返回 duplicate；手机仍能按同一编号读回结构化计划。
  const replay = await ctx.app.inject({
    method: 'POST',
    url: `/api/smart-preview/cloud/previews/${requestId}/result`,
    headers: { 'x-daex-device-token': ctx.deviceToken },
    payload: {
      teamId: ctx.teamId,
      claimId: 'pc-claim-1',
      status: 'succeeded',
      plan,
      milestones: ['交付'],
    },
  });
  assert.equal(replay.statusCode, 200, replay.body);
  assert.equal((replay.json() as { duplicate: boolean }).duplicate, true);
  const done = await ctx.app.inject({
    method: 'GET',
    url: mobile(ctx, `/previews/${requestId}`),
    headers: { authorization: ctx.ownerToken },
  });
  assert.equal(done.statusCode, 200, done.body);
  const doneBody = done.json() as { status: string; plan: { size: string }; candidates: unknown[] };
  assert.equal(doneBody.status, 'succeeded');
  assert.equal(doneBody.plan.size, 'flow');
  assert.equal(doneBody.candidates.length, 1);

  // 电脑也按同一编号查询；终态任务不能再领取。
  const pcQuery = await ctx.app.inject({
    method: 'GET',
    url: `/api/smart-preview/cloud/previews/${requestId}?teamId=${ctx.teamId}`,
    headers: { 'x-daex-device-token': ctx.deviceToken },
  });
  assert.equal(pcQuery.statusCode, 200, pcQuery.body);
  assert.equal((pcQuery.json() as { status: string }).status, 'succeeded');
  const noMore = await ctx.app.inject({
    method: 'POST',
    url: '/api/smart-preview/cloud/claim',
    headers: { 'x-daex-device-token': ctx.deviceToken },
    payload: { teamId: ctx.teamId, claimId: 'pc-claim-1' },
  });
  assert.equal((noMore.json() as { items: unknown[] }).items.length, 0);

  // 同 requestId 同内容幂等返回同一编号；内容变化则冲突。
  const duplicate = await ctx.app.inject({
    method: 'POST',
    url: mobile(ctx, '/previews'),
    headers: { authorization: ctx.ownerToken },
    payload: { ...previewBody(ctx), requestId },
  });
  assert.equal(duplicate.statusCode, 200, duplicate.body);
  assert.equal((duplicate.json() as { previewId: string }).previewId, requestId);
  const conflict = await ctx.app.inject({
    method: 'POST',
    url: mobile(ctx, '/previews'),
    headers: { authorization: ctx.ownerToken },
    payload: { ...previewBody(ctx), requestId, requirement: '另一个需求' },
  });
  assert.equal(conflict.statusCode, 409, conflict.body);

  // 确认复用 requestId 原子建单；重复确认只生成一组，且不自动派单。
  const confirm = {
    projectId: 'pr-1',
    candidates: [{ agentId: ctx.agentId, model: 'deepseek-v4.1-pro', deviceId: ctx.deviceId }],
    requestId: randomUUID(),
    plan,
  };
  const first = await ctx.app.inject({
    method: 'POST',
    url: mobile(ctx, '/confirm'),
    headers: { authorization: ctx.ownerToken },
    payload: confirm,
  });
  assert.equal(first.statusCode, 200, first.body);
  const second = await ctx.app.inject({
    method: 'POST',
    url: mobile(ctx, '/confirm'),
    headers: { authorization: ctx.ownerToken },
    payload: confirm,
  });
  assert.equal(second.statusCode, 200, second.body);
  assert.deepEqual(second.json(), first.json());
  assert.equal(counts(ctx).issues, 3);
  assert.equal(counts(ctx).relations, 2);
  assert.equal(counts(ctx).runs, 0, '确认建单不能自动派单');
});

test('取消、超时、断线重连与推荐越界/环形依赖', async (t) => {
  const ctx = await setup(t);
  const claimId = 'pc-claim-cancel';

  // 取消：手机取消后，电脑观察为 cancelled，迟到结果被拒。
  const cancelled = await ctx.app.inject({
    method: 'POST',
    url: mobile(ctx, '/previews'),
    headers: { authorization: ctx.ownerToken },
    payload: { ...previewBody(ctx), requestId: randomUUID() },
  });
  const cancelledId = (cancelled.json() as { previewId: string }).previewId;
  await ctx.app.inject({
    method: 'POST',
    url: '/api/smart-preview/cloud/claim',
    headers: { 'x-daex-device-token': ctx.deviceToken },
    payload: { teamId: ctx.teamId, claimId },
  });
  const cancel = await ctx.app.inject({
    method: 'POST',
    url: mobile(ctx, `/previews/${cancelledId}/cancel`),
    headers: { authorization: ctx.ownerToken },
  });
  assert.equal(cancel.statusCode, 200, cancel.body);
  assert.equal((cancel.json() as { changed: boolean }).changed, true);
  const observe = await ctx.app.inject({
    method: 'GET',
    url: `/api/smart-preview/cloud/previews/${cancelledId}?teamId=${ctx.teamId}`,
    headers: { 'x-daex-device-token': ctx.deviceToken },
  });
  assert.equal(observe.statusCode, 200, observe.body);
  assert.equal((observe.json() as { status: string }).status, 'cancelled');
  const late = await ctx.app.inject({
    method: 'POST',
    url: `/api/smart-preview/cloud/previews/${cancelledId}/result`,
    headers: { 'x-daex-device-token': ctx.deviceToken },
    payload: {
      teamId: ctx.teamId,
      claimId,
      status: 'succeeded',
      plan: { size: 'flow', issues: [row('a'), row('b', [1]), row('c', [1])] },
    },
  });
  assert.equal(late.statusCode, 409, late.body);

  // 超时：到时限后手机查询得到稳定错误码，迟到的结果也不接收。
  const timeout = await ctx.app.inject({
    method: 'POST',
    url: mobile(ctx, '/previews'),
    headers: { authorization: ctx.ownerToken },
    payload: { ...previewBody(ctx), requestId: randomUUID(), timeoutSeconds: 15 },
  });
  const timeoutId = (timeout.json() as { previewId: string }).previewId;
  ctx.clock.value += 16_000;
  const expired = await ctx.app.inject({
    method: 'GET',
    url: mobile(ctx, `/previews/${timeoutId}`),
    headers: { authorization: ctx.ownerToken },
  });
  assert.equal(expired.statusCode, 200, expired.body);
  const expiredBody = expired.json() as { status: string; error: { code: string } };
  assert.equal(expiredBody.status, 'timeout');
  assert.equal(expiredBody.error.code, 'PREVIEW_TIMEOUT');

  // 断线重连：租约过期后另一 claimId 可接手同一编号，不会新建任务。
  const reconnect = await ctx.app.inject({
    method: 'POST',
    url: mobile(ctx, '/previews'),
    headers: { authorization: ctx.ownerToken },
    payload: { ...previewBody(ctx), requestId: randomUUID() },
  });
  const reconnectId = (reconnect.json() as { previewId: string }).previewId;
  await ctx.app.inject({
    method: 'POST',
    url: '/api/smart-preview/cloud/claim',
    headers: { 'x-daex-device-token': ctx.deviceToken },
    payload: { teamId: ctx.teamId, claimId: 'pc-old' },
  });
  ctx.clock.value += 6_000;
  const reclaimed = await ctx.app.inject({
    method: 'POST',
    url: '/api/smart-preview/cloud/claim',
    headers: { 'x-daex-device-token': ctx.deviceToken },
    payload: { teamId: ctx.teamId, claimId: 'pc-new' },
  });
  assert.equal(reclaimed.statusCode, 200, reclaimed.body);
  const reclaimedItems = (
    reclaimed.json() as {
      items: Array<{ previewId: string; resume: boolean }>;
    }
  ).items;
  assert.equal(reclaimedItems.length, 1);
  assert.equal(reclaimedItems[0]!.previewId, reconnectId);
  assert.equal(reclaimedItems[0]!.resume, false);
  const replayed = await ctx.app.inject({
    method: 'POST',
    url: `/api/smart-preview/cloud/previews/${reconnectId}/result`,
    headers: { 'x-daex-device-token': ctx.deviceToken },
    payload: {
      teamId: ctx.teamId,
      claimId: 'pc-new',
      status: 'succeeded',
      plan: { size: 'flow', issues: [row('a'), row('b', [1]), row('c', [1])] },
      milestones: ['交付'],
    },
  });
  assert.equal(replayed.statusCode, 200, replayed.body);
  assert.equal(counts(ctx).issues, 0);

  // 推荐越界：候选序号超过白名单，回执为稳定 INVALID_PLAN。
  const outOfRange = await ctx.app.inject({
    method: 'POST',
    url: mobile(ctx, '/previews'),
    headers: { authorization: ctx.ownerToken },
    payload: { ...previewBody(ctx), requestId: randomUUID() },
  });
  const outOfRangeId = (outOfRange.json() as { previewId: string }).previewId;
  await ctx.app.inject({
    method: 'POST',
    url: '/api/smart-preview/cloud/claim',
    headers: { 'x-daex-device-token': ctx.deviceToken },
    payload: { teamId: ctx.teamId, claimId: 'pc-invalid-1' },
  });
  const outOfRangeResult = await ctx.app.inject({
    method: 'POST',
    url: `/api/smart-preview/cloud/previews/${outOfRangeId}/result`,
    headers: { 'x-daex-device-token': ctx.deviceToken },
    payload: {
      teamId: ctx.teamId,
      claimId: 'pc-invalid-1',
      status: 'succeeded',
      plan: { size: 'flow', issues: [row('a', [], 2), row('b', [1]), row('c', [1])] },
    },
  });
  assert.equal(outOfRangeResult.statusCode, 400, outOfRangeResult.body);
  const failed = await ctx.app.inject({
    method: 'GET',
    url: mobile(ctx, `/previews/${outOfRangeId}`),
    headers: { authorization: ctx.ownerToken },
  });
  const failedBody = failed.json() as { status: string; error: { code: string } };
  assert.equal(failedBody.status, 'failed');
  assert.equal(failedBody.error.code, 'INVALID_PLAN');

  // 环形依赖：同样在云端复验，拒绝入库。
  const cyclic = await ctx.app.inject({
    method: 'POST',
    url: mobile(ctx, '/previews'),
    headers: { authorization: ctx.ownerToken },
    payload: { ...previewBody(ctx), requestId: randomUUID() },
  });
  const cyclicId = (cyclic.json() as { previewId: string }).previewId;
  await ctx.app.inject({
    method: 'POST',
    url: '/api/smart-preview/cloud/claim',
    headers: { 'x-daex-device-token': ctx.deviceToken },
    payload: { teamId: ctx.teamId, claimId: 'pc-invalid-2' },
  });
  const cyclicResult = await ctx.app.inject({
    method: 'POST',
    url: `/api/smart-preview/cloud/previews/${cyclicId}/result`,
    headers: { 'x-daex-device-token': ctx.deviceToken },
    payload: {
      teamId: ctx.teamId,
      claimId: 'pc-invalid-2',
      status: 'succeeded',
      plan: { size: 'flow', issues: [row('a', [2]), row('b', [1]), row('c', [1])] },
    },
  });
  assert.equal(cyclicResult.statusCode, 400, cyclicResult.body);

  // 目标模型被电脑移除后，确认阶段重新校验并拒绝建单。
  const confirmAfterChange = {
    projectId: 'pr-1',
    candidates: [{ agentId: ctx.agentId, model: 'deepseek-v4.1-pro', deviceId: ctx.deviceId }],
    requestId: randomUUID(),
    plan: { size: 'flow', issues: [row('a'), row('b', [1]), row('c', [1])] },
  };
  ctx.db.sqlite
    .prepare("UPDATE device_agent_capabilities SET models_json = '[]' WHERE device_id = ?")
    .run(ctx.deviceId);
  const changed = await ctx.app.inject({
    method: 'POST',
    url: mobile(ctx, '/confirm'),
    headers: { authorization: ctx.ownerToken },
    payload: confirmAfterChange,
  });
  assert.equal(changed.statusCode, 400, changed.body);
  assert.equal(counts(ctx).issues, 0);
});

test('电脑侧执行器领取、回传真实模型结果，且重连复用同一任务', async (t) => {
  const ctx = await setup(t);
  const requestId = randomUUID();
  const created = await ctx.app.inject({
    method: 'POST',
    url: mobile(ctx, '/previews'),
    headers: { authorization: ctx.ownerToken },
    payload: { ...previewBody(ctx), requestId },
  });
  assert.equal(created.statusCode, 202, created.body);

  const calls: Array<{ teamId: string; agentId: string; model: string }> = [];
  const executor = new SmartPreviewCloudExecutor({
    baseUrl: 'http://daxe.test',
    deviceToken: ctx.deviceToken,
    teamId: ctx.teamId,
    claimId: 'pc-executor-1',
    intervalMs: 60_000,
    observeMs: 60_000,
    draft: async (input) => {
      calls.push({ teamId: input.teamId, agentId: input.agentId, model: input.model });
      return JSON.stringify({
        size: 'flow',
        issues: [row('接口'), row('客户端', [1]), row('服务端', [1])],
      });
    },
    // 走 Fastify inject 而不是真实 socket：测试不依赖端口，也不留下 keep-alive 句柄。
    fetch: (async (input: string | URL | Request, init?: RequestInit) => {
      const url = new URL(
        typeof input === 'string' ? input : input instanceof URL ? input.href : input.url,
      );
      const response = await ctx.app.inject({
        method: (init?.method ?? 'GET') as 'GET' | 'POST',
        url: url.pathname + url.search,
        headers: init?.headers as Record<string, string>,
        ...(typeof init?.body === 'string' ? { payload: init.body } : {}),
      });
      return new Response(response.body, {
        status: response.statusCode,
        headers: response.headers as Record<string, string>,
      });
    }) as typeof fetch,
  });
  t.after(() => executor.stop());
  const summary = await executor.syncOnce();
  assert.deepEqual(summary, { claimed: 1, completed: 1, failed: 0 });
  assert.equal(calls.length, 1);
  assert.equal(calls[0]!.teamId, ctx.teamId);
  // 电脑侧优先用稳定 localAgentId 映射本机智能体；云端 agentId 只在缺省时使用。
  assert.equal(calls[0]!.agentId, ctx.localAgentId);
  assert.equal(calls[0]!.model, 'deepseek-v4.1-flash');

  const done = await ctx.app.inject({
    method: 'GET',
    url: mobile(ctx, `/previews/${requestId}`),
    headers: { authorization: ctx.ownerToken },
  });
  assert.equal(done.statusCode, 200, done.body);
  assert.equal((done.json() as { status: string }).status, 'succeeded');

  // 同一任务被另一个 claimId 先领走时，执行器断线重连拿到 resume，不会新建预览。
  const secondId = randomUUID();
  await ctx.app.inject({
    method: 'POST',
    url: mobile(ctx, '/previews'),
    headers: { authorization: ctx.ownerToken },
    payload: { ...previewBody(ctx), requestId: secondId },
  });
  await ctx.app.inject({
    method: 'POST',
    url: '/api/smart-preview/cloud/claim',
    headers: { 'x-daex-device-token': ctx.deviceToken },
    payload: { teamId: ctx.teamId, claimId: 'pc-executor-1' },
  });
  const resumed = await executor.syncOnce();
  assert.deepEqual(resumed, { claimed: 1, completed: 1, failed: 0 });
  assert.equal(
    (ctx.db.sqlite.prepare('SELECT COUNT(*) AS n FROM smart_preview_jobs').get() as { n: number })
      .n,
    2,
  );
});
