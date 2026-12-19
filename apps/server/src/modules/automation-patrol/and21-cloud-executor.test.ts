import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';
import Fastify from 'fastify';
import { closeDatabase, openDatabase } from '../../db/client.ts';
import { migrateDatabase } from '../../db/migrate.ts';
import { appError, registerErrorHandling } from '../../http/errors.ts';
import { IssueService } from '../issues/service.ts';
import { fixtureMetrics } from './capacity-fixture.test-support.ts';
import { PatrolCloudExecutor } from './cloud-executor.ts';
import { Settings } from './contracts.ts';
import type { PatrolExecution } from './execution.ts';
import { PatrolBlock } from './repository.ts';
import { registerPatrolRoutes } from './routes.ts';
import { PatrolService } from './service.ts';

const git = (cwd: string, ...args: string[]) => execFileSync('git', args, {
  cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
}).trim();

function repository(root: string) {
  const remote = join(root, 'remote.git');
  const source = join(root, 'source');
  git(root, 'init', '--bare', remote);
  git(root, 'init', '--initial-branch=dev', source);
  writeFileSync(join(source, 'README.md'), 'A21 baseline\n');
  git(source, 'add', 'README.md');
  git(source, '-c', 'user.name=Test', '-c', 'user.email=test@example.test', 'commit', '-m', 'baseline');
  git(source, 'remote', 'add', 'origin', remote);
  git(source, 'push', 'origin', 'dev');
  return { source, remote };
}

function seed(db: ReturnType<typeof openDatabase>) {
  db.sqlite.exec(`
    INSERT INTO teams (id, name, key) VALUES ('team', 'A21 验收团队', 'A21');
    INSERT INTO projects (id, name, slug, team_id) VALUES ('project', 'A21 项目', 'a21-project', 'team');
    INSERT INTO agents (id, name, adapter_type, team_id, enabled) VALUES
      ('dispatcher', '调度员', 'external', 'team', 1),
      ('worker', '执行员', 'external', 'team', 1);
    INSERT INTO devices (id, name, public_key, fingerprint, token_hash, status, owner_id, team_id, paired_at, created_at)
      VALUES ('pc-1', 'PC 1', 'public-key-1', 'fingerprint-1', 'token-1', 'online', 'owner', 'team',
              '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z'),
             ('pc-2', 'PC 2', 'public-key-2', 'fingerprint-2', 'token-2', 'online', 'owner', 'team',
              '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z');
  `);
}

function copyIssue(from: ReturnType<typeof openDatabase>, to: ReturnType<typeof openDatabase>, issueId: string) {
  const row = from.sqlite.prepare('SELECT * FROM issues WHERE id=?').get(issueId) as Record<string, unknown>;
  const columns = Object.keys(row);
  to.sqlite.prepare(`INSERT INTO issues (${columns.map((column) => `"${column}"`).join(',')})
    VALUES (${columns.map(() => '?').join(',')})`).run(...columns.map((column) => row[column]) as never[]);
}

function abortPromise(signal: AbortSignal) {
  return new Promise<never>((_resolve, reject) => {
    if (signal.aborted) reject(new Error('取消'));
    signal.addEventListener('abort', () => reject(new Error('取消')), { once: true });
  });
}

