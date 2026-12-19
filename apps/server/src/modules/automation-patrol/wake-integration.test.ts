import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';
import Fastify from 'fastify';
import { closeDatabase, openDatabase } from '../../db/client.ts';
import { migrateDatabase } from '../../db/migrate.ts';
import { appError } from '../../http/errors.ts';
import { IssueService } from '../issues/service.ts';
import { Settings } from './contracts.ts';
import type { PatrolExecution } from './execution.ts';
import { registerPatrolRoutes } from './routes.ts';
import { PatrolService } from './service.ts';
import { fixtureMetrics } from './capacity-fixture.test-support.ts';

const git = (cwd: string, ...args: string[]) =>
  execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();

async function until(check: () => boolean, timeoutMs = 20_000, label = '条件') {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (check()) return;
    await delay(50);
  }
  assert.fail(`等待${label}超时`);
}

test('依赖解除后 5 秒内唤醒派发，重复事件不重派，暂停与派单竞争不派单', { timeout: 120_000 }, async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'daxe-patrol-wake-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const repo = join(root, 'repo');
  const remote = join(root, 'remote.git');
  const data = join(root, 'data');
  mkdirSync(data);
  git(root, 'init', '--bare', remote);
  git(root, 'init', '--initial-branch=dev', repo);
  git(repo, 'config', 'user.name', 'Test');
  git(repo, 'config', 'user.email', 'test@example.test');
  writeFileSync(join(repo, 'README.md'), 'baseline\n');
  git(repo, 'add', 'README.md');
  git(repo, 'commit', '-m', 'baseline');
  git(repo, 'remote', 'add', 'origin', remote);
  git(repo, 'push', 'origin', 'dev');

  const db = openDatabase(join(data, 'test.db'));
  migrateDatabase(db);
  db.sqlite.prepare("INSERT INTO teams (id,name,key) VALUES ('team','唤醒团队','WAK')").run();
  db.sqlite.prepare("INSERT INTO projects (id,name,slug,team_id) VALUES ('project','唤醒','wake','team')").run();
  db.sqlite.prepare("INSERT INTO agents (id,name,adapter_type,team_id,enabled) VALUES ('worker','worker','external','team',1)").run();
  const issues = new IssueService(db);
  const blocker = issues.create({ teamId: 'team', title: '依赖前置', projectId: 'project', state: 'todo' });
  const dependent = issues.create({ teamId: 'team', title: '依赖后置', projectId: 'project', state: 'todo' });
  issues.addRelation(dependent.id, 'blocked_by', blocker.id);

  const workTurns: string[] = [];
  let sessions = 0;
  let busyGateEntered!: () => void;
  let releaseBusyGate!: () => void;
  const busyEntered = new Promise<void>((resolve) => { busyGateEntered = resolve; });
  const busyGate = new Promise<void>((resolve) => { releaseBusyGate = resolve; });
  const execution: Pick<PatrolExecution, 'agent' | 'models' | 'list' | 'turn' | 'archive' | 'sessionBusy'> = {
    agent: (id) => id === 'worker' ? { id, name: id, adapterType: 'external', adapterConfig: '{}', command: null,
      args: '[]', cwd: null, deviceId: null, teamId: 'team', env: '{}', enabled: 1, modelRef: null } : undefined,
    models: async () => ({ models: [{ id: 'flash', label: 'Flash', efforts: [{ id: 'low', label: 'Low' }] }] }),
    list: async () => [],
    archive: async () => undefined,
    sessionBusy: async (_agent, id) => {
      if (id === 'gated-session') {
        busyGateEntered();
        await busyGate;
        return true;
      }
      if (id === 'live-session') return true;
      return false;
    },
    turn: async (turn) => {
      const session = turn.session ?? { id: 'session-' + (++sessions), directory: turn.directory, agentId: turn.runner.agentId };
      turn.onSession(session, turn.runner);
      turn.onStarted(turn.runner);
      if (turn.mode === 'work') {
        workTurns.push(turn.issue.identifier);
        writeFileSync(join(turn.directory, 'change-' + sessions + '.txt'), String(sessions) + '\n');
        git(turn.directory, 'add', '.');
        git(turn.directory, 'commit', '-m', 'work ' + sessions);
      }
      return { session, runner: { ...turn.runner, model: turn.runner.model ?? 'flash', effort: turn.runner.effort ?? 'low' }, output: '完成' };
    },
  };
  const service = new PatrolService({ metrics: fixtureMetrics,
    db, env: {}, issues: () => issues, eligible: (id) => id !== dependent.id || issues.get(blocker.id).state === 'done',
    authorizeOwner: () => undefined, workspace: () => root, execution, verifyMerge: async () => undefined,
  });
  try {
    service.save('team', 'owner', Settings.parse({ enabled: true, dispatch: { agentId: 'worker' }, executor: { agentId: 'worker' },
      reviewer: null, projects: ['project'], repositories: [{ projectId: 'project', address: repo }], syncLinear: false }));
    service.start();

    await until(() => issues.get(blocker.id).state === 'done', 30_000, '前置事项完成');
    await until(() => service.task('team', dependent.id)?.phase === 'done', 30_000, '依赖事项完成');
    assert.equal(workTurns.filter((id) => id === dependent.identifier).length, 1, '依赖解除后只派发一次');

    const stats = service.wakeStats('team');
    console.log('[TAN-11158] 依赖解除到进入派发队列延迟（ms）', JSON.stringify(stats));
    assert.ok(stats.count >= 1, '应记录唤醒派发延迟样本');
    assert.ok(stats.p50 !== null && stats.p50 <= 5_000, `P50 应不超过 5 秒：${JSON.stringify(stats)}`);
    assert.ok(stats.p95 !== null && stats.p95 <= 5_000, `P95 应不超过 5 秒：${JSON.stringify(stats)}`);
    const logs = service.logs('team');
    assert.ok(logs.some(({ action, detail }) => action === '唤醒派单' && detail.includes('进入派发队列')));
    assert.ok(logs.some(({ action, detail }) => action === '唤醒延迟统计' && /P50 \d+ ms.*P95 \d+ ms/.test(detail)));

    // 重复投递同一事件：窗口内去重，且已完成事项不会再起会话。
    for (let index = 0; index < 5; index++) {
      service.notify('team', { kind: 'delivery', issueId: dependent.id, key: 'duplicate-delivery' });
    }
    await delay(600);
    assert.equal(workTurns.filter((id) => id === dependent.identifier).length, 1, '重复事件不得重复派单');

    // 暂停：不再接受新事件、不扫描、不派发；在途任务和返修计数保留。
    const paused = service.setEnabled('team', 'owner', false);
    assert.equal(paused.changed, true);
    assert.equal(paused.settings.enabled, false);
    const blockedIssue = issues.create({ teamId: 'team', title: '暂停后新增', projectId: 'project', state: 'todo' });
    assert.equal(service.notify('team', { kind: 'issue', issueId: blockedIssue.id }), false);
    assert.equal(await service.tick('team', true), false);
    await delay(600);
    assert.equal(workTurns.includes(blockedIssue.identifier), false, '暂停期间不得派发');
    assert.equal(service.task('team', blockedIssue.id), undefined, '暂停期间事件不应建立派发任务');

    // 丢失唤醒事件：暂停期间创建的事项没有 outbox 行，直接恢复启用状态但不发唤醒，
    // 模拟事件丢失后由定时补扫（tick）按库中状态重新发现并派发。
    const fallbackIssue = issues.create({ teamId: 'team', title: '丢失事件补扫', projectId: 'project', state: 'todo' });
    db.sqlite.prepare(`UPDATE automation_patrol_configs SET enabled=1,
      settings=json_set(settings,'$.enabled',json('true')), next_at=0 WHERE team_id='team'`).run();
    assert.equal(await service.tick('team'), true, '定时补扫应发现丢事件的可派发事项');
    await until(() => workTurns.includes(fallbackIssue.identifier), 15_000, '补扫派发');
    await until(() => service.task('team', fallbackIssue.id)?.phase === 'done', 30_000, '补扫事项完成');
    assert.equal(service.setEnabled('team', 'owner', false).changed, true);
    assert.equal(service.task('team', fallbackIssue.id)?.repairs, 0);

    // 恢复：立即复核并派发；重复点击保持幂等。
    const resumed = service.setEnabled('team', 'owner', true);
    assert.equal(resumed.changed, true);
    assert.equal(resumed.settings.enabled, true);
    await until(() => workTurns.includes(blockedIssue.identifier), 15_000, '恢复后派发');
    const repeated = service.setEnabled('team', 'owner', true);
    assert.equal(repeated.changed, false);
    await delay(400);
    assert.equal(workTurns.filter((id) => id === blockedIssue.identifier).length, 1, '重复开始不得重复派单');
    await until(() => service.task('team', blockedIssue.id)?.phase === 'done', 30_000, '恢复事项完成');

    // 暂停与派单竞争：扫描在复核在途会话时被暂停，之后不得再派发已排队事项。
    const gated = issues.create({ teamId: 'team', title: '在途复核', projectId: 'project', state: 'in_progress' });
    const gatedTask = {
      issueId: gated.id, identifier: gated.identifier, title: gated.title, projectId: 'project', projectName: '唤醒',
      phase: 'working', repairs: 2, runner: { agentId: 'worker', permission: 'read-only' },
      session: { id: 'gated-session', agentId: 'worker', directory: repo }, attemptedAt: new Date().toISOString(),
      activity: { agentName: 'worker', runner: { agentId: 'worker', permission: 'read-only' }, startedAt: new Date().toISOString(), sessionId: 'gated-session' },
      repository: repo, worktree: repo,
    };
    db.sqlite.prepare('INSERT INTO automation_patrol_tasks(issue_id,team_id,project_id,phase,data) VALUES(?,?,?,?,?)')
      .run(gated.id, 'team', 'project', 'working', JSON.stringify(gatedTask));
    const raced = issues.create({ teamId: 'team', title: '竞争排队', projectId: 'project', state: 'todo' });
    const scanning = service.tick('team', true);
    await busyEntered;
    service.setEnabled('team', 'owner', false);
    releaseBusyGate();
    await scanning;
    await delay(300);
    assert.equal(workTurns.includes(raced.identifier), false, '暂停后不得派发本轮队列');
    assert.equal(service.task('team', raced.id)?.phase, 'ready');
    assert.equal(service.task('team', gated.id)?.repairs, 2, '暂停不得重置在途进度与返修计数');
    service.setEnabled('team', 'owner', true);
    await until(() => workTurns.includes(raced.identifier), 15_000, '重新开始后派发竞争事项');
    await until(() => service.task('team', raced.id)?.phase === 'done', 30_000, '竞争事项完成');

    // 进程重启：在途会话只复核，不重派；新建服务实例后仍读同一份持久化状态。
    await service.close();
    const live = issues.create({ teamId: 'team', title: '重启在途', projectId: 'project', state: 'in_progress' });
    const idle = issues.create({ teamId: 'team', title: '重启空闲', projectId: 'project', state: 'in_progress' });
    const task = (issue: typeof live, sessionId: string, phase: string) => ({
      issueId: issue.id, identifier: issue.identifier, title: issue.title, projectId: 'project', projectName: '唤醒',
      phase, repairs: 1, runner: { agentId: 'worker', permission: 'read-only' },
      session: { id: sessionId, agentId: 'worker', directory: repo }, attemptedAt: new Date().toISOString(),
      activity: { agentName: 'worker', runner: { agentId: 'worker', permission: 'read-only' }, startedAt: new Date().toISOString(), sessionId },
      repository: repo, worktree: repo,
    });
    const insert = db.sqlite.prepare('INSERT INTO automation_patrol_tasks(issue_id,team_id,project_id,phase,data) VALUES(?,?,?,?,?)');
    insert.run(live.id, 'team', 'project', 'working', JSON.stringify(task(live, 'live-session', 'working')));
    insert.run(idle.id, 'team', 'project', 'reviewing', JSON.stringify(task(idle, 'idle-session', 'reviewing')));
    const workBeforeRestart = workTurns.length;
    const restarted = new PatrolService({ metrics: fixtureMetrics,
      db, env: {}, issues: () => issues, eligible: () => true, authorizeOwner: () => undefined, workspace: () => root,
      execution, verifyMerge: async () => undefined,
    });
    try {
      restarted.start();
      await until(() => restarted.task('team', idle.id)?.phase === 'blocked', 10_000, '重启后复核中断任务');
      assert.equal(restarted.task('team', live.id)?.phase, 'working');
      assert.equal(restarted.task('team', live.id)?.repairs, 1);
      assert.equal(restarted.task('team', idle.id)?.blocker?.resume, 'awaiting_review');
      assert.equal(workTurns.length, workBeforeRestart, '重启不得重派在途会话');
    } finally {
      await restarted.close();
    }
  } finally {
    await service.close();
    closeDatabase(db);
  }
});

