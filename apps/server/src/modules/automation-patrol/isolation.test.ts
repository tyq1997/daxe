import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';
import Fastify from 'fastify';
import { closeDatabase, openDatabase } from '../../db/client.ts';
import { migrateDatabase, rollbackLastMigration } from '../../db/migrate.ts';
import { appError, registerErrorHandling } from '../../http/errors.ts';
import { IssueService } from '../issues/service.ts';
import { fixtureMetrics } from './capacity-fixture.test-support.ts';
import { Settings } from './contracts.ts';
import type { PatrolExecution } from './execution.ts';
import { PATROL_CLIENT_CAPABILITIES, registerPatrolRoutes } from './routes.ts';
import { PatrolService } from './service.ts';
import { taskSummary } from './task-view.ts';
import { MCP_TOOL_POLICIES } from '../mcp-auth/service.ts';

const roles: Record<string, readonly string[]> = {
  owner: ['team.read', 'settings.update', 'run.execute'],
  'other-owner': ['team.read', 'settings.update', 'run.execute'],
  admin: ['team.read', 'settings.update', 'run.execute'],
  member: ['team.read', 'run.execute'],
  viewer: ['team.read'],
};

const settingsFor = (issueId: string, overrides: Record<string, unknown> = {}) => Settings.parse({
  enabled: false,
  intervalMinutes: 15,
  dispatch: { agentId: 'dispatcher' },
  executor: { agentIds: ['worker'] },
  reviewer: 'dispatch',
  projects: ['project-1'],
  issueIds: [issueId],
  syncLinear: false,
  ...overrides,
});

function setup(t: test.TestContext) {
  const root = mkdtempSync(join(tmpdir(), 'daxe-patrol-isolation-'));
  const db = openDatabase(join(root, 'isolation.db'));
  migrateDatabase(db);
  db.sqlite.exec(`
    INSERT INTO teams (id, name, key) VALUES ('team', 'Team', 'T89'), ('other', 'Other', 'O89');
    INSERT INTO projects (id, name, slug, team_id) VALUES
      ('project-1', 'Project 1', 'project-1', 'team'),
      ('project-2', 'Project 2', 'project-2', 'team'),
      ('outside', 'Outside', 'outside', 'other');
    INSERT INTO milestones (id, project_id, name) VALUES
      ('milestone-1', 'project-1', 'M1'),
      ('milestone-2', 'project-2', 'M2');
    INSERT INTO agents (id, name, adapter_type, team_id, enabled) VALUES
      ('dispatcher', 'Dispatcher', 'external', 'team', 1),
      ('worker', 'Worker', 'external', 'team', 1),
      ('other-agent', 'Other', 'external', 'other', 1);
    INSERT INTO devices (id, name, public_key, fingerprint, token_hash, status, owner_id, team_id, paired_at, created_at)
      VALUES ('pc-1', 'PC 1', 'public-key-1', 'fingerprint-1', 'token-1', 'online', 'owner', 'team', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z'),
             ('pc-2', 'PC 2', 'public-key-2', 'fingerprint-2', 'token-2', 'online', 'owner', 'team', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z'),
             ('pc-other', 'PC Other', 'public-key-3', 'fingerprint-3', 'token-3', 'online', 'other-owner', 'other', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z');
  `);
  const issues = new IssueService(db);
  const issueA = issues.create({ teamId: 'team', title: 'A', projectId: 'project-1', milestoneId: 'milestone-1', state: 'todo' });
  const issueB = issues.create({ teamId: 'team', title: 'B', projectId: 'project-2', milestoneId: 'milestone-2', state: 'todo' });
  const issueOther = issues.create({ teamId: 'other', title: 'Other', projectId: 'outside', state: 'todo' });
  let now = new Date('2026-01-01T00:00:00.000Z');
  const execution: Pick<PatrolExecution, 'agent' | 'models' | 'list' | 'turn' | 'archive'> = {
    agent: (id) => ['dispatcher', 'worker', 'other-agent'].includes(id) ? {
      id, name: id, adapterType: 'external', adapterConfig: '{}', command: null, args: '[]', cwd: null,
      deviceId: 'pc-1', teamId: id === 'other-agent' ? 'other' : 'team', env: '{}', enabled: 1, modelRef: null,
    } : undefined,
    models: async () => ({ models: [] }),
    list: async () => [],
    archive: async () => undefined,
    turn: async () => { throw new Error('not used'); },
  };
  const service = new PatrolService({
    db, env: {}, issues: () => issues, eligible: () => true, now: () => now,
    authorizeOwner: () => undefined, workspace: () => root, execution,
  });
  const app = Fastify();
  registerErrorHandling(app);
  registerPatrolRoutes(app, {
    service: () => service,
    dbPath: () => db.path,
    desktop: () => true,
    remote: (request) => Boolean(request.headers['x-test-user']),
    device: (request) => {
      const id = request.headers['x-test-device'];
      if (id === 'pc-1' || id === 'pc-2') return { deviceId: id, teamId: 'team' };
      if (id === 'pc-other') return { deviceId: id, teamId: 'other' };
      return null;
    },
    authorize: (request, teamId, permission) => {
      const user = String(request.headers['x-test-user'] ?? '');
      const allowedTeam = user === 'other-owner' ? 'other' : 'team';
      if (!roles[user] || teamId !== allowedTeam || !roles[user]!.includes(permission)) {
        throw appError('FORBIDDEN', 'missing permission');
      }
      return user;
    },
  });
  t.after(async () => {
    await app.close();
    await service.close();
    closeDatabase(db);
    rmSync(root, { recursive: true, force: true });
  });
  return { db, app, service, issueA, issueB, issueOther, setNow: (value: Date) => { now = value; } };
}