function setupCell(t: test.TestContext, options: { failTurn?: boolean; gate?: boolean } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'daxe-a21-'));
  const { source } = repository(root);
  const cloudDb = openDatabase(join(root, 'cloud.db'));
  const pcDb = openDatabase(join(root, 'pc.db'));
  migrateDatabase(cloudDb);
  migrateDatabase(pcDb);
  seed(cloudDb);
  seed(pcDb);

  const cloudIssues = new IssueService(cloudDb);
  const issue = cloudIssues.create({ teamId: 'team', title: 'A21 轮巡执行器验收', projectId: 'project', state: 'todo' });
  copyIssue(cloudDb, pcDb, issue.id);
  const pcIssues = new IssueService(pcDb);

  const agent = (id: string) => ['dispatcher', 'worker'].includes(id) ? {
    id, name: id, adapterType: 'external' as const, adapterConfig: '{}', command: null, args: '[]', cwd: null,
    deviceId: 'pc-1', teamId: 'team', env: '{}', enabled: 1, modelRef: null,
  } : undefined;
  const unusedExecution: Pick<PatrolExecution, 'agent' | 'models' | 'list' | 'turn' | 'archive'> = {
    agent,
    models: async () => ({ models: [] }),
    list: async () => [],
    archive: async () => undefined,
    turn: async () => { throw new Error('云端不应执行轮巡'); },
  };
  const cloudService = new PatrolService({
    db: cloudDb, env: {}, issues: () => cloudIssues, eligible: () => true, metrics: fixtureMetrics,
    authorizeOwner: () => undefined, execution: unusedExecution,
  });

  let turns = 0;
  let release: (() => void) | undefined;
  const gate = options.gate ? new Promise<void>((resolve) => { release = resolve; }) : undefined;
  const execution: Pick<PatrolExecution, 'agent' | 'models' | 'list' | 'turn' | 'archive'> = {
    agent,
    models: async () => ({ models: [
      { id: 'flash', label: 'Flash', efforts: [{ id: 'medium', label: 'Medium' }] },
    ] }),
    list: async () => [],
    archive: async () => undefined,
    turn: async (turn) => {
      turns += 1;
      const session = { id: `session-${turns}`, agentId: turn.runner.agentId, directory: turn.directory };
      const runner = { ...turn.runner, model: 'flash', effort: 'medium' };
      turn.onSession(session, runner);
      turn.onStarted(runner);
      if (options.failTurn) {
        throw new PatrolBlock('隔离仓库缺少 origin/dev 基线', '补齐基线后重新运行。', { failureCode: 'repository-locked' });
      }
      if (gate) await Promise.race([gate, abortPromise(turn.signal)]);
      return { session, runner, output: 'A21 假智能体完成本轮。' };
    },
  };
  const pcService = new PatrolService({
    db: pcDb, env: {}, issues: () => pcIssues, eligible: () => true, metrics: fixtureMetrics,
    authorizeOwner: () => undefined, workspace: () => join(root, 'workspace'), execution,
  });

  const app = Fastify();
  registerErrorHandling(app);
  registerPatrolRoutes(app, {
    service: () => cloudService,
    dbPath: () => cloudDb.path,
    desktop: () => false,
    remote: (request) => Boolean(request.headers['x-test-user']),
    device: (request) => {
      const token = request.headers['x-daex-device-token'];
      if (token === 'token-pc-1') return { deviceId: 'pc-1', teamId: 'team' };
      if (token === 'token-pc-2') return { deviceId: 'pc-2', teamId: 'team' };
      return null;
    },
    authorize: (request, teamId, permission) => {
      const user = String(request.headers['x-test-user'] ?? '');
      if (!user || teamId !== 'team') throw appError('FORBIDDEN', '无权限');
      assert.ok(['team.read', 'settings.update', 'run.execute'].includes(permission));
      return user;
    },
  });

  const settings = Settings.parse({
    enabled: false,
    deviceId: 'pc-1',
    intervalMinutes: 15,
    dispatch: { agentId: 'dispatcher', model: 'flash', effort: 'medium' },
    executor: { agents: [{ agentId: 'worker', model: 'flash', effort: 'medium', permission: 'workspace-write' }] },
    reviewer: 'dispatch',
    escalation: null,
    projects: ['project'],
    issueIds: [issue.id],
    repositories: [{ projectId: 'project', address: source }],
    syncLinear: false,
  });
  cloudService.save('team', 'owner', settings);

  const fetchImpl = (async (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
    const raw = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    const url = new URL(raw);
    const headers: Record<string, string> = {};
    new Headers(init?.headers).forEach((value, key) => { headers[key] = value; });
    const response = await app.inject({
      method: (init?.method ?? 'GET') as 'GET',
      url: url.pathname + url.search,
      headers,
      ...(typeof init?.body === 'string' ? { payload: init.body } : {}),
    });
    return new Response(response.body, { status: response.statusCode, headers: { 'content-type': 'application/json' } });
  }) as typeof fetch;

  const executor = new PatrolCloudExecutor({
    baseUrl: 'http://cloud.test', token: 'token-pc-1', scope: 'team', local: pcService,
    actorId: 'owner', fetch: fetchImpl,
  });

  const get = (url: string, user = 'owner') => app.inject({ method: 'GET', url, headers: { 'x-test-user': user } });

  t.after(async () => {
    try { pcService.cancelExecution('team', issue.id); } catch { /* 已结束 */ }
    release?.();
    await executor.stop().catch(() => undefined);
    await pcService.close();
    await cloudService.close();
    await app.close();
    closeDatabase(pcDb);
    closeDatabase(cloudDb);
    rmSync(root, { recursive: true, force: true });
  });

  return {
    app, cloudDb, pcDb, cloudService, pcService, issue, executor, fetchImpl, get,
    turns: () => turns, release: () => release?.(),
  };
}