test('启停接口幂等、只改启用状态并校验跨团队权限', async () => {
  const db = openDatabase(':memory:');
  const app = Fastify();
  migrateDatabase(db);
  db.sqlite.prepare("INSERT INTO teams (id,name,key) VALUES ('team','团队','ONE'),('other','其他','TWO')").run();
  db.sqlite.prepare("INSERT INTO projects (id,name,slug,team_id) VALUES ('project','项目','project','team')").run();
  db.sqlite.prepare("INSERT INTO agents (id,name,adapter_type,team_id,enabled) VALUES ('worker','worker','external','team',1)").run();
  const service = new PatrolService({ metrics: fixtureMetrics, db, env: {}, issues: () => new IssueService(db), eligible: () => true,
    authorizeOwner: () => undefined });
  try {
    const settings = { ...Settings.parse({ enabled: false, dispatch: { agentId: 'worker' }, projects: ['project'],
      issueIds: [], instructions: '保留这段配置' }) };
    db.sqlite.prepare('INSERT INTO automation_patrol_configs(id,team_id,owner_id,settings,enabled) VALUES(?,?,?,?,?)')
      .run('patrol-team', 'team', 'owner', JSON.stringify(settings), 0);
    db.sqlite.prepare('INSERT INTO automation_patrol_configs(id,team_id,owner_id,settings,enabled) VALUES(?,?,?,?,?)')
      .run('patrol-other', 'other', 'other-owner', JSON.stringify(Settings.parse({ enabled: false, dispatch: { agentId: 'worker' } })), 0);
    let desktop = true;
    registerPatrolRoutes(app, {
      service: () => service, desktop: () => desktop, dbPath: () => db.path,
      authorize: (_request, teamId) => {
        if (teamId !== 'team') throw appError('FORBIDDEN', '无权限');
        return 'actor';
      },
    });
    const path = '/api/automation/patrol/team/state';
    const start = await app.inject({ method: 'PATCH', url: path, payload: { enabled: true } });
    assert.equal(start.statusCode, 200);
    assert.equal(start.json().changed, true);
    assert.equal(start.json().settings.enabled, true);
    assert.equal(start.json().settings.instructions, '保留这段配置', '不得用旧快照覆盖其他配置');
    const again = await app.inject({ method: 'PATCH', url: path, payload: { enabled: true } });
    assert.equal(again.statusCode, 200);
    assert.equal(again.json().changed, false, '重复开始应幂等');
    const pause = await app.inject({ method: 'PATCH', url: path, payload: { enabled: false } });
    assert.equal(pause.statusCode, 200);
    assert.equal(pause.json().settings.enabled, false);
    const other = db.sqlite.prepare('SELECT enabled FROM automation_patrol_configs WHERE team_id=?').get('other') as { enabled: number };
    assert.equal(other.enabled, 0, '跨团队状态不受影响');
    assert.equal((await app.inject({ method: 'PATCH', url: '/api/automation/patrol/other/state', payload: { enabled: true } })).statusCode, 403);
    desktop = false;
    assert.equal((await app.inject({ method: 'PATCH', url: path, payload: { enabled: true } })).statusCode, 403);
    desktop = true;
    assert.equal((await app.inject({ method: 'PATCH', url: path, payload: { enabled: 'yes' } })).statusCode, 400);
    assert.equal((await app.inject({ method: 'PATCH', url: '/api/automation/patrol/missing/state', payload: { enabled: true } })).statusCode, 403);
    const logs = service.logs('team');
    assert.ok(logs.some(({ action, detail }) => action === '开始轮巡' && detail.includes('actor')));
    assert.ok(logs.some(({ action, detail }) => action === '暂停轮巡' && detail.includes('在途会话继续')));
    assert.ok(logs.some(({ action, detail }) => action === '开始轮巡' && detail.includes('无变更')));
  } finally {
    await app.close();
    await service.close();
    closeDatabase(db);
  }
});