type Cell = ReturnType<typeof setup>;

const inject = (cell: Cell, method: string, url: string, user = 'owner', payload?: unknown,
  headers: Record<string, string> = {}) => cell.app.inject({
  method: method as 'GET', url, payload: payload as never,
  headers: { 'x-test-user': user, ...headers },
});

async function createPatrol(cell: Cell, issueId: string, name: string, overrides: Record<string, unknown> = {}) {
  const response = await inject(cell, 'POST', '/api/automation/patrols', 'owner', {
    teamId: 'team', name, settings: settingsFor(issueId, overrides),
  });
  assert.equal(response.statusCode, 200, response.body);
  return response.json<{ id: string }>().id;
}

const control = async (cell: Cell, patrolId: string) => {
  const response = await inject(cell, 'GET', `/api/automation/patrol/${patrolId}/control`, 'viewer');
  assert.equal(response.statusCode, 200, response.body);
  return response.json();
};

test('TAN-11189 能力声明要求 patrolId/expectedVersion/commandId', async (t) => {
  const cell = setup(t);
  const response = await inject(cell, 'GET', '/api/automation/patrol/capabilities');
  assert.equal(response.statusCode, 200, response.body);
  const body = response.json();
  assert.equal(body.version, 2);
  assert.equal(body.control.requiresPatrolId, true);
  assert.equal(body.control.requiresExpectedVersion, true);
  assert.equal(body.control.requiresCommandId, true);
  assert.equal(body.archive.restoreState, 'paused');
  assert.deepEqual(body.blocker.statuses, ['submitted', 'reviewing', 'resolved', 'failed']);
  assert.equal(body.blocker.archiveConfirmedRequiresUserConsent, true);
  assert.deepEqual(body, PATROL_CLIENT_CAPABILITIES);
  // 旧版本能力入口同样可用，方便已安装客户端灰度升级。
  assert.equal((await inject(cell, 'GET', '/api/automation/patrol/client-capabilities')).statusCode, 200);
});