async function waitFor(predicate: () => boolean, label: string, timeout = 20_000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await delay(40);
  }
  assert.fail(`等待 ${label} 超时`);
}

test('AND-21 PC 领取云端命令、回传实际角色/会话/进度，暂停保留在途且重连不重复派单', { timeout: 60_000 }, async (t) => {
  const cell = setupCell(t, { gate: true });
  const start = cell.cloudService.control.command('team', 'owner', { commandId: 'start-1', type: 'start' });
  assert.equal(start.command.status, 'waiting_computer');

  const first = await cell.executor.syncOnce();
  assert.ok(['starting', 'running'].includes(first.state), first.state);
  assert.deepEqual(first.commands, [{ commandId: 'start-1', type: 'start', status: 'applied' }]);
  await waitFor(() => cell.pcService.task('team', cell.issue.id)?.phase === 'working', '本机执行回合开始');
  assert.equal(cell.turns(), 1);
  assert.equal((await cell.get('/api/automation/patrol/team/control')).json().state, 'running');

  // 第二次同步走心跳，并把实际角色/会话/进度回传云端。
  const second = await cell.executor.syncOnce();
  assert.equal(second.state, 'running');
  assert.deepEqual(second.commands, []);
  const report = cell.cloudService.remoteReport('team');
  assert.ok(report);
  assert.equal(report.tasks.length, 1);
  assert.equal(report.tasks[0]!.issueId, cell.issue.id);
  assert.equal(report.tasks[0]!.phase, 'working');
  assert.equal(report.tasks[0]!.agentId, 'worker');
  assert.equal(report.tasks[0]!.model, 'flash');
  assert.equal(report.tasks[0]!.sessionId, 'session-1');
  assert.ok(report.roles.some((role) => role.role === 'executor' && role.agentId === 'worker'));
  assert.ok(report.roles.some((role) => role.role === 'active' && role.sessionId === 'session-1'));
  assert.ok(report.sessions.some((session) => session.sessionId === 'session-1' && session.issueId === cell.issue.id));

  const status = await cell.get('/api/automation/patrol/team/status');
  assert.equal(status.statusCode, 200, status.body);
  assert.equal(status.json().items[0].sessionId, 'session-1');
  assert.equal((await cell.get('/api/automation/patrol/team/logs?before=999999')).statusCode, 200);

  // 暂停：停止后续轮巡，进行中的回合不取消。
  const pause = cell.cloudService.control.command('team', 'owner', { commandId: 'pause-1', type: 'pause' });
  assert.equal(pause.command.status, 'submitted');
  const paused = await cell.executor.syncOnce();
  assert.deepEqual(paused.commands, [{ commandId: 'pause-1', type: 'pause', status: 'applied' }]);
  assert.equal(cell.pcService.config('team')!.settings.enabled, false);
  assert.equal(cell.pcService.task('team', cell.issue.id)?.phase, 'working');
  assert.equal(cell.turns(), 1, '暂停不能重派或重启在途回合');
  assert.equal(await cell.pcService.tick('team', true), false);

  // 重连（新执行器实例）只续租，不重复执行已 applied 的 start/pause。
  const reconnect = new PatrolCloudExecutor({
    baseUrl: 'http://cloud.test', token: 'token-pc-1', scope: 'team', local: cell.pcService,
    actorId: 'owner', fetch: cell.fetchImpl,
  });
  const again = await reconnect.syncOnce();
  assert.equal(again.commands.length, 0);
  assert.equal(cell.turns(), 1);
  assert.equal(cell.pcService.task('team', cell.issue.id)?.phase, 'working');
  assert.equal((await cell.get('/api/automation/patrol/team/control')).json().state, 'paused');
  await reconnect.stop();
});

