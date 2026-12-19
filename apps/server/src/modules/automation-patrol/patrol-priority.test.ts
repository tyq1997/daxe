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
import { IssueService } from '../issues/service.ts';
import { Settings } from './contracts.ts';
import type { PatrolExecution } from './execution.ts';
import { planPatrolQueue, type PatrolQueueIssue, type PatrolQueueRelation } from './priority.ts';
import { registerPatrolRoutes } from './routes.ts';
import { PatrolService } from './service.ts';
import { fixtureMetrics } from './capacity-fixture.test-support.ts';

const git = (cwd: string, ...args: string[]) =>
  execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();

const now = new Date('2026-12-12T00:00:00.000Z');
const baseIssue = (id: string, patch: Partial<PatrolQueueIssue> = {}): PatrolQueueIssue => ({
  id,
  identifier: id.toUpperCase(),
  title: id,
  projectId: 'project-1',
  state: 'todo',
  priority: 'medium',
  createdAt: new Date(now.getTime() - 60 * 60_000).toISOString(),
  archivedAt: null,
  ...patch,
});
const edge = (blocker: string, blocked: string): PatrolQueueRelation => ({
  type: 'blocks',
  issueId: blocker,
  relatedIssueId: blocked,
});

test('TAN-11157：23 个去重下游、菱形依赖与关键路径排序', () => {
  const issues = [
    baseIssue('root', { identifier: 'TAN-ROOT' }),
    baseIssue('old', {
      identifier: 'TAN-OLD',
      createdAt: new Date(now.getTime() - 10 * 24 * 3600_000).toISOString(),
    }),
    baseIssue('q1', { identifier: 'TAN-Q1' }),
    baseIssue('q2', { identifier: 'TAN-Q2' }),
    baseIssue('q3', { identifier: 'TAN-Q3' }),
    baseIssue('q4', { identifier: 'TAN-Q4' }),
    baseIssue('q5', { identifier: 'TAN-Q5' }),
    baseIssue('d1', { identifier: 'TAN-D1' }),
    baseIssue('d2', { identifier: 'TAN-D2', projectId: 'project-2' }),
    baseIssue('shared', { identifier: 'TAN-SHARED', projectId: 'project-2' }),
    baseIssue('other', { identifier: 'TAN-OTHER' }),
    baseIssue('o1', { identifier: 'TAN-O1' }),
    baseIssue('o2', { identifier: 'TAN-O2' }),
    baseIssue('o3', { identifier: 'TAN-O3' }),
    ...[1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20].map((index) =>
      baseIssue(`c${index}`, { identifier: `TAN-C${String(index).padStart(2, '0')}` }),
    ),
  ];
  const relations = [
    ...Array.from({ length: 20 }, (_, index) => edge('root', `c${index + 1}`)),
    edge('root', 'd1'),
    edge('root', 'd2'),
    edge('d1', 'shared'),
    edge('d2', 'shared'),
    edge('q1', 'q2'),
    edge('q2', 'q3'),
    edge('q3', 'q4'),
    edge('q4', 'q5'),
    edge('other', 'o1'),
    edge('other', 'o2'),
    edge('o2', 'o3'),
  ];
  const plan = planPatrolQueue({
    issues,
    scopedIssueIds: issues.map(({ id }) => id),
    relations,
    terminalStates: ['done', 'canceled'],
    now,
  });

  const root = plan.byId.get('root')!;
  assert.equal(root.downstream, 23, '共享后继只计一次，菱形不会重复计数');
  assert.equal(root.criticalPath, 2, 'root → d1/d2 → shared 是最长剩余路径');
  assert.match(root.reason, /关键路径 2/);
  assert.match(root.reason, /去重下游 23/);
  assert.equal(root.executable, true);

  assert.equal(plan.byId.get('q1')!.criticalPath, 4);
  assert.ok(
    plan.executable.findIndex(({ issue }) => issue.id === 'q1') <
      plan.executable.findIndex(({ issue }) => issue.id === 'root'),
    '关键路径更长的事项先排',
  );
  assert.ok(
    plan.executable.findIndex(({ issue }) => issue.id === 'root') <
      plan.executable.findIndex(({ issue }) => issue.id === 'other'),
    '影响范围更大的事项先排',
  );
  assert.equal(plan.byId.get('other')!.criticalPath, 2);
  assert.equal(plan.byId.get('other')!.downstream, 3);
  assert.equal(plan.executable[0]!.issue.id, 'old', '等待最久的事项按公平阈值排在队首');
  assert.match(plan.executable[0]!.reason, /公平轮转/);

  const blockedIssues = [
    ...issues,
    baseIssue('up', { identifier: 'TAN-UP' }),
    baseIssue('down', { identifier: 'TAN-DOWN' }),
  ];
  const blockedPlan = planPatrolQueue({
    issues: blockedIssues,
    scopedIssueIds: blockedIssues.map(({ id }) => id),
    relations: [...relations, edge('up', 'down')],
    terminalStates: ['done', 'canceled'],
    now,
  });
  const down = blockedPlan.byId.get('down')!;
  assert.equal(down.executable, false);
  assert.deepEqual(
    down.blockers.map(({ identifier }) => identifier),
    ['TAN-UP'],
  );
  assert.match(down.reason, /前置未完成：TAN-UP（todo）/);
  assert.ok(!blockedPlan.executable.some(({ issue }) => issue.id === 'down'));
});