test('TAN-11189 同团队两轮巡控制、命令、租约、日志、回传按 patrolId 隔离', async (t) => {
  const cell = setup(t);
  const patrolA = await createPatrol(cell, cell.issueA.id, 'Patrol A');
  const patrolB = await createPatrol(cell, cell.issueB.id, 'Patrol B', { projects: ['project-2'] });
  assert.notEqual(patrolA, patrolB, '新建轮巡必须使用新 id，不能复用旧路由');

  const a0 = await control(cell, patrolA);
  const b0 = await control(cell, patrolB);
  assert.equal(a0.patrolId, patrolA);
  assert.equal(b0.patrolId, patrolB);
  assert.equal(a0.state, 'paused');
  assert.equal(b0.state, 'paused');
  assert.deepEqual(a0.commands, []);
  assert.deepEqual(b0.commands, []);
  assert.equal(a0.lease, null);
  assert.equal(b0.lease, null);

  // 团队 id 在多轮巡时不能隐式落到启用/最近一条。
  const board = await inject(cell, 'GET', '/api/automation/patrol/team', 'owner');
  assert.equal(board.statusCode, 200);
  assert.equal(board.json().id, null);
  assert.equal(board.json().settings, null);
  assert.ok(Array.isArray(board.json().tasks));
  const ambiguous = await inject(cell, 'POST', '/api/automation/patrol/team/commands', 'owner', {
    commandId: 'ambiguous', type: 'start', expectedVersion: 1,
  });
  assert.equal(ambiguous.statusCode, 409, ambiguous.body);
  assert.equal(ambiguous.json().error.details.code, 'AMBIGUOUS_PATROL');

  // 旧版本不带 expectedVersion：拒绝，避免用旧视图覆盖新版本。
  const legacy = await inject(cell, 'POST', `/api/automation/patrol/${patrolA}/commands`, 'owner', {
    commandId: 'legacy', type: 'start',
  });
  assert.equal(legacy.statusCode, 400, legacy.body);

  const startA = await inject(cell, 'POST', `/api/automation/patrol/${patrolA}/commands`, 'owner', {
    commandId: 'boot', type: 'start', expectedVersion: 1,
  });
  assert.equal(startA.statusCode, 201, startA.body);
  assert.equal(startA.json().command.status, 'waiting_computer');
  assert.equal((await control(cell, patrolA)).state, 'waiting_computer');
  assert.equal((await control(cell, patrolB)).state, 'paused', 'A 启动不能把 B 当成同一条轮巡');
  assert.deepEqual((await control(cell, patrolB)).commands, []);

  // 重复提交同一 commandId 幂等；旧版本号被拒。
  const replay = await inject(cell, 'POST', `/api/automation/patrol/${patrolA}/commands`, 'owner', {
    commandId: 'boot', type: 'start', expectedVersion: 1,
  });
  assert.equal(replay.statusCode, 200, replay.body);
  assert.equal(replay.json().replayed, true);
  assert.equal(replay.json().command.seq, startA.json().command.seq);
  const stale = await inject(cell, 'POST', `/api/automation/patrol/${patrolA}/commands`, 'owner', {
    commandId: 'stale', type: 'pause', expectedVersion: 1,
  });
  assert.equal(stale.statusCode, 409, stale.body);
  assert.equal(stale.json().error.details.code, 'VERSION_CONFLICT');

  // 相同 commandId 在不同轮巡是独立的；B 的 pause 不会改 A。
  const pauseB = await inject(cell, 'POST', `/api/automation/patrol/${patrolB}/commands`, 'owner', {
    commandId: 'boot', type: 'pause', expectedVersion: 1,
  });
  assert.equal(pauseB.statusCode, 201, pauseB.body);
  assert.equal(pauseB.json().replayed, false);
  assert.equal((await control(cell, patrolA)).config.enabled, true);
  assert.equal((await control(cell, patrolB)).config.enabled, false);

  // 租约按轮巡隔离：同一台电脑可分别持有 A/B 租约，另一台电脑不能抢 A。
  const claimA = await inject(cell, 'POST', `/api/automation/patrol/${patrolA}/leases/claim`, 'owner', {},
    { 'x-test-device': 'pc-1' });
  assert.equal(claimA.statusCode, 201, claimA.body);
  assert.equal(claimA.json().patrolId, patrolA);
  assert.deepEqual(claimA.json().commands.map((command: { commandId: string }) => command.commandId), ['boot']);
  const claimB = await inject(cell, 'POST', `/api/automation/patrol/${patrolB}/leases/claim`, 'owner', {},
    { 'x-test-device': 'pc-1' });
  assert.equal(claimB.statusCode, 201, claimB.body);
  assert.equal(claimB.json().patrolId, patrolB);
  assert.notEqual(claimB.json().lease.leaseId, claimA.json().lease.leaseId);
  const stealA = await inject(cell, 'POST', `/api/automation/patrol/${patrolA}/leases/claim`, 'owner', {},
    { 'x-test-device': 'pc-2' });
  assert.equal(stealA.statusCode, 409, stealA.body);
  assert.equal(stealA.json().error.details.code, 'LEASE_HELD');

  // 跨团队电脑和没有配对身份的 JWT 都不能领取/冒用桌面身份。
  const crossTeam = await inject(cell, 'POST', `/api/automation/patrol/${patrolA}/leases/claim`, 'owner', {},
    { 'x-test-device': 'pc-other' });
  assert.equal(crossTeam.statusCode, 403, crossTeam.body);
  const noDevice = await inject(cell, 'POST', `/api/automation/patrol/${patrolA}/leases/claim`, 'owner', {});
  assert.equal(noDevice.statusCode, 401, noDevice.body);

  // 回传只进目标轮巡；重复回传按 (patrol, device, logId) 去重；错 patrolId 被拒。
  const report = (patrolId: string, logId: number) => inject(cell, 'POST',
    `/api/automation/patrol/${patrolA}/report`, 'owner', {
      patrolId, state: 'running', roles: [], tasks: [], sessions: [],
      logs: [{ id: logId, action: '进度', detail: '普通进度只写日志', createdAt: '2026-01-01T00:00:00.000Z' }],
    }, { 'x-test-device': 'pc-1' });
  const firstReport = await report(patrolA, 100);
  assert.equal(firstReport.statusCode, 200, firstReport.body);
  assert.equal(firstReport.json().acceptedLogs, 1);
  const replayReport = await report(patrolA, 100);
  assert.equal(replayReport.statusCode, 200, replayReport.body);
  assert.equal(replayReport.json().acceptedLogs, 0);
  const mismatch = await report(patrolB, 101);
  assert.equal(mismatch.statusCode, 400, mismatch.body);
  assert.equal(mismatch.json().error.details.code, 'PATROL_MISMATCH');
  assert.equal(cell.service.remoteReport(patrolA)?.patrolId, patrolA);
  assert.equal(cell.service.remoteReport(patrolB), null);
  const logsA = await inject(cell, 'GET', `/api/automation/patrol/${patrolA}/logs?before=999999`, 'viewer');
  const logsB = await inject(cell, 'GET', `/api/automation/patrol/${patrolB}/logs?before=999999`, 'viewer');
  assert.ok(logsA.json().logs.some((log: { action: string }) => log.action === '进度'));
  assert.ok(!logsB.json().logs.some((log: { action: string }) => log.action === '进度'));

  // 状态视图按轮巡范围裁剪：两条轮巡各自只看到自己的事项任务。
  const insertTask = cell.db.sqlite.prepare(`INSERT INTO automation_patrol_tasks
    (issue_id, team_id, project_id, phase, data) VALUES (?, 'team', ?, 'ready', ?)`);
  for (const [issue, patrolId, projectId] of [
    [cell.issueA, patrolA, 'project-1'],
    [cell.issueB, patrolB, 'project-2'],
  ] as const) {
    insertTask.run(issue.id, projectId, JSON.stringify({
      issueId: issue.id, patrolId, identifier: issue.identifier, title: issue.title,
      projectId, projectName: projectId, phase: 'ready', repairs: 0,
    }));
  }
  const statusA = await inject(cell, 'GET', `/api/automation/patrol/${patrolA}/status`, 'viewer');
  const statusB = await inject(cell, 'GET', `/api/automation/patrol/${patrolB}/status`, 'viewer');
  assert.deepEqual(statusA.json().items.map((item: { issueId: string }) => item.issueId), [cell.issueA.id]);
  assert.deepEqual(statusB.json().items.map((item: { issueId: string }) => item.issueId), [cell.issueB.id]);
  const panelA = await inject(cell, 'GET', `/api/automation/patrol/${patrolA}`, 'viewer');
  assert.deepEqual(panelA.json().tasks.map((item: { issueId: string }) => item.issueId), [cell.issueA.id]);

  // 已领取启动被 ack 后再 ack 视为重复执行，409；随后暂停进入 claimed，再归档。
  const leaseA = claimA.json().lease.leaseId;
  const ack = await inject(cell, 'POST',
    `/api/automation/patrol/${patrolA}/leases/${leaseA}/commands/boot/ack`, 'owner',
    { status: 'applied' }, { 'x-test-device': 'pc-1' });
  assert.equal(ack.statusCode, 200, ack.body);
  const duplicateAck = await inject(cell, 'POST',
    `/api/automation/patrol/${patrolA}/leases/${leaseA}/commands/boot/ack`, 'owner',
    { status: 'applied' }, { 'x-test-device': 'pc-1' });
  assert.equal(duplicateAck.statusCode, 409, duplicateAck.body);
  assert.equal(duplicateAck.json().error.details.code, 'COMMAND_NOT_CLAIMED');

  const a2 = await control(cell, patrolA);
  const pause = await inject(cell, 'POST', `/api/automation/patrol/${patrolA}/commands`, 'owner', {
    commandId: 'pause-in-flight', type: 'pause', expectedVersion: a2.version,
  });
  assert.equal(pause.statusCode, 201, pause.body);
  const claimedPause = await inject(cell, 'POST',
    `/api/automation/patrol/${patrolA}/leases/${leaseA}/heartbeat`, 'owner', {}, { 'x-test-device': 'pc-1' });
  assert.equal(claimedPause.statusCode, 200, claimedPause.body);
  assert.ok(claimedPause.json().commands.some((command: { commandId: string }) => command.commandId === 'pause-in-flight'));

  // 处理中归档：收回租约、未确认命令 superseded、保留历史；旧执行器不能再 ack/回传。
  const beforeArchive = await control(cell, patrolA);
  const archived = await inject(cell, 'PATCH', `/api/automation/patrol/${patrolA}/archive`, 'owner',
    { archived: true, expectedVersion: beforeArchive.version });
  assert.equal(archived.statusCode, 200, archived.body);
  assert.equal(archived.json().state, 'paused');
  const leaseRow = cell.db.sqlite.prepare('SELECT state FROM automation_patrol_leases WHERE patrol_id=?').get(patrolA) as
    { state: string };
  assert.equal(leaseRow.state, 'released');
  const pauseRow = cell.db.sqlite.prepare(`SELECT status FROM automation_patrol_commands
    WHERE patrol_id=? AND command_id='pause-in-flight'`).get(patrolA) as { status: string };
  assert.equal(pauseRow.status, 'superseded');
  const archivedAck = await inject(cell, 'POST',
    `/api/automation/patrol/${patrolA}/leases/${leaseA}/commands/pause-in-flight/ack`, 'owner',
    { status: 'applied' }, { 'x-test-device': 'pc-1' });
  assert.equal(archivedAck.statusCode, 409, archivedAck.body);
  const archivedReport = await report(patrolA, 102);
  assert.equal(archivedReport.statusCode, 409, archivedReport.body);
  assert.equal(archivedReport.json().error.details.code, 'PATROL_ARCHIVED');
  const archivedCommand = await inject(cell, 'POST', `/api/automation/patrol/${patrolA}/commands`, 'owner', {
    commandId: 'after-archive', type: 'start', expectedVersion: beforeArchive.version + 1,
  });
  assert.equal(archivedCommand.statusCode, 409, archivedCommand.body);
  assert.equal(archivedCommand.json().error.details.code, 'PATROL_ARCHIVED');

  // 归档保留历史；恢复只回到暂停，不自动启动自己或 B。
  assert.equal(cell.service.remoteReport(patrolA), null, '归档后运行入口不可隐式读取');
  const restored = await inject(cell, 'PATCH', `/api/automation/patrol/${patrolA}/archive`, 'owner',
    { archived: false });
  assert.equal(restored.statusCode, 200, restored.body);
  assert.equal(restored.json().state, 'paused');
  const restoredA = await control(cell, patrolA);
  assert.equal(restoredA.state, 'paused');
  assert.equal(restoredA.config.enabled, false);
  assert.equal(restoredA.lease, null);
  assert.equal(restoredA.latestCommand.type, 'pause');
  assert.equal(restoredA.latestCommand.detail, 'restored paused');
  assert.equal(restoredA.latestCommand.status, 'applied');
  const restoredB = await control(cell, patrolB);
  assert.equal(restoredB.state, 'paused');
  assert.equal(restoredB.config.enabled, false);
  assert.equal(restoredB.commands.length, 1, 'B 的启停回执不能被 A 的归档/恢复污染');
  // 历史命令与回传仍然可查，证明是软归档。
  assert.ok(restoredA.commands.some((command: { commandId: string }) => command.commandId === 'boot'));
  assert.equal((cell.db.sqlite.prepare('SELECT count(*) AS count FROM automation_patrol_reports WHERE patrol_id=?')
    .get(patrolA) as { count: number }).count, 1);
  const idempotentRestore = await inject(cell, 'PATCH', `/api/automation/patrol/${patrolA}/archive`, 'owner',
    { archived: false });
  assert.equal(idempotentRestore.statusCode, 200, idempotentRestore.body);
  assert.equal(idempotentRestore.json().changed, false);
});