test('AND-21 回传阻塞、返修计数与日志，重复回传不重复日志', { timeout: 60_000 }, async (t) => {
  const cell = setupCell(t, { failTurn: true });
  cell.cloudService.control.command('team', 'owner', { commandId: 'start-1', type: 'start' });
  await cell.executor.syncOnce();
  await waitFor(() => cell.pcService.task('team', cell.issue.id)?.phase === 'blocked', '本机阻塞');

  const task = cell.pcService.task('team', cell.issue.id)!;
  task.repairs = 2;
  cell.pcDb.sqlite.prepare('UPDATE automation_patrol_tasks SET data=? WHERE issue_id=?')
    .run(JSON.stringify(task), cell.issue.id);
  await cell.executor.syncOnce();

  const report = cell.cloudService.remoteReport('team');
  assert.ok(report);
  const reported = report.tasks.find((item) => item.issueId === cell.issue.id)!;
  assert.equal(reported.phase, 'blocked');
  assert.equal(reported.repairs, 2);
  assert.match(String((reported.blocker as { reason?: string }).reason), /origin\/dev/);
  assert.equal((reported.recovery as { code?: string }).code, 'repository-locked');

  const countLogs = () => (cell.cloudDb.sqlite.prepare(
    'SELECT count(*) AS count FROM automation_patrol_report_logs WHERE team_id=?').get('team') as { count: number }).count;
  const firstLogs = countLogs();
  assert.ok(firstLogs > 0, '执行过程应回传日志');
  const page = await cell.get('/api/automation/patrol/team/logs?before=999999');
  assert.equal(page.statusCode, 200, page.body);
  assert.ok(page.json().logs.some((log: { action: string }) => log.action.includes('阻塞')));
  const exported = await cell.get('/api/automation/patrol/team/log');
  assert.ok(exported.json().content.trim().split('\n').length >= firstLogs);

  // 同一批日志再回传一次：云端按 (team, device, log_id) 去重。
  const replay = {
    patrolId: 'patrol-team', state: 'running', roles: [], tasks: [], sessions: [],
    logs: [{ id: 999_999, action: '回放验收', detail: '同一日志重放', createdAt: '2026-01-01T00:00:00.000Z' }],
  };
  const post = () => cell.app.inject({
    method: 'POST', url: '/api/automation/patrol/team/report',
    headers: { 'x-daex-device-token': 'token-pc-1' }, payload: replay,
  });
  const firstReplay = await post();
  const secondReplay = await post();
  assert.equal(firstReplay.statusCode, 200, firstReplay.body);
  assert.equal(secondReplay.statusCode, 200, secondReplay.body);
  assert.equal(firstReplay.json().acceptedLogs, 1);
  assert.equal(secondReplay.json().acceptedLogs, 0);
  assert.equal(countLogs(), firstLogs + 1);
});

test('AND-21 非租约持有电脑不能回传状态', { timeout: 30_000 }, async (t) => {
  const cell = setupCell(t, { gate: true });
  cell.cloudService.control.command('team', 'owner', { commandId: 'start-1', type: 'start' });
  await cell.executor.syncOnce();
  const response = await cell.app.inject({
    method: 'POST',
    url: '/api/automation/patrol/team/report',
    headers: { 'x-daex-device-token': 'token-pc-2' },
    payload: { patrolId: 'patrol-team', tasks: [], roles: [], sessions: [], logs: [] },
  });
  assert.equal(response.statusCode, 409, response.body);
  assert.equal(response.json().error.details.code, 'LEASE_REQUIRED');
});