test('TAN-11157：跨项目依赖、完成前置与等待阈值', () => {
  const issues = [
    baseIssue('cross-a', { identifier: 'TAN-A', projectId: 'project-1' }),
    baseIssue('cross-b', { identifier: 'TAN-B', projectId: 'project-2' }),
    baseIssue('done', { identifier: 'TAN-DONE', state: 'done', projectId: 'project-2' }),
    baseIssue('unlocked', { identifier: 'TAN-UNLOCKED', projectId: 'project-1' }),
  ];
  const relations = [
    edge('cross-a', 'cross-b'),
    { type: 'blocked_by', issueId: 'cross-b', relatedIssueId: 'cross-a' },
    edge('done', 'unlocked'),
  ];
  const plan = planPatrolQueue({
    issues,
    scopedIssueIds: issues.map(({ id }) => id),
    relations,
    terminalStates: ['done', 'canceled'],
    now,
  });
  assert.equal(plan.byId.get('cross-b')!.executable, false);
  assert.deepEqual(
    plan.byId.get('cross-b')!.blockers.map(({ identifier }) => identifier),
    ['TAN-A'],
  );
  assert.equal(plan.byId.get('cross-b')!.blockers.length, 1, 'blocks 与 blocked_by 指向同一前置时只计一次');
  assert.equal(plan.byId.get('unlocked')!.executable, true, '已完成前置不阻塞');
  assert.deepEqual(plan.byId.get('unlocked')!.blockers, []);

  const agedPlan = planPatrolQueue({
    issues: [
      baseIssue('ordinary', {
        identifier: 'TAN-ORDINARY',
        createdAt: new Date(now.getTime() - 3 * 3600_000).toISOString(),
      }),
      baseIssue('critical', { identifier: 'TAN-CRITICAL' }),
      baseIssue('unlocked', { identifier: 'TAN-UNLOCKED' }),
    ],
    scopedIssueIds: ['ordinary', 'critical', 'unlocked'],
    relations: [edge('critical', 'unlocked')],
    terminalStates: ['done', 'canceled'],
    now,
    fairnessMs: 2 * 3600_000,
  });
  assert.equal(agedPlan.executable[0]!.issue.id, 'ordinary');
  assert.equal(agedPlan.executable[0]!.aged, true);
  assert.equal(agedPlan.byId.get('critical')!.criticalPath, 1);
});