test('TAN-11189 跨团队隔离与阻塞处理回执绑定团队/轮巡/事项', async (t) => {
  const cell = setup(t);
  assert.equal(MCP_TOOL_POLICIES.resolve_patrol_blocker?.permission, 'settings.update');
  const patrolA = await createPatrol(cell, cell.issueA.id, 'Patrol A');
  const patrolB = await createPatrol(cell, cell.issueB.id, 'Patrol B', {
    projects: ['project-1', 'project-2'], issueIds: [cell.issueA.id, cell.issueB.id],
  });

  // 跨团队：别队用户看不到/控不了本队轮巡；创建别队轮巡也不影响本队。
  assert.equal((await inject(cell, 'GET', `/api/automation/patrol/${patrolA}/control`, 'other-owner')).statusCode, 403);
  const other = await inject(cell, 'POST', '/api/automation/patrols', 'other-owner', {
    teamId: 'other', name: 'Other Patrol', settings: settingsFor(cell.issueOther.id, {
      projects: ['outside'], dispatch: { agentId: 'other-agent' }, executor: { agentIds: ['other-agent'] },
    }),
  });
  assert.equal(other.statusCode, 200, other.body);
  assert.equal((await control(cell, patrolA)).patrolId, patrolA);

  // 两条轮巡范围有交集，但只有所有者 A 能看到任务并处理阻塞。
  const at = '2026-01-01T00:00:00.000Z';
  cell.db.sqlite.prepare(`INSERT INTO automation_patrol_tasks (issue_id, team_id, project_id, phase, data)
    VALUES (?, 'team', 'project-1', 'blocked', ?)`).run(cell.issueA.id, JSON.stringify({
      issueId: cell.issueA.id, patrolId: patrolA, identifier: cell.issueA.identifier, title: cell.issueA.title,
      projectId: 'project-1', projectName: 'Project 1', phase: 'blocked', repairs: 0,
      blocker: { reason: '需要用户确认', suggestion: '请确认后继续', at, resume: 'ready', mode: 'manual', code: 'manual' },
    }));
  assert.equal((await inject(cell, 'GET', `/api/automation/patrol/${patrolA}`, 'owner')).json().tasks.length, 1);
  assert.deepEqual((await inject(cell, 'GET', `/api/automation/patrol/${patrolB}`, 'owner')).json().tasks, []);
  assert.deepEqual((await inject(cell, 'GET', `/api/automation/patrol/${patrolB}/status`, 'owner')).json().items, []);
  cell.db.sqlite.prepare(`INSERT INTO automation_patrol_tasks (issue_id, team_id, project_id, phase, data)
    VALUES (?, 'team', 'project-2', 'done', ?)`).run(cell.issueB.id, JSON.stringify({
    issueId: cell.issueB.id, identifier: cell.issueB.identifier, title: cell.issueB.title,
    projectId: 'project-2', projectName: 'Project 2', phase: 'done', repairs: 0,
  }));
  const legacy = (await inject(cell, 'GET', `/api/automation/patrol/${patrolB}`, 'owner')).json().tasks;
  assert.deepEqual(legacy.map((task: { issueId: string }) => task.issueId), [cell.issueB.id]);
  const wrongPatrol = await inject(cell, 'POST', `/api/automation/patrol/${patrolB}/blockers/${cell.issueA.id}`,
    'owner', { text: '越界处理' });
  assert.equal(wrongPatrol.statusCode, 404, wrongPatrol.body);
  const archiveWithoutConsent = await inject(cell, 'POST',
    `/api/automation/patrol/${patrolA}/blockers/${cell.issueA.id}`, 'owner',
    { text: '未确认归档', archiveConfirmed: true });
  assert.equal(archiveWithoutConsent.statusCode, 400, archiveWithoutConsent.body);
  const queued = await inject(cell, 'POST', `/api/automation/patrol/${patrolA}/blockers/${cell.issueA.id}`,
    'owner', { text: '请按说明继续' });
  assert.equal(queued.statusCode, 202, queued.body);
  assert.equal(queued.json().resolutionReceipt.status, 'submitted');
  assert.equal(queued.json().resolutionReceipt.submittedAt, at);
  const duplicate = await inject(cell, 'POST', `/api/automation/patrol/${patrolA}/blockers/${cell.issueA.id}`,
    'owner', { text: '重复提交' });
  assert.equal(duplicate.statusCode, 409, duplicate.body);

  // 回执状态投影：submitted/reviewing 仍排队，resolved/failed 结束并保留原因。
  const base = { issueId: cell.issueA.id, identifier: 'T-1', title: 'A', projectId: 'project-1',
    projectName: 'Project 1', phase: 'blocked' as const, repairs: 0 };
  assert.equal(taskSummary({ ...base, resolution: { text: 'x', images: [], names: [] },
    resolutionReceipt: { status: 'submitted', queuedAt: at } }).queued, true);
  assert.equal(taskSummary({ ...base, resolution: { text: 'x', images: [], names: [] },
    resolutionReceipt: { status: 'reviewing', queuedAt: at, receivedAt: at } }).queued, true);
  assert.equal(taskSummary({ ...base, resolution: { text: 'x', images: [], names: [] },
    resolutionReceipt: { status: 'resolved', queuedAt: at, resolvedAt: at } }).queued, false);
  assert.equal(taskSummary({ ...base, resolution: { text: 'x', images: [], names: [] },
    resolutionReceipt: { status: 'failed', queuedAt: at, failure: '模型不可用' } }).queued, false);

  // 处理中归档 A 后，B 仍可独立操作；恢复 A 不启动 B。
  await inject(cell, 'POST', `/api/automation/patrol/${patrolA}/commands`, 'owner', {
    commandId: 'a-start', type: 'start', expectedVersion: 1,
  });
  const a = await control(cell, patrolA);
  await inject(cell, 'PATCH', `/api/automation/patrol/${patrolA}/archive`, 'owner',
    { archived: true, expectedVersion: a.version });
  const b = await control(cell, patrolB);
  assert.equal(b.state, 'paused');
  await inject(cell, 'PATCH', `/api/automation/patrol/${patrolA}/archive`, 'owner', { archived: false });
  assert.equal((await control(cell, patrolB)).state, 'paused');
  assert.equal((await control(cell, patrolB)).config.enabled, false);
});