test('TAN-11157：环路可定位，且不拖住普通事项', () => {
  const issues = [
    baseIssue('cycle-a', { identifier: 'TAN-CYCLE-A', projectId: 'project-1' }),
    baseIssue('cycle-b', { identifier: 'TAN-CYCLE-B', projectId: 'project-2' }),
    baseIssue('cycle-blocked', { identifier: 'TAN-CYCLE-BLOCKED', projectId: 'project-2' }),
    baseIssue('normal', { identifier: 'TAN-NORMAL', projectId: 'project-1' }),
  ];
  const plan = planPatrolQueue({
    issues,
    scopedIssueIds: issues.map(({ id }) => id),
    relations: [
      edge('cycle-a', 'cycle-b'),
      edge('cycle-b', 'cycle-a'),
      edge('cycle-a', 'cycle-blocked'),
    ],
    terminalStates: ['done', 'canceled'],
    now,
  });
  assert.deepEqual(plan.cycles, [['TAN-CYCLE-A', 'TAN-CYCLE-B']]);
  assert.match(plan.byId.get('cycle-a')!.reason, /依赖环路：TAN-CYCLE-A → TAN-CYCLE-B/);
  assert.deepEqual(plan.byId.get('cycle-a')!.cycle, ['TAN-CYCLE-A', 'TAN-CYCLE-B']);
  assert.equal(plan.byId.get('cycle-a')!.executable, false);
  assert.equal(plan.byId.get('cycle-blocked')!.executable, false);
  assert.deepEqual(
    plan.byId.get('cycle-blocked')!.blockers.map(({ identifier }) => identifier),
    ['TAN-CYCLE-A'],
  );
  assert.equal(plan.byId.get('normal')!.executable, true, '其他事项不应被环路整体拖住');
  assert.deepEqual(plan.byId.get('normal')!.blockers, []);
});

test('TAN-11157：扫描等待未完成前置，解除后下一轮开工并留日志', { timeout: 90_000 }, async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'daxe-patrol-priority-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const repo = join(root, 'source');
  const remote = join(root, 'remote.git');
  git(root, 'init', '--bare', remote);
  git(root, 'init', '--initial-branch=dev', repo);
  writeFileSync(join(repo, 'README.md'), 'baseline');
  git(repo, 'add', 'README.md');
  git(
    repo,
    '-c',
    'user.name=Test',
    '-c',
    'user.email=test@example.test',
    'commit',
    '-m',
    'Initial',
  );
  git(repo, 'remote', 'add', 'origin', remote);
  git(repo, 'push', 'origin', 'dev');

  const db = openDatabase(join(root, 'test.db'));
  migrateDatabase(db);
  db.sqlite.prepare("INSERT INTO teams (id,name,key) VALUES ('team','关键路径','KEY')").run();
  for (const project of ['project-1', 'project-2']) {
    db.sqlite
      .prepare("INSERT INTO projects (id,name,slug,team_id) VALUES (?,?,?,'team')")
      .run(project, project, project);
  }
  db.sqlite
    .prepare(
      "INSERT INTO agents (id,name,adapter_type,team_id,enabled) VALUES ('worker','worker','external','team',1)",
    )
    .run();
  const issues = new IssueService(db);
  const blocker = issues.create({
    teamId: 'team',
    title: '前置事项',
    projectId: 'project-1',
    state: 'todo',
  });
  const downstream = issues.create({
    teamId: 'team',
    title: '下游事项',
    projectId: 'project-2',
    state: 'todo',
  });
  issues.addRelation(blocker.id, 'blocks', downstream.id);

  const turns: string[] = [];
  const archives: string[] = [];
  let releaseWork!: () => void;
  const workGate = new Promise<void>((resolve) => {
    releaseWork = resolve;
  });
  const execution: Pick<PatrolExecution, 'agent' | 'models' | 'list' | 'turn' | 'archive'> = {
    agent: (id) =>
      id === 'worker'
        ? {
            id,
            name: id,
            adapterType: 'external',
            adapterConfig: '{}',
            command: null,
            args: '[]',
            cwd: null,
            deviceId: null,
            teamId: 'team',
            env: '{}',
            enabled: 1,
            modelRef: null,
          }
        : undefined,
    models: async () => ({ models: [{ id: 'flash', label: 'Flash', efforts: [] }] }),
    list: async () => [],
    archive: async (session) => {
      archives.push(session.id);
    },
    turn: async (turn) => {
      turns.push(turn.issue.identifier);
      const session = turn.session ?? {
        id: 'session-' + turns.length,
        directory: turn.directory,
        agentId: turn.runner.agentId,
      };
      turn.onSession(session, turn.runner);
      turn.onStarted(turn.runner);
      if (turn.mode === 'work') {
        await workGate;
        writeFileSync(join(turn.directory, `${turn.issue.identifier}.txt`), String(turns.length));
        git(turn.directory, 'add', '.');
        git(
          turn.directory,
          '-c',
          'user.name=Test',
          '-c',
          'user.email=test@example.test',
          'commit',
          '-m',
          'Work',
        );
      }
      return { session, runner: turn.runner, output: '已提交' };
    },
  };
  const service = new PatrolService({ metrics: fixtureMetrics,
    db,
    env: {},
    issues: () => issues,
    eligible: () => true,
    authorizeOwner: () => undefined,
    workspace: () => root,
    execution,
    verifyMerge: async () => undefined,
  });
  const app = Fastify();
  registerPatrolRoutes(app, {
    service: () => service,
    desktop: () => false,
    dbPath: () => db.path,
    authorize: () => 'owner',
  });
  const waitFor = async (id: string, phase: string) => {
    const deadline = Date.now() + 45_000;
    while (Date.now() < deadline) {
      const task = service.task('team', id);
      if (task?.phase === phase) return task;
      await delay(30);
    }
    assert.fail(`等待 ${phase} 超时：${JSON.stringify(service.task('team', id))}`);
  };
  try {
    service.save(
      'team',
      'owner',
      Settings.parse({
        enabled: true,
        capacity: { teamLimit: 0 },
        dispatch: { agentId: 'worker' },
        executor: { agentId: 'worker' },
        reviewer: null,
        projects: ['project-1', 'project-2'],
        repositories: [
          { projectId: 'project-1', address: repo },
          { projectId: 'project-2', address: repo },
        ],
        syncLinear: false,
      }),
    );
    assert.equal(await service.tick('team', true), true);

    assert.equal(service.task('team', downstream.id), undefined, '前置未完成时不得建执行任务');
    const queued = service.queue('team')!;
    const waiting = queued.waiting.find(({ issue }) => issue.id === downstream.id)!;
    assert.ok(waiting);
    assert.deepEqual(
      waiting.blockers.map(({ identifier }) => identifier),
      [blocker.identifier],
    );
    assert.match(waiting.reason, new RegExp(`前置未完成：${blocker.identifier}`));
    assert.ok(
      service
        .logs('team')
        .some(({ action, detail }) => action === '等待前置' && detail.includes(blocker.identifier)),
    );

    const response = await app.inject({ url: '/api/automation/patrol/team/queue' });
    assert.equal(response.statusCode, 200);
    const body = response.json<{
      waiting: Array<{ issue: { id: string }; blockers: Array<{ identifier: string }> }>;
    }>();
    assert.ok(
      body.waiting.some(
        ({ issue, blockers }) =>
          issue.id === downstream.id &&
          blockers.some(({ identifier }) => identifier === blocker.identifier),
      ),
    );

    // The same locked executor must stay queued across duplicate scans.
    const deadline = Date.now() + 15000;
    while (!service.task('team', blocker.id)?.capacityWait && Date.now() < deadline) await delay(25);
    assert.match(service.task('team', blocker.id)?.capacityWait ?? '', /团队硬上限/);
    assert.equal(turns.length, 0);
    await service.tick('team', true);
    while (service.isProcessing(blocker.id) && Date.now() < deadline) await delay(25);
    assert.equal(turns.length, 0);
    const config = service.config('team')!;
    service.save('team', 'owner', { ...config.settings, capacity: { automatic: true, teamLimit: 1 } });
    await service.tick('team', true);
    releaseWork();
    await waitFor(blocker.id, 'done');
    assert.equal(issues.get(downstream.id).state, 'todo');
    assert.equal(await service.tick('team', true), true);
    await waitFor(downstream.id, 'done');
    assert.ok(turns.includes(downstream.identifier), '前置完成后下游在下一轮开工');
    assert.ok(service.queue('team')!.waiting.every(({ issue }) => issue.id !== downstream.id));
    assert.equal(issues.get(downstream.id).state, 'done');
    assert.ok(archives.length >= 2);
  } finally {
    await app.close();
    await service.close();
    closeDatabase(db);
  }
});