test('修改并发后，持有旧版本的客户端不能整套覆盖配置', async (t) => {
  const cell = setup(t);
  const patrol = await createPatrol(cell, cell.issueA.id, 'Capacity version', { capacity: { teamLimit: 4 } });
  const before = await control(cell, patrol);
  const path = `/api/automation/patrol/${patrol}`;
  const capacity = await inject(cell, 'PATCH', path + '/capacity', 'owner', { teamLimit: 10 });
  assert.equal(capacity.statusCode, 200, capacity.body);
  const after = await control(cell, patrol);
  assert.equal(after.version, before.version + 1);
  const staleSave = await inject(cell, 'PUT', path + '/config', 'owner', {
    expectedVersion: before.version, settings: settingsFor(cell.issueA.id, { capacity: { teamLimit: 4 } }),
  });
  assert.equal(staleSave.statusCode, 409, staleSave.body);
  assert.equal((await inject(cell, 'GET', path, 'owner')).json().settings.capacity.teamLimit, 10);
});

test('TAN-11189 旧库升级：历史命令/租约/回传一次性归到原轮巡，新轮巡不继承', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'daxe-patrol-migrate-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const oldDir = join(root, 'old-drizzle');
  mkdirSync(oldDir);
  const fullDir = resolve(import.meta.dirname, '../../../drizzle');
  // 旧库停在 0091 之前（含已有的 0090 设备同步迁移），只验证本轮新增的轮巡隔离迁移。
  for (const file of readdirSync(fullDir)
    .filter((name) => name.endsWith('.sql') && name !== '0091_patrol_id_scope.sql')) {
    copyFileSync(join(fullDir, file), join(oldDir, file));
  }
  const db = openDatabase(join(root, 'legacy.db'));
  try {
    migrateDatabase(db, oldDir);
    db.sqlite.exec(`
      INSERT INTO teams (id,name,key) VALUES ('team','Legacy','LEG89');
      INSERT INTO automation_patrol_configs
        (id,team_id,name,owner_id,settings,enabled,next_at,version)
        VALUES ('patrol-enabled','team','Enabled','owner','{"enabled":true}',1,0,3),
               ('patrol-paused','team','Paused','owner','{"enabled":false}',0,0,1);
      INSERT INTO automation_patrol_commands
        (team_id,command_id,kind,status,actor_id,base_version,result_version,noop,payload,created_at,updated_at)
        VALUES ('team','legacy-start','start','applied','owner',2,3,0,'{"type":"start"}','2026-01-01T00:00:00Z','2026-01-01T00:00:00Z');
      INSERT INTO automation_patrol_leases
        (team_id,lease_id,device_id,state,acquired_at,heartbeat_at,expires_at,updated_at)
        VALUES ('team','legacy-lease','pc-legacy','active','2026-01-01T00:00:00Z','2026-01-01T00:00:00Z','2026-01-01T01:00:00Z','2026-01-01T00:00:00Z');
      INSERT INTO automation_patrol_reports
        (team_id,patrol_id,device_id,state,next_at,roles,tasks,sessions,last_log_id,updated_at)
        VALUES ('team','patrol-enabled','pc-legacy','running',NULL,'[]','[]','[]',7,'2026-01-01T00:00:00Z');
      INSERT INTO automation_patrol_log (team_id,action,detail,created_at)
        VALUES ('team','旧日志','升级前没有 patrol_id','2026-01-01T00:00:00Z');
    `);
    assert.deepEqual(migrateDatabase(db), ['0091_patrol_id_scope.sql']);
    const command = db.sqlite.prepare('SELECT patrol_id AS patrolId FROM automation_patrol_commands WHERE command_id=?')
      .get('legacy-start') as { patrolId: string };
    assert.equal(command.patrolId, 'patrol-enabled');
    const lease = db.sqlite.prepare('SELECT patrol_id AS patrolId, team_id AS teamId FROM automation_patrol_leases WHERE lease_id=?')
      .get('legacy-lease') as { patrolId: string; teamId: string };
    assert.equal(lease.patrolId, 'patrol-enabled');
    assert.equal(lease.teamId, 'team');
    // 新轮巡没有命令/租约/回传槽，不能复用历史路由。
    const count = (table: string, patrolId: string) =>
      (db.sqlite.prepare(`SELECT count(*) AS count FROM ${table} WHERE patrol_id=?`).get(patrolId) as { count: number }).count;
    assert.equal(count('automation_patrol_commands', 'patrol-paused'), 0);
    assert.equal(count('automation_patrol_leases', 'patrol-paused'), 0);
    assert.equal(count('automation_patrol_reports', 'patrol-paused'), 0);
    const legacyLog = db.sqlite.prepare("SELECT patrol_id AS patrolId FROM automation_patrol_log WHERE action='旧日志'")
      .get() as { patrolId: string };
    assert.equal(legacyLog.patrolId, 'patrol-enabled', '旧日志必须归到原轮巡，不能留在团队聚合里');
    // 回滚脚本可用，且恢复团队主键，不留下半迁移表。
    const rolled = rollbackLastMigration(db);
    assert.equal(rolled.name, '0091_patrol_id_scope.sql');
    const columns = db.sqlite.prepare('PRAGMA table_info(automation_patrol_commands)').all() as Array<{ name: string }>;
    assert.ok(!columns.some(({ name }) => name === 'patrol_id'));
    assert.equal((db.sqlite.prepare('SELECT count(*) AS count FROM automation_patrol_leases').get() as { count: number }).count, 1);
  } finally {
    closeDatabase(db);
  }
});

test('多轮巡共存（同团队旧轮巡未归档暂停）时，新启用轮巡立即派单、尊重自身并发上限并完成全流程合入', { timeout: 60_000 }, async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'daxe-multi-patrol-dispatch-'));
  const data = join(root, 'data');
  mkdirSync(data);
  const repo = join(root, 'source');
  const remote = join(root, 'remote.git');
  const git = (cwd: string, ...args: string[]) =>
    execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  git(root, 'init', '--bare', remote);
  git(root, 'init', '--initial-branch=dev', repo);
  writeFileSync(join(repo, 'README.md'), 'baseline\n');
  git(repo, 'add', 'README.md');
  git(repo, '-c', 'user.name=Test', '-c', 'user.email=test@example.test', 'commit', '-m', 'init');
  git(repo, 'remote', 'add', 'origin', remote);
  git(repo, 'push', 'origin', 'dev');

  const db = openDatabase(join(data, 'test.db'));
  migrateDatabase(db);
  db.sqlite.exec(`
    INSERT INTO teams (id, name, key) VALUES ('team', '多轮巡团队', 'MP');
    INSERT INTO projects (id, name, slug, team_id) VALUES
      ('project-old', '旧项目', 'project-old', 'team'),
      ('project-new', '新项目', 'project-new', 'team');
    INSERT INTO agents (id, name, adapter_type, team_id, enabled, max_concurrent_runs) VALUES
      ('worker', 'Worker', 'external', 'team', 1, 4);
  `);
  const issues = new IssueService(db);
  const oldIssue = issues.create({ teamId: 'team', title: '旧轮巡事项', projectId: 'project-old', state: 'todo' });
  const newIssue1 = issues.create({ teamId: 'team', title: '新轮巡事项 1', projectId: 'project-new', state: 'todo' });
  const newIssue2 = issues.create({ teamId: 'team', title: '新轮巡事项 2', projectId: 'project-new', state: 'todo' });
  issues.addRelation(newIssue2.id, 'blocked_by', newIssue1.id);

  const dispatched: string[] = [];
  let seq = 0;
  const execution: Pick<PatrolExecution, 'agent' | 'models' | 'list' | 'turn' | 'archive'> = {
    agent: (id) => id === 'worker' ? {
      id, name: 'Worker', adapterType: 'external', adapterConfig: '{}', command: null, args: '[]', cwd: null,
      deviceId: null, teamId: 'team', env: '{}', enabled: 1, modelRef: null,
    } : undefined,
    models: async () => ({ models: [{ id: 'flash', label: 'Flash', efforts: [{ id: 'low', label: 'Low' }] }] }),
    list: async () => [],
    archive: async () => undefined,
    turn: async (turn) => {
      const n = ++seq;
      const session = turn.session ?? { id: 'session-' + n, directory: turn.directory, agentId: turn.runner.agentId };
      const runner = { ...turn.runner, model: turn.runner.model ?? 'flash', effort: turn.runner.effort ?? 'low' };
      turn.onSession(session, runner);
      turn.onStarted(runner);
      dispatched.push(turn.issue.identifier);
      writeFileSync(join(turn.directory, `file-${n}.txt`), String(n) + '\n');
      git(turn.directory, 'add', '.');
      git(turn.directory, '-c', 'user.name=Test', '-c', 'user.email=test@example.test', 'commit', '-m', 'work ' + n);
      return { session, runner, output: '已完成' };
    },
  };

  const service = new PatrolService({
    metrics: fixtureMetrics,
    db, env: {}, issues: () => issues, eligible: (id) => id !== newIssue2.id || issues.get(newIssue1.id).state === 'done',
    authorizeOwner: () => undefined, workspace: () => root, execution, verifyMerge: async () => undefined,
  });
  t.after(async () => {
    await service.close();
    closeDatabase(db);
    rmSync(root, { recursive: true, force: true });
  });

  // 1. 先建旧轮巡（暂停但未归档），使该团队存在 >= 2 条未归档轮巡。
  const oldPatrol = service.createPatrol('team', 'owner', {
    name: '旧轮巡（暂停未归档）',
    settings: Settings.parse({
      enabled: false, dispatch: { agentId: 'worker' }, executor: { agentId: 'worker' }, reviewer: null,
      projects: ['project-old'], issueIds: [oldIssue.id], repositories: [{ projectId: 'project-old', address: repo }], syncLinear: false,
    }),
  })!;
  assert.ok(oldPatrol.id);

  // 2. 启动调度器后创建并启用新轮巡（手动并发 teamLimit=99, local=3），应立即唤醒并派发（不能因为 team 有 2 条未归档轮巡而静默 0 派发）。
  service.start();
  const newPatrol = service.createPatrol('team', 'owner', {
    name: '新启用轮巡',
    settings: Settings.parse({
      enabled: true, dispatch: { agentId: 'worker' }, executor: { agentId: 'worker' }, reviewer: null,
      capacity: { automatic: false, teamLimit: 99, devices: { local: 3 } },
      projects: ['project-new'], issueIds: [newIssue1.id, newIssue2.id],
      repositories: [{ projectId: 'project-new', address: repo }], syncLinear: false,
    }),
  })!;
  assert.equal(service.config('team'), null, '多轮巡下按 teamId 隐式读取仍应返回 null（保留 TAN-11189 隔离语义）');

  const waitUntil = async (predicate: () => boolean, label: string, timeoutMs = 25_000) => {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (predicate()) return;
      await delay(40);
    }
    assert.fail(`等待${label}超时；当前日志：${JSON.stringify(service.logs(newPatrol.id).map(l => [l.action, l.detail]))}`);
  };

  // 第 1 项应立即派发并合并完成，随后依赖解除通过 outbox/merge 唤醒自动派发第 2 项并完成！
  await waitUntil(() => service.task('team', newIssue1.id)?.phase === 'done', '新轮巡第 1 项完成');
  await waitUntil(() => service.task('team', newIssue2.id)?.phase === 'done', '依赖解除后新轮巡第 2 项自动唤醒完成');
  assert.deepEqual(dispatched, [newIssue1.identifier, newIssue2.identifier], '旧轮巡的暂停事项绝不能被派发');
  assert.equal(service.task('team', oldIssue.id), undefined);
  const logs = service.logs(newPatrol.id);
  assert.ok(logs.some(({ action }) => action === '轮巡开始'), '日志应归属到新 patrolId');
  assert.ok(logs.some(({ action }) => action === '扫描完成'), '扫描完成日志应归属到新 patrolId');
  assert.ok(logs.some(({ action, detail }) => action === '并发占位' && detail.includes('/3')),
    '多轮巡下应正确读取当前 patrolId 的手动并发上限 local=3');
});
