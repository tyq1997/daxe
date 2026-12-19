import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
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
import { executionChoices, selectedAgentExecution, selectedExecution } from './executor-selection.ts';
import type { PatrolExecution } from './execution.ts';
import { PatrolService } from './service.ts';
import { fixtureMetrics } from './capacity-fixture.test-support.ts';
import { registerPatrolRoutes } from './routes.ts';
import { contains, fetchDev, importCommit, mergeDev, PatrolBlock, PatrolMergeConflict, PatrolMergeTestFailure, provisionRepository, repositoriesIn, repositoryOptionsIn, sameRepository, verifyMergedProject } from './repository.ts';

const git = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();

test('轮巡日志按团队从新到旧分页，刷新后游标稳定且导出包含全部日志', async () => {
  const db = openDatabase(':memory:');
  const app = Fastify();
  const service = new PatrolService({ metrics: fixtureMetrics, db, env: {}, issues: () => new IssueService(db), eligible: () => true,
    authorizeOwner: () => undefined });
  try {
    migrateDatabase(db);
    db.sqlite.exec("INSERT INTO teams (id, name, key) VALUES ('team','团队','PAT'),('other','其他团队','OTR')");
    registerPatrolRoutes(app, {
      service: () => service, desktop: () => false, dbPath: () => db.path,
      authorize: (_request, teamId, permission) => {
        assert.equal(permission, 'team.read');
        if (teamId !== 'team') throw appError('FORBIDDEN', '无团队读取权限');
        return 'owner';
      },
    });
    const path = '/api/automation/patrol/team';
    const getPage = async (url: string) => {
      const response = await app.inject({ method: 'GET', url });
      assert.equal(response.statusCode, 200);
      assert.equal(response.headers['cache-control'], 'no-store');
      const { logs, hasOlderLogs } = response.json<{ logs: { id: number }[]; hasOlderLogs: boolean }>();
      return { ids: logs.map(({ id }) => id), hasOlderLogs };
    };
    assert.deepEqual(await getPage(path), { ids: [], hasOlderLogs: false });
    const config = JSON.stringify({ dispatch: { agentId: 'dispatcher' }, projects: null });
    const save = db.sqlite.prepare('INSERT INTO automation_patrol_configs(id,team_id,owner_id,settings) VALUES (?, ?, ?, ?)');
    save.run('patrol-team', 'team', 'owner', config);
    save.run('patrol-other', 'other', 'other-owner', config);
    const overview = await app.inject({ url: '/api/automation/patrol' });
    assert.equal(overview.statusCode, 200);
    assert.deepEqual(Object.keys(overview.json().items[0]).includes('id'), true);
    assert.deepEqual(overview.json().items.map(({ teamId }: { teamId: string }) => teamId), ['team']);
    const insert = db.sqlite.prepare("INSERT INTO automation_patrol_log(team_id,action,detail,created_at) VALUES (?,'operation','test','2026-01-01')");
    for (let i = 0; i < 10; i++) {
      insert.run('team');
      insert.run('other');
    }
    assert.deepEqual(await getPage(path), { ids: [19,17,15,13,11], hasOlderLogs: true });
    insert.run('team');
    assert.deepEqual(await getPage(path + '/logs?before=11'), { ids: [9,7,5,3,1], hasOlderLogs: false });
    assert.deepEqual(await getPage(path + '/logs?before=1'), { ids: [], hasOlderLogs: false });
    assert.deepEqual(await getPage(path), { ids: [21,19,17,15,13], hasOlderLogs: true });
    assert.deepEqual(await getPage(path + '/logs?before=13'), { ids: [11,9,7,5,3], hasOlderLogs: true });
    assert.deepEqual(await getPage(path + '/logs?before=3'), { ids: [1], hasOlderLogs: false });
    assert.deepEqual(await getPage(path + '/logs?before=9007199254740991'), { ids: [21,19,17,15,13], hasOlderLogs: true });
    for (const invalid of ['', '?before=0', '?before=-1', '?before=1.5', '?before=1e3', '?before=9007199254740992', '?before=3&before=4']) {
      assert.equal((await app.inject({ url: path + '/logs' + invalid })).statusCode, 400);
    }
    assert.equal((await app.inject({ url: '/api/automation/patrol/other/logs?before=99' })).statusCode, 403);
    const cache = await app.inject({ url: path + '/verification-cache' });
    assert.equal(cache.statusCode, 200);
    assert.equal(cache.headers['cache-control'], 'no-store');
    const cacheStats = cache.json<{ cacheDir: string; runs: number; hitRate: number }>();
    assert.match(cacheStats.cacheDir, /verification-cache$/);
    assert.equal(typeof cacheStats.runs, 'number');
    assert.equal(typeof cacheStats.hitRate, 'number');
    assert.equal((await app.inject({ url: '/api/automation/patrol/other/verification-cache' })).statusCode, 403);
    const exported = await app.inject({ url: path + '/log' });
    const rows = exported.json<{ content: string }>().content.trim().split('\n').map((line) => JSON.parse(line).id);
    assert.deepEqual(rows, [1,3,5,7,9,11,13,15,17,19,21]);
    service.setEnabled('patrol-team', 'owner', true);
    assert.ok(service.setArchived('patrol-team', 'owner', true).changed);
    assert.equal(service.config('team'), null);
    assert.equal(service.config('patrol-team'), null);
    assert.throws(() => service.setEnabled('patrol-team', 'owner', true));
    assert.deepEqual((await app.inject('/api/automation/patrol')).json().items, []);
    const archived = (await app.inject('/api/automation/patrol?archived=true')).json().items;
    assert.deepEqual(archived.map((r: { id: string }) => r.id), ['patrol-team']);
    service.setArchived('patrol-team', 'owner', false);
    assert.equal(service.config('team')?.settings.enabled, false);
    assert.equal(service.config('team')?.settings.dispatch.agentId, 'dispatcher');
  } finally {
    await service.close();
    closeDatabase(db);
  }
});

test('轮巡核对真实 dev，按项目派发、累积返修、升级会话、写日志并归档', { timeout: 90_000 }, async () => {
  const root = mkdtempSync(join(tmpdir(), 'daxe-patrol-'));
  const dbDir = join(root, 'data');
  mkdirSync(dbDir);
  const repo = join(root, 'source');
  const remote = join(root, 'remote.git');
  git(root, 'init', '--bare', remote);
  git(root, 'init', '--initial-branch=dev', repo);
  const commit = (cwd: string, text: string) => git(cwd, '-c', 'user.name=Test', '-c', 'user.email=test@example.test',
    'commit', '-m', text);
  writeFileSync(join(repo, 'README.md'), 'Test baseline');
  git(repo, 'add', 'README.md');
  commit(repo, 'Initial');
  git(repo, 'remote', 'add', 'origin', remote);
  git(repo, 'push', 'origin', 'dev');
  const baseline = git(repo, 'rev-parse', 'HEAD');
  const db = openDatabase(join(dbDir, 'test.db'));
  migrateDatabase(db);
  db.sqlite.prepare("INSERT INTO teams (id,name,key) VALUES ('team','验收团队','PAT')").run();
  for (const project of ['project', 'outside']) {
    db.sqlite.prepare("INSERT INTO projects (id,name,slug,team_id) VALUES (?,?,?,'team')").run(project, project, project);
  }
  for (const id of ['dispatcher', 'worker', 'smart']) {
    db.sqlite.prepare("INSERT INTO agents (id,name,adapter_type,team_id,enabled) VALUES (?,?,'external','team',1)").run(id,id);
  }
  const issues = new IssueService(db);
  const issue = issues.create({ teamId: 'team', title: '临时仓库验收', projectId: 'project', state: 'todo' });
  const outside = issues.create({ teamId: 'team', title: '未勾选项目', projectId: 'outside', state: 'todo' });
  const turns: Array<{ mode: string; agent: string; id?: string; effort?: string; model?: string }> = [];
  const appliedPermissions = new Map<string, string>();
  const archives: string[] = [];
  const turnSignals = new Set<AbortSignal>();
  let reviews = 0;
  let reviewBusy = true;
  const execution: Pick<PatrolExecution, 'agent' | 'models' | 'list' | 'turn' | 'archive' | 'sessionBusy'> = {
    agent: (id) => ['dispatcher','worker','smart'].includes(id) ? { id, name: id, adapterType: 'external', adapterConfig: '{}',
      command: null, args: '[]', cwd: null, deviceId: null, teamId: 'team', env: '{}', enabled: 1, modelRef: null } : undefined,
    models: async () => ({ models: [
      { id: 'flash', label: 'Flash', efforts: [{ id: 'low', label: 'Low' }, { id: 'medium', label: 'Medium' }] },
      { id: 'strong', label: 'Strong', efforts: [{ id: 'high', label: 'High' }] },
    ] }),
    list: async () => [],
    sessionBusy: async (agent, id) => {
      assert.equal(agent.id, 'dispatcher');
      assert.equal(id, 'interrupted-review');
      return reviewBusy;
    },
    archive: async (session) => { archives.push(session.id); },
    turn: async (turn) => {
      assert.ok(!turnSignals.has(turn.signal), '每个调度、执行和审核回合应有独立的超时预算');
      turnSignals.add(turn.signal);
      turns.push({ mode: turn.mode, agent: turn.runner.agentId, id: turn.session?.id,
        effort: turn.runner.effort, model: turn.runner.model });
      if (turn.mode === 'work') appliedPermissions.set(turn.issue.id, turn.runner.permission);
      const session = turn.session ?? { id: 'session-' + turns.length, directory: turn.directory, agentId: turn.runner.agentId };
      const runner = { ...turn.runner, model: turn.runner.model ?? 'flash', effort: turn.runner.effort ?? 'medium' };
      turn.onSession(session, runner);
      turn.onStarted(runner);
      let output = '已提交完整 SHA 和测试结果。';
      if (turn.mode === 'plan') {
        assert.ok(turn.prompt.includes(turn.issue.title));
        assert.match(turn.prompt, /flash/);
        output = turn.issue.title.startsWith('多选') ? turn.issue.title.includes('第一项')
          ? JSON.stringify({ agentId: 'worker', model: 'flash', effort: 'low', permission: 'read-only' })
          : JSON.stringify({ agentId: 'smart', model: 'strong', effort: 'high' })
          : turn.issue.id === issue.id
          ? JSON.stringify({ model: 'flash', effort: 'low' })
          : JSON.stringify({ model: 'orchestrator', effort: 'max' });
      } else if (turn.mode === 'review') {
        const [,head,base] = /"head":"([a-f0-9]+)","base":"([a-f0-9]+)"/.exec(turn.prompt)!;
        output = JSON.stringify({ head, base, verdict: ++reviews <= 4 ? 'rework' : 'pass', summary: '隔离测试回执' });
      } else if (turn.mode !== 'resolve') {
        if (!turn.session) assert.match(turn.prompt, /项目交接测试资料/);
        writeFileSync(join(turn.directory, 'change.txt'), String(turns.length));
        git(turn.directory, 'add', 'change.txt');
        commit(turn.directory, 'Work ' + turns.length);
      }
      return { session, runner, output };
    },
  };
  let now = new Date();
  const savedMemory = new Set<string>();
  const service = new PatrolService({ metrics: fixtureMetrics, db, env: {}, issues: () => issues, eligible: () => true,
    now: () => now, authorizeOwner: () => undefined, workspace: () => root, execution,
    readProjectHandoff: async () => ['项目交接测试资料'],
    writeProjectMemory: async (_teamId, _ownerId, projectId, records) => {
      assert.equal(projectId, 'project');
      for (const record of records) savedMemory.add(record.content);
    } });
  const config = Settings.parse({ dispatch: { agentId: 'dispatcher', model: 'orchestrator', effort: 'max' },
    executor: { agentId: 'worker' }, reviewer: 'dispatch',
    escalation: { agentId: 'smart', model: 'strong', effort: 'max' }, projects: ['project'], syncLinear:false,
    repositories: [{ projectId: 'project', address: join(root, 'missing') }] });
  const waitFor = async (phase: string, repairs?: number, issueId = issue.id) => {
    const deadline = Date.now() + 30_000;
    while (Date.now() < deadline) {
      const latest = service.task('team', issueId);
      if (latest?.phase === phase && (repairs === undefined || latest.repairs === repairs)) return latest;
      if (latest?.phase === 'blocked' && !latest.resolution && phase !== 'blocked') assert.fail(JSON.stringify(latest.blocker));
      await delay(40);
    }
    assert.fail(`等待 ${phase} 超时：${JSON.stringify(service.task('team', issueId))}`);
  };
  try {
    service.save('team', 'owner', config);
    assert.equal(await service.tick('team'), false);
    service.save('team', 'owner', { ...config, enabled: true });
    assert.equal(await service.tick('team'), true);
    assert.match((await waitFor('blocked')).blocker!.reason, /仓库/);
    assert.equal(issues.get(issue.id).state, 'todo');
    service.save('team', 'owner', { ...config, enabled: true, repositories: [{ projectId:'project', address:repo }] });
    service.queueResolution('team', issue.id, { text: '已配置验证仓库', images: [], names: ['说明.md'] });
    await waitFor('rework');
    assert.equal(await service.tick('team'), false);
    assert.equal(turns[0]?.mode, 'resolve');
    assert.equal(turns[0]?.effort, 'max');
    assert.deepEqual(turns.find(({ mode }) => mode === 'plan'), {
      mode: 'plan', agent: 'dispatcher', id: undefined, effort: 'max', model: 'orchestrator',
    });
    assert.deepEqual(turns.find(({ mode }) => mode === 'work'), {
      mode: 'work', agent: 'worker', id: undefined, effort: 'low', model: 'flash',
    });
    assert.equal(turns.find(({ mode }) => mode === 'review')?.effort, 'max');
    assert.equal(issues.get(issue.id).state, 'in_progress');
    assert.equal(issues.get(issue.id).assigneeId, 'worker');
    for (let round = 2; round <= 5; round++) {
      now = new Date(now.getTime() + 30 * 60_000);
      assert.equal(await service.tick('team'), true);
      await waitFor(round < 5 ? 'rework' : 'done', Math.min(round, 4));
    }
    const task = service.task('team', issue.id)!;
    assert.equal(task.repairs, 4);
    assert.equal(task.trace?.verification?.status, 'git-checked');
    assert.equal(task.trace?.verification?.head, task.head);
    assert.match(task.trace?.verification?.detail ?? '', /未运行项目测试/);
    assert.ok(!service.logs('team').some(log => /开始验证子进程|开始基线验证/.test(log.action)));
    assert.equal(task.escalated, true);
    assert.ok([...savedMemory].some(content => content.includes('轮巡集成分支：dev')));
    assert.ok([...savedMemory].some(content => content.includes('已确认合入 dev：' + task.mergedSha)));
    assert.equal(issues.get(issue.id).state, 'done');
    assert.equal(service.task('team', outside.id), undefined);
    assert.equal(turns.filter(({ mode, id }) => mode === 'work' && id).length, 3);
    assert.equal(turns.filter(({ mode }) => mode === 'plan').length, 1, '原会话返修应沿用已选执行模型与档位');
    for (const turn of turns.filter(({ mode }) => mode === 'work')) {
      assert.equal(turn.agent, 'worker');
      assert.equal(turn.model, 'flash');
      assert.equal(turn.effort, 'low');
    }
    assert.deepEqual(turns.find(({ mode }) => mode === 'escalate'), { mode:'escalate', agent:'smart', id:undefined, effort:undefined, model:'strong' });
    const plannedSession = task.planning?.session?.id;
    assert.ok(plannedSession && archives.includes(plannedSession));
    assert.equal(new Set(archives).size, 3);
    assert.equal(git(remote, 'rev-parse', 'refs/heads/dev'), task.mergedSha);
    assert.notEqual(task.mergedSha, baseline);
    assert.equal(git(repo, 'rev-parse', 'HEAD'), baseline, '用户工作区的 HEAD 保持原样');
    assert.ok(service.logs('team').some(({ action }) => action === '已合并到 dev'));
    now = new Date(now.getTime() + 30 * 60_000);
    await service.tick('team');
    assert.equal(reviews, 5);
    assert.equal(archives.length, 3);

    const manualIssue = issues.create({ teamId: 'team', title: '手动固定执行参数', projectId: 'project', state: 'todo' });
    db.sqlite.prepare("UPDATE projects SET default_agent_id='smart' WHERE id='project'").run();
    service.save('team', 'owner', { ...config, enabled: true, reviewer: null,
      executor: { model: 'flash', effort: 'medium' }, repositories: [{ projectId: 'project', address: repo }] });
    now = new Date(now.getTime() + 30 * 60_000);
    await service.tick('team');
    await waitFor('awaiting_review', 0, manualIssue.id);
    assert.equal(turns.filter(({ mode }) => mode === 'plan').length, 1, '两个执行参数皆已指定时可直接派发');
    assert.deepEqual(turns.at(-1), { mode: 'work', agent: 'smart', id: undefined, effort: 'medium', model: 'flash' });

    const invalidDecision = issues.create({ teamId: 'team', title: '调度回执超出执行平台能力', projectId: 'project', state: 'todo',
      assigneeType: 'agent', assigneeId: 'worker' });
    service.save('team', 'owner', { ...config, enabled: true, reviewer: null, repositories: [{ projectId: 'project', address: repo }] });
    now = new Date(now.getTime() + 30 * 60_000);
    await service.tick('team');
    assert.match((await waitFor('blocked', 0, invalidDecision.id)).blocker!.reason, /模型/);
    assert.equal(issues.get(invalidDecision.id).state, 'todo');
    assert.equal(turns.at(-1)?.mode, 'plan', '非法决策不得创建执行回合');

    const interrupted = { ...service.task('team', invalidDecision.id)!, phase: 'reviewing', blocker: undefined,
      attemptedAt: now.toISOString(), activity: { agentName: 'dispatcher', runner: config.dispatch, sessionId: 'interrupted-review' } };
    db.sqlite.prepare('UPDATE automation_patrol_tasks SET phase=?,data=? WHERE issue_id=?')
      .run(interrupted.phase, JSON.stringify(interrupted), invalidDecision.id);
    await service.tick('team', true);
    assert.equal(service.task('team', invalidDecision.id)?.phase, 'reviewing');
    reviewBusy = false;
    await service.tick('team', true);
    assert.equal(service.task('team', invalidDecision.id)?.blocker?.resume, 'awaiting_review');

    db.sqlite.prepare("UPDATE projects SET auto_assign_new_issues=0 WHERE id='project'").run();
    const a = issues.create({ teamId: 'team', title: '多选 · 第一项', projectId: 'project', state: 'todo' });
    const b = issues.create({ teamId: 'team', title: '多选 · 第二项', projectId: 'project', state: 'todo' });
    service.save('team', 'owner', { ...config, enabled: true, reviewer: null,
      escalation: null, repositories: [{ projectId: 'project', address: repo }],
      executor: { agents: [
        { agentId: 'worker', model: 'flash', effort: 'low', permission: 'auto' },
        { agentId: 'smart', model: 'strong', effort: 'high', permission: 'workspace-write' },
      ] } });
    await service.tick('team', true);
    const waitUntil = Date.now() + 25_000;
    while ([a.id, b.id].some(id => !appliedPermissions.has(id)) && Date.now() < waitUntil) await delay(25);
    assert.ok(appliedPermissions.has(a.id) && appliedPermissions.has(b.id));
    assert.deepEqual(new Set([issues.get(a.id).assigneeId, issues.get(b.id).assigneeId]), new Set(['worker', 'smart']));
    for (const id of [a.id, b.id]) {
      assert.equal(appliedPermissions.get(id), issues.get(id).assigneeId === 'worker' ? 'read-only' : 'workspace-write');
    }
  } finally {
    await service.close();
    closeDatabase(db);
  }
});

test('执行偏好对旧配置可选，并接受独立的模型和档位设置', () => {
  const old = { dispatch: { agentId: 'dispatch', model: 'controller', effort: 'max' } };
  const upgraded = Settings.parse(old);
  assert.deepEqual(upgraded.executor ?? {}, {});
  for (const executor of [{ agentId: 'worker' }, { model: 'swift' }, { effort: 'medium' }]) {
    const parsed = Settings.parse({ ...old, executor });
    assert.deepEqual(parsed.executor, executor);
    assert.equal(parsed.dispatch.model, 'controller');
  }
});

test('未配置审核智能体时默认关闭自动审核', () => {
  const settings = Settings.parse({ dispatch: { agentId: 'dispatcher' } });
  assert.equal(settings.reviewer, null);
  assert.equal(Settings.parse({ dispatch: { agentId: 'dispatcher' }, reviewer: 'dispatch' }).reviewer, 'dispatch');
});

test('调度的可选组合只来自执行智能体，并尊重用户分别锁定的模型、档位', () => {
  const models = [
    { id: 'swift', label: 'Swift', efforts: [{ id: 'low', label: 'Low' }, { id: 'medium', label: 'Medium' }] },
    { id: 'expert', label: 'Expert', efforts: [{ id: 'high', label: 'High' }, { id: 'medium', label: 'Medium' }] },
    { id: 'simple', label: 'Simple', efforts: [] },
  ];
  const runner = { agentId: 'worker', permission: 'workspace-write' as const };
  const choose = (choices: ReturnType<typeof executionChoices>, model: string, effort: string | null) =>
    selectedExecution(choices, JSON.stringify({ model, effort }));
  const modelLocked = executionChoices(models, { ...runner, model: 'swift' });
  assert.deepEqual(selectedExecution(modelLocked, '{"model":"swift","effort":"low","permission":"read-only"}', true),
    { model: 'swift', effort: 'low', permission: 'read-only' });
  assert.throws(() => selectedExecution(modelLocked, '{"model":"swift","effort":"low","permission":"danger-full-access"}', true));
  assert.deepEqual(choose(modelLocked, 'swift', 'medium'), { model: 'swift', effort: 'medium' });
  assert.throws(() => choose(modelLocked, 'expert', 'medium'));
  const effortLocked = executionChoices(models, { ...runner, effort: 'medium' });
  assert.deepEqual(choose(effortLocked, 'expert', 'medium'), { model: 'expert', effort: 'medium' });
  assert.throws(() => choose(effortLocked, 'expert', 'high'));
  assert.throws(() => choose(effortLocked, 'simple', null));
  const automatic = executionChoices(models, runner);
  assert.throws(() => executionChoices(models, { ...runner, model: 'missing' }));
  assert.throws(() => executionChoices(models, { ...runner, model: 'swift', effort: 'high' }));
  assert.throws(() => executionChoices([], runner));
  assert.throws(() => choose(automatic, 'controller', 'max'));
  assert.throws(() => choose(automatic, 'swift', 'high'));
  assert.throws(() => selectedExecution(automatic, '无法返回结果'));
  const simple = choose(automatic, 'simple', null);
  assert.equal(simple.model, 'simple');
  assert.equal(simple.effort, undefined);
});

test('从项目资料提取 Git 地址，缺少地址时初始化独立的本地 dev', async () => {
  assert.deepEqual(repositoriesIn('**仓库地址**：[项目](https://github.com/example/app.git)'), ['https://github.com/example/app.git']);
  assert.deepEqual(repositoriesIn('Git 仓库：git@gitee.com:example/app.git'), ['git@gitee.com:example/app.git']);
  assert.deepEqual(repositoriesIn('相关项目 https://github.com/example/app'), ['https://github.com/example/app']);
  assert.deepEqual(repositoriesIn('仓库地址：ext::some-command'), []);
  const android = 'https://gitee.com/example/android.git';
  const desktop = 'https://gitee.com/example/desktop';
  assert.deepEqual(repositoryOptionsIn(`Android ${android}（dev）\nPC ${desktop}（dev）。`),
    { candidates: [android, desktop], preferred: [android, desktop] });
  assert.deepEqual(repositoryOptionsIn(`仓库地址：${android}\nPC ${desktop}（dev）。`),
    { candidates: [android, desktop], preferred: [android] });
  const workspace = mkdtempSync(join(tmpdir(), 'daxe-empty-project-'));
  writeFileSync(join(workspace, 'untouched.txt'), 'User file');
  const first = await provisionRepository(undefined, workspace, 'team|project');
  const sha = await fetchDev(first);
  assert.equal(git(first, 'branch', '--show-current'), 'dev');
  assert.equal(await provisionRepository(undefined, workspace, 'team|project'), first);
  assert.equal(await fetchDev(first), sha);
  assert.equal(git(first, 'ls-files'), '');
});

test('合并验收失败发回原执行会话，连续两次仍未通过则阻塞', { timeout: 45_000 }, async t => {
  const root = mkdtempSync(join(tmpdir(), 'daxe-merge-repair-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const repo = join(root, 'repo'), remote = join(root, 'remote.git');
  git(root, 'init', '--bare', remote);
  git(root, 'init', '--initial-branch=dev', repo);
  const deliver = (directory: string, text: string) => {
    writeFileSync(join(directory, 'delivery.txt'), text + '\n');
    git(directory, 'add', 'delivery.txt');
    git(directory, '-c', 'user.name=Test', '-c', 'user.email=test@example.test', 'commit', '-m', text);
  };
  deliver(repo, 'base');
  git(repo, 'remote', 'add', 'origin', remote);
  git(repo, 'push', 'origin', 'dev');
  const base = git(repo, 'rev-parse', 'HEAD');
  const db = openDatabase(join(root, 'test.db'));
  migrateDatabase(db);
  db.sqlite.prepare("INSERT INTO teams (id,name,key) VALUES ('team','验收','MRG')").run();
  db.sqlite.prepare("INSERT INTO projects (id,name,slug,team_id) VALUES ('project','合并','merge','team')").run();
  db.sqlite.prepare("INSERT INTO agents (id,name,adapter_type,team_id,enabled) VALUES ('worker','worker','external','team',1)").run();
  const issues = new IssueService(db);
  const issue = issues.create({ teamId: 'team', title: '合并返修', projectId: 'project', state: 'todo' });
  const sessions: (string | undefined)[] = [];
  let validations = 0;
  const service: PatrolService = new PatrolService({ metrics: fixtureMetrics, db, env: {}, workspace: () => root, issues: () => issues, eligible: () => true,
    authorizeOwner: () => undefined,
    verifyMerge: async (dir, candidateBase) => {
      validations++;
      // TAN-11161：基线（dev 上的 base 内容）必须为绿，只有交付内容才失败，
      // 否则会被正确归类为基线失败而不是交付回归。
      if (readFileSync(join(dir, 'delivery.txt'), 'utf8').includes('attempt-')) {
        throw new PatrolMergeTestFailure(candidateBase, '集成断言失败');
      }
    },
    execution: {
      agent: id => ({ id, name: id, adapterType: 'external', adapterConfig: '{}', command: null, args: '[]',
        cwd: null, deviceId: null, teamId: 'team', env: '{}', enabled: 1, modelRef: null }),
      models: async () => ({ models: [{ id: 'flash', label: 'Flash', efforts: [] }] }),
      list: async () => [],
      archive: async () => assert.fail('未合并不得归档'),
      turn: async turn => {
        sessions.push(turn.session?.id);
        const original = { id: 'original-session', agentId: turn.runner.agentId, directory: turn.directory };
        turn.onSession(original, turn.runner);
        turn.onStarted(turn.runner);
        if (turn.session) {
          assert.match(turn.prompt, /集成断言失败/);
          const activity = service.task('team', issue.id)?.activity;
          assert.equal(activity?.kind, 'merge_repair');
          assert.equal(activity?.sessionId, original.id);
          assert.ok(activity?.startedAt);
        }
        deliver(turn.directory, 'attempt-' + sessions.length);
        return { session: original, runner: turn.runner, output: '已提交' };
      },
    },
  });
  try {
    service.save('team', 'owner', Settings.parse({ enabled: true, dispatch: { agentId: 'worker' }, reviewer: null,
      projects: ['project'], repositories: [{ projectId: 'project', address: repo }] }));
    const untilIdle = async () => {
      const deadline = Date.now() + 45_000;
      while (service.isProcessing(issue.id) && Date.now() < deadline) await delay(25);
      assert.equal(service.isProcessing(issue.id), false);
    };
    for (let round = 0; round < 3; round++) { await service.tick('team', true); await untilIdle(); }
    const task = service.task('team', issue.id);
    assert.equal(task?.phase, 'blocked');
    assert.match(task?.blocker?.reason ?? '', /连续失败 2 次.*集成断言失败/);
    assert.equal(task?.activity, undefined);
    assert.deepEqual(sessions, [undefined, 'original-session', 'original-session']);
    assert.equal(validations, 4, '三次候选验证 + 一次共享基线诊断');
    await service.tick('team', true);
    await untilIdle();
    assert.equal(service.task('team', issue.id)?.phase, 'blocked');
    assert.equal(sessions.length, 3, '自动恢复不得重置两次返修上限');
    assert.equal(git(remote, 'rev-parse', 'dev'), base);
  } finally { await service.close(); closeDatabase(db); }
});

test('显式传入项目验证器时仍使用项目的实际测试命令验收合并结果', { timeout: 60_000 }, async t => {
  const root = mkdtempSync(join(tmpdir(), 'daxe-merge-project-test-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const repo = join(root, 'repo'), remote = join(root, 'remote.git'), integration = join(root, 'integration');
  git(root, 'init', '--bare', remote);
  git(root, 'init', '--initial-branch=dev', repo);
  git(repo, 'config', 'user.name', 'Test');
  git(repo, 'config', 'user.email', 'test@example.test');
  writeFileSync(join(repo, 'package.json'), JSON.stringify({ name: 'merge-fixture', version: '1.0.0', scripts: { test: 'node check.cjs' } }));
  writeFileSync(join(repo, 'package-lock.json'), JSON.stringify({
    name: 'merge-fixture', version: '1.0.0', lockfileVersion: 3, packages: { '': { name: 'merge-fixture', version: '1.0.0' } },
  }));
  writeFileSync(join(repo, 'check.cjs'), "require('node:assert/strict').equal(require('./value.cjs'), 1)\n");
  writeFileSync(join(repo, 'value.cjs'), 'module.exports = 1\n');
  git(repo, 'add', '.');
  git(repo, 'commit', '-m', 'base');
  git(repo, 'remote', 'add', 'origin', remote);
  git(repo, 'push', 'origin', 'dev');
  const base = git(repo, 'rev-parse', 'HEAD');
  git(repo, 'checkout', '--detach', base);
  writeFileSync(join(repo, 'value.cjs'), 'module.exports = 0\n');
  git(repo, 'commit', '-am', 'fail project assertions');
  const bad = git(repo, 'rev-parse', 'HEAD');
  await assert.rejects(mergeDev(repo, integration, base, bad, undefined, verifyMergedProject), /合并结果测试未通过.*npm run test/);
  assert.equal(git(remote, 'rev-parse', 'dev'), base);
  writeFileSync(join(repo, 'value.cjs'), 'module.exports = 1\n');
  git(repo, 'commit', '-am', 'pass project assertions');
  const good = git(repo, 'rev-parse', 'HEAD');
  assert.ok((await mergeDev(repo, integration, base, good, undefined, verifyMergedProject)).merged);
  assert.ok(await contains(repo, good, git(remote, 'rev-parse', 'dev')));
});

test('同远端合并串行，真实冲突及测试失败均留在远端之外', async t => {
  const root = mkdtempSync(join(tmpdir(), 'daxe-merge-gate-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const repo = join(root, 'repo'), remote = join(root, 'remote.git'), integration = join(root, 'integration');
  git(root, 'init', '--bare', remote);
  git(root, 'init', '--initial-branch=dev', repo);
  git(repo, 'config', 'user.name', 'Test');
  git(repo, 'config', 'user.email', 'test@example.test');
  const commitFile = (file: string, text: string) => {
    writeFileSync(join(repo, file), text + '\n');
    git(repo, 'add', file);
    git(repo, 'commit', '-m', text);
    return git(repo, 'rev-parse', 'HEAD');
  };
  const base = commitFile('shared.txt', 'base');
  git(repo, 'remote', 'add', 'origin', remote);
  git(repo, 'push', 'origin', 'dev');
  git(repo, 'checkout', '--detach', base);
  const first = commitFile('shared.txt', 'first');
  git(repo, 'checkout', '--detach', base);
  const conflicting = commitFile('shared.txt', 'second');
  let entered!: () => void;
  let release!: () => void;
  const verifying = new Promise<void>(resolve => { entered = resolve; });
  const gate = new Promise<void>(resolve => { release = resolve; });
  const a = mergeDev(repo, integration, base, first, undefined, async () => { entered(); await gate; });
  await verifying;
  const b = mergeDev(repo, integration, base, conflicting, undefined, async () => assert.fail('冲突不可进入测试'));
  const bBlocked = assert.rejects(b, (error: unknown) =>
    error instanceof PatrolMergeConflict && error.files.includes('shared.txt'));
  try { assert.equal(git(remote, 'rev-parse', 'dev'), base); }
  finally { release(); }
  const merged = (await a).merged!;
  await bBlocked;
  assert.equal(git(remote, 'rev-parse', 'dev'), merged);
  git(repo, 'checkout', '--detach', merged);
  const failing = commitFile('extra.txt', 'broken');
  await assert.rejects(mergeDev(repo, integration, merged, failing, undefined, async () => {
    throw new PatrolMergeTestFailure(merged, '断言失败');
  }), /断言失败/);
  assert.equal(git(remote, 'rev-parse', 'dev'), merged);
  assert.equal((await mergeDev(repo, integration, base, failing, undefined, async () => assert.fail('旧审核不能复用'))).stale, merged);
  let testedBase = '';
  assert.ok((await mergeDev(repo, integration, base, failing, undefined, async (_, current) => {
    testedBase = current;
  }, true)).merged);
  assert.equal(testedBase, merged);
});

test('交付提交只在独立仓库时取回项目仓库，并保留 Git 失败的真实原因', async () => {
  const root = mkdtempSync(join(tmpdir(), 'daxe-patrol-recovery-'));
  const project = join(root, 'project');
  mkdirSync(project);
  git(project, 'init', '-b', 'dev');
  git(project, 'config', 'user.name', 'Test');
  git(project, 'config', 'user.email', 'test@example.com');
  writeFileSync(join(project, 'base.txt'), 'base');
  git(project, 'add', '.');
  git(project, 'commit', '-m', 'base');
  const base = git(project, 'rev-parse', 'HEAD');

  const isolated = join(root, 'isolated');
  execFileSync('git', ['clone', '--no-hardlinks', project, isolated], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  git(isolated, 'config', 'user.name', 'Isolated');
  git(isolated, 'config', 'user.email', 'isolated@example.com');
  writeFileSync(join(isolated, 'delivery.txt'), 'delivery');
  git(isolated, 'add', '.');
  git(isolated, 'commit', '-m', 'deliver');
  const head = git(isolated, 'rev-parse', 'HEAD');

  assert.equal(await sameRepository(project, isolated), false);
  assert.equal(await importCommit(project, isolated, head), true);
  assert.equal(await importCommit(project, isolated, head), false);
  assert.equal(await contains(project, base, head), true);

  const linked = join(root, 'linked');
  git(project, 'worktree', 'add', '--detach', linked, base);
  assert.equal(await sameRepository(project, linked), true);

  await assert.rejects(contains(project, base, 'f'.repeat(40)), (error: unknown) => {
    assert.ok(error instanceof PatrolBlock);
    assert.match(error.message, /Git 操作失败（merge-base）：/);
    assert.match(error.message, /Not a valid/);
    return true;
  });
});

test('候选执行智能体为空时不中断整轮扫描', { timeout: 30_000 }, async () => {
  // 实测：智能体被停用/移出团队导致 candidates 为空时，旧代码在 `[...candidates].sort()[0]!`
  // 处拿到 undefined 并读 agentId，抛 TypeError 让整轮唤醒扫描失败（日志「唤醒扫描失败」）。
  const root = mkdtempSync(join(tmpdir(), 'daxe-patrol-nocand-'));
  const dbDir = join(root, 'data');
  mkdirSync(dbDir);
  const repo = join(root, 'source');
  const remote = join(root, 'remote.git');
  git(root, 'init', '--bare', remote);
  git(root, 'init', '--initial-branch=dev', repo);
  writeFileSync(join(repo, 'README.md'), 'baseline');
  git(repo, 'add', 'README.md');
  git(repo, '-c', 'user.name=Test', '-c', 'user.email=t@example.test', 'commit', '-m', 'init');
  git(repo, 'remote', 'add', 'origin', remote);
  git(repo, 'push', 'origin', 'dev');

  const db = openDatabase(join(dbDir, 'test.db'));
  migrateDatabase(db);
  db.sqlite.prepare("INSERT INTO teams (id,name,key) VALUES ('team','无候选团队','NC')").run();
  db.sqlite.prepare("INSERT INTO projects (id,name,slug,team_id) VALUES ('project','项目','project','team')").run();
  // 智能体存在但被停用：execution.agent() 仍返回记录，调度候选却应为空。
  // 执行智能体本身可用；但 issueRoutes 把该事项路由到另一个智能体，projectRunners 过滤后为空。
  db.sqlite.prepare("INSERT INTO agents (id,name,adapter_type,team_id,enabled) VALUES ('off','off','external','team',1)").run();
  db.sqlite.prepare("INSERT INTO agents (id,name,adapter_type,team_id,enabled) VALUES ('other','other','external','team',1)").run();
  const issues = new IssueService(db);
  const issue = issues.create({ teamId: 'team', title: '无候选事项', projectId: 'project', state: 'todo' });
  const service = new PatrolService({ metrics: fixtureMetrics,
    db, env: {}, issues: () => issues, eligible: () => true,
    authorizeOwner: () => undefined, workspace: () => root,
    execution: {
      // 授权校验要能解析 dispatch/executor/reviewer；候选为空另有来源（路由过滤），
      // 这里必须返回真实记录，否则 save() 会先以「智能体未启用」拒绝。
      agent: (id: string) => ['off', 'other'].includes(id) ? { id, name: id, adapterType: 'external', adapterConfig: '{}',
        command: null, args: '[]', cwd: null, deviceId: null, teamId: 'team', env: '{}', enabled: 1, modelRef: null } : undefined,
      models: async () => ({ models: [] }), list: async () => [],
      turn: async () => { throw new Error('候选为空时不应进入执行'); },
      archive: async () => undefined, sessionBusy: async () => false,
    } as never,
    verifyMerge: async () => undefined,
  });
  try {
    service.save('team', 'owner', Settings.parse({
      dispatch: { agentId: 'off' }, executor: { agentId: 'off' }, reviewer: 'dispatch', enabled: true,
      projects: ['project'], syncLinear: false,
      repositories: [{ projectId: 'project', address: repo }],
    }));
    // 直接改库写入路由：save() 会校验路由智能体，这里要复现「运行时过滤后为空」而不被保存期校验挡住。
    db.sqlite.prepare("UPDATE automation_patrol_configs SET settings=json_set(settings,'$.issueRoutes',json(?)) WHERE team_id='team'")
      .run(JSON.stringify([{ issueId: issue.id, agentId: 'other', address: repo }]));
    // 只要不抛 TypeError 即通过；返回 true/false 取决于是否产生派单，这里不做强约束。
    await assert.doesNotReject(async () => { await service.tick('team'); });
    const logs = service.logs('team');
    assert.ok(!logs.some(({ detail }) => /undefined.*agentId|Cannot read properties/.test(String(detail))),
      '不应出现读取 undefined.agentId 的崩溃日志');
  } finally {
    await service.close();
    closeDatabase(db);
  }
});

test('调度结果用 provider/model 写法时匹配到同名元组线路（AND-7 实测回归）', () => {
  // 线上实测：目录 model ID 是 JSON 元组，调度智能体却输出 `volcengine-ark/deepseek-...`，
  // 严格相等匹配失败 → 「调度智能体未返回有效的执行模型和档位」累计成阻塞。
  const models = [
    { id: '["volcengine-ark","deepseek-v4-1-flash-261017"]', label: 'Ark Flash',
      efforts: [{ id: 'low', label: 'Low' }, { id: 'high', label: 'High' }] },
    { id: '["deepseek-official","deepseek-v4-pro"]', label: 'Official Pro',
      efforts: [{ id: 'high', label: 'High' }] },
  ];
  const choices = executionChoices(models, { agentId: 'worker', permission: 'workspace-write' as const });
  // 斜杠写法命中同名线路，并回写目录里的原始 ID。
  assert.deepEqual(
    selectedExecution(choices, '{"model":"volcengine-ark/deepseek-v4-1-flash-261017","effort":"high"}'),
    { model: '["volcengine-ark","deepseek-v4-1-flash-261017"]', effort: 'high' });
  // 严格相等仍然优先且可正常使用。
  const pair = ['volcengine-ark', 'deepseek-v4-1-flash-261017'];
  const decision = { model: pair, effort: 'high' };
  assert.equal(selectedExecution(choices, '评估结果\n```json\n' + JSON.stringify(decision) + '\n```').model, models[0]!.id);
  const candidates = [{ agentId: 'worker', agentName: 'DSH', adapterType: 'dsh', autoPermission: false, choices }];
  assert.equal(selectedAgentExecution(candidates, JSON.stringify({ agentId: 'worker', ...decision })).model, models[0]!.id);
  for (const model of [['wrong', pair[1]], [...pair, 'extra'], [pair[0]], [0, pair[1]]]) {
    assert.throws(() => selectedExecution(choices, JSON.stringify({ ...decision, model })));
  }
  assert.throws(() => selectedExecution(choices, JSON.stringify({ ...decision, effort: 'max' })));
  assert.equal(
    selectedExecution(choices, JSON.stringify({ model: models[1]!.id, effort: 'high' })).model,
    models[1]!.id);
  // 供应商或模型对不上、档位不在清单内，仍然拒绝，不能放宽成任意模型。
  assert.throws(() => selectedExecution(choices, '{"model":"volcengine-ark/deepseek-v4-pro","effort":"high"}'));
  assert.throws(() => selectedExecution(choices, '{"model":"other-provider/deepseek-v4-1-flash-261017","effort":"high"}'));
  assert.throws(() => selectedExecution(choices, '{"model":"volcengine-ark/deepseek-v4-1-flash-261017","effort":"max"}'));
});


test('executor.agents 与 agentIds 并存时取并集，不会把其他执行智能体挤出候选', async () => {
  // 实测：只写 executor.agents 去锁定 AntiGravity 的模型，会让 agentIds 里的 DSH 全部消失，
  // 路由到 DSH 的事项被判「无可派执行器」并持续跳过（AND-8）。
  const root = mkdtempSync(join(tmpdir(), 'daxe-patrol-union-'));
  const dbDir = join(root, 'data');
  mkdirSync(dbDir);
  const repo = join(root, 'source');
  const remote = join(root, 'remote.git');
  git(root, 'init', '--bare', remote);
  git(root, 'init', '--initial-branch=dev', repo);
  writeFileSync(join(repo, 'README.md'), 'baseline');
  git(repo, 'add', 'README.md');
  git(repo, '-c', 'user.name=Test', '-c', 'user.email=t@example.test', 'commit', '-m', 'init');
  git(repo, 'remote', 'add', 'origin', remote);
  git(repo, 'push', 'origin', 'dev');

  const db = openDatabase(join(dbDir, 'test.db'));
  migrateDatabase(db);
  db.sqlite.prepare("INSERT INTO teams (id,name,key) VALUES ('team','并集团队','UN')").run();
  db.sqlite.prepare("INSERT INTO projects (id,name,slug,team_id) VALUES ('project','项目','project','team')").run();
  for (const id of ['dsh', 'agy']) {
    db.sqlite.prepare("INSERT INTO agents (id,name,adapter_type,team_id,enabled) VALUES (?,?,'external','team',1)").run(id, id);
  }
  const issues = new IssueService(db);
  const issue = issues.create({ teamId: 'team', title: '并集事项', projectId: 'project', state: 'todo' });
  const turned: string[] = [];
  const service = new PatrolService({ metrics: fixtureMetrics,
    db, env: {}, issues: () => issues, eligible: () => true,
    authorizeOwner: () => undefined, workspace: () => root,
    execution: {
      agent: (id: string) => ['dsh', 'agy'].includes(id) ? { id, name: id, adapterType: 'external', adapterConfig: '{}',
        command: null, args: '[]', cwd: null, deviceId: null, teamId: 'team', env: '{}', enabled: 1, modelRef: null } : undefined,
      models: async () => ({ models: [{ id: 'm1', label: 'M1', efforts: [{ id: 'low', label: 'Low' }] }] }),
      list: async () => [],
      turn: async (turn: never) => { turned.push((turn as { runner: { agentId: string } }).runner.agentId);
        throw new Error('仅验证候选解析'); },
      archive: async () => undefined, sessionBusy: async () => false,
    } as never,
    verifyMerge: async () => undefined,
  });
  try {
    service.save('team', 'owner', Settings.parse({
      dispatch: { agentId: 'dsh' }, executor: { agentId: 'dsh', agentIds: ['dsh', 'agy'],
        agents: [{ agentId: 'agy', model: 'm1', permission: 'danger-full-access' }] },
      reviewer: 'dispatch', enabled: true, projects: ['project'], syncLinear: false,
      issueIds: [issue.id],
      repositories: [{ projectId: 'project', address: repo }],
      issueRoutes: [{ issueId: issue.id, agentId: 'dsh', address: repo }],
    }));
    await service.tick('team');
    // 关键断言：不能再出现「无可派执行器」
    const logs = service.logs('team');
    assert.ok(!logs.some(({ action }) => action === '无可派执行器'),
      'agents 与 agentIds 并存时不应判无可派执行器');
    const previous = service.config('team')!;
    db.sqlite.prepare('UPDATE projects SET description=? WHERE id=?').run(
      'Android https://gitee.com/example/android.git（dev）\nPC https://gitee.com/example/desktop.git（dev）', 'project');
    const ambiguous = Settings.parse({ ...previous.settings, repositories: [], issueRoutes: undefined, enabled: true });
    assert.throws(() => service.createPatrol('team', 'owner', { settings: ambiguous }), /多个仓库/);
    await assert.rejects(service.checkNewPatrolRepositoryOptions('team', 'owner', ambiguous), /多个仓库/);
    assert.equal(service.config(previous.id)?.settings.enabled, true);
    const hints = await service.projectRepositoryOptions('team', 'owner', 'project');
    assert.equal(hints.preferred.length, 2);
    const clean = Settings.parse({ ...previous.settings,
      executor: { agents: [{ agentId: 'agy' }] }, issueRoutes: undefined, enabled: false });
    assert.throws(() => service.createPatrol('team', 'owner', { settings: previous.settings.issueRoutes
      ? { ...clean, issueRoutes: previous.settings.issueRoutes } : clean }), /事项路由/);
    const created = service.createPatrol('team', 'owner', { settings: clean })!;
    assert.equal(created.settings.executor.agents?.[0]?.agentId, 'agy');
    assert.equal(created.settings.issueRoutes, undefined);
    assert.equal(service.config(previous.id)?.settings.issueRoutes?.length, 1);
    const smart = Settings.parse({ ...clean, executor: { agents: [{ agentId: 'agy', models: ['m1','m2'] }] },
      issueRoutes: [{ issueId: issue.id, agentId: 'agy', model: 'm2' }] });
    const requestId = 'be23e2ef-0071-4279-b434-298ed847591f';
    const launched = service.createPatrol('team', 'owner', { requestId, settings: smart })!;
    assert.equal(service.createPatrol('team', 'owner', { requestId, settings: smart })?.id, launched.id);
    assert.throws(() => service.createPatrol('team', 'owner', { requestId, settings: smart, name: '重复' }), /已有轮巡/);
    assert.throws(() => service.createPatrol('team', 'owner', { settings: {
      ...smart, issueRoutes: [{ issueId: issue.id, agentId: 'agy', model: 'outside' }],
    } }), /模型范围/);
  } finally {
    await service.close();
    closeDatabase(db);
  }
});

test('事项时间轴按时间正序返回本品队全部记录，跨团队不可见', async () => {
  const db = openDatabase(':memory:');
  const issues = new IssueService(db);
  const service = new PatrolService({ metrics: fixtureMetrics, db, env: {}, issues: () => issues, eligible: () => true,
    authorizeOwner: () => undefined });
  try {
    migrateDatabase(db);
    db.sqlite.exec("INSERT INTO teams (id, name, key) VALUES ('team','团队','PAT'),('other','其他团队','OTR')");
    // 直接用 SQL 建事项，避免依赖项目初始化细节。
    db.sqlite.prepare(`INSERT INTO projects (id, name, slug, team_id) VALUES ('project','项目','project','team')`).run();
    db.sqlite.prepare("INSERT INTO projects (id, name, slug, team_id) VALUES ('other-project','他人项目','op','other')").run();
    const mine = issues.create({ teamId: 'team', title: '我的事项', projectId: 'project', state: 'todo' });
    const theirs = issues.create({ teamId: 'other', title: '别人的事项', projectId: 'other-project', state: 'todo' });
    const insert = db.sqlite.prepare(`INSERT INTO automation_patrol_log (team_id, project_id, issue_id, action, detail, created_at)
      VALUES (?,?,?,?,?,?)`);
    insert.run('team', 'project', mine.id, '第一条', '最早的事件', '2026-12-01T00:00:00.000Z');
    insert.run('team', 'project', mine.id, '第二条', '较新的事件', '2026-12-02T00:00:00.000Z');
    insert.run('team', 'project', mine.id, '第三条', '最新的事件', '2026-12-03T00:00:00.000Z');
    insert.run('team', 'project', null, '本轮汇总', '不归属任何事项', '2026-12-03T01:00:00.000Z');
    insert.run('other', 'other-project', theirs.id, '别人团队的事件', '不应泄露', '2026-12-03T02:00:00.000Z');

    const { events } = service.issueTimeline('team', mine.id);
    assert.deepEqual(events.map((e) => e.action), ['第一条', '第二条', '第三条'], '按时间正序，且只含本事项');
    assert.equal(events[0]!.detail, '最早的事件', '从最开始显示');

    // 他团队的事项在本团队取不到任何记录。
    assert.deepEqual(service.issueTimeline('team', theirs.id).events, []);
    // 本团队事项也不应带出别队伍的记录。
    assert.ok(!service.issueTimeline('team', mine.id).events.some((e) => e.action === '别人团队的事件'));
  } finally {
    await service.close();
    closeDatabase(db);
  }
});

test('重启时清掉被杀进程残留的过期并发租约，避免事项卡在「已有运行租约」', async () => {
  const db = openDatabase(':memory:');
  const issues = new IssueService(db);
  const service = new PatrolService({ metrics: fixtureMetrics, db, env: {}, issues: () => issues, eligible: () => true,
    authorizeOwner: () => undefined });
  try {
    migrateDatabase(db);
    db.sqlite.exec("INSERT INTO teams (id, name, key) VALUES ('team','团队','PAT')");
    db.sqlite.prepare("INSERT INTO projects (id, name, slug, team_id) VALUES ('project','项目','project','team')").run();
    const staleIssue = issues.create({ teamId: 'team', title: '过期租约事项', projectId: 'project', state: 'todo' });
    const liveIssue = issues.create({ teamId: 'team', title: '有效租约事项', projectId: 'project', state: 'todo' });
    const now = Date.now();
    const insert = db.sqlite.prepare('INSERT INTO patrol_capacity_leases VALUES (?,?,?,?,?,?,?,?,?)');
    // 一条已过期（模拟进程被强杀没释放），一条仍有效（不能误删）。
    insert.run(staleIssue.id, 'stale-token', 'team', 'agent-1', 'default:dsh', 'local', 'execute', 'code', now - 60_000);
    insert.run(liveIssue.id, 'live-token', 'team', 'agent-1', 'default:dsh', 'local', 'execute', 'code', now + 600_000);

    service.start();
    const left = db.sqlite.prepare('SELECT token FROM patrol_capacity_leases ORDER BY token').all() as Array<{ token: string }>;
    assert.deepEqual(left.map((row) => row.token), ['live-token'], '只删过期租约，有效的保留');
  } finally {
    await service.close();
    closeDatabase(db);
  }
});

// 基线修复要串行跑多轮 git 子进程与两次 scan；单跑约 38s，4 路 verify 并行时会逼近
// 旧的 45s 门限。这里只放宽测试超时，断言与修复行为不变。
test('命中既有基线失败时自动派单修复基线，合入 dev 后唤醒待合并事项', { timeout: 120_000 }, async t => {
  const root = mkdtempSync(join(tmpdir(), 'daxe-baseline-repair-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const repo = join(root, 'repo'), remote = join(root, 'remote.git');
  git(root, 'init', '--bare', remote);
  git(root, 'init', '--initial-branch=dev', repo);
  writeFileSync(join(repo, 'lint-broken.txt'), 'bad\n');
  git(repo, 'add', 'lint-broken.txt');
  git(repo, '-c', 'user.name=Test', '-c', 'user.email=test@example.test', 'commit', '-m', 'broken base');
  git(repo, 'remote', 'add', 'origin', remote);
  git(repo, 'push', 'origin', 'dev');

  const db = openDatabase(join(root, 'test.db'));
  migrateDatabase(db);
  db.sqlite.prepare("INSERT INTO teams (id,name,key) VALUES ('team','验收','BAS')").run();
  db.sqlite.prepare("INSERT INTO projects (id,name,slug,team_id) VALUES ('project','基线','base','team')").run();
  db.sqlite.prepare("INSERT INTO agents (id,name,adapter_type,team_id,enabled) VALUES ('worker','worker','external','team',1)").run();
  const issues = new IssueService(db);
  const issue = issues.create({ teamId: 'team', title: '业务功能', projectId: 'project', state: 'todo' });
  let baselineRepairDispatches = 0;
  let sawBaselineBanner = false;
  let sawAgentLoad = false;

  const service: PatrolService = new PatrolService({
    metrics: fixtureMetrics, db, env: {}, workspace: () => root, issues: () => issues, eligible: () => true,
    authorizeOwner: () => undefined,
    verifyMerge: async (dir, candidateBase) => {
      if (readFileSync(join(dir, 'lint-broken.txt'), 'utf8').trim() === 'bad') {
        throw new PatrolMergeTestFailure(candidateBase, 'lint: Irregular whitespace not allowed');
      }
    },
    execution: {
      agent: id => ({ id, name: id, adapterType: 'external', adapterConfig: '{}', command: null, args: '[]',
        cwd: null, deviceId: null, teamId: 'team', env: '{}', enabled: 1, modelRef: null }),
      models: async () => ({ models: [{ id: 'flash', label: 'Flash', efforts: [] }] }),
      list: async () => [],
      archive: async () => undefined,
      turn: async turn => {
        const session = { id: 's-' + Math.random().toString(16).slice(2), agentId: turn.runner.agentId, directory: turn.directory };
        turn.onSession(session, turn.runner);
        turn.onStarted(turn.runner);
        if (turn.prompt.includes('自身验证未通过')) {
          baselineRepairDispatches++;
          sawBaselineBanner = service.baselineRepairViews('team').some(
            (item) => item.agentId === 'worker' && item.stage === 'repairing' && item.attempt === 1,
          );
          sawAgentLoad = service.capacityViews('team').some(
            (row) => row.agentId === 'worker' && row.used >= 1,
          );
          writeFileSync(join(turn.directory, 'lint-broken.txt'), 'fixed\n');
          git(turn.directory, 'add', 'lint-broken.txt');
        } else {
          writeFileSync(join(turn.directory, 'feature.txt'), 'done\n');
          git(turn.directory, 'add', 'feature.txt');
        }
        git(turn.directory, '-c', 'user.name=Test', '-c', 'user.email=test@example.test', 'commit', '-m', 'commit');
        return { session, runner: turn.runner, output: '已提交' };
      },
    },
  });

  try {
    service.save('team', 'owner', Settings.parse({
      enabled: true, dispatch: { agentId: 'worker' }, reviewer: null,
      projects: ['project'], repositories: [{ projectId: 'project', address: repo }],
    }));
    await service.tick('team', true);
    const waitFirst = Date.now() + 20_000;
    while (service.isProcessing(issue.id) && Date.now() < waitFirst) await delay(25);
    const waitRepair = Date.now() + 20_000;
    while (!service.logs('team').some(({ action }) => action === '基线修复已合入 dev') && Date.now() < waitRepair) {
      await delay(25);
    }
    assert.equal(baselineRepairDispatches, 1, '自动派发一次基线修复任务');
    assert.equal(sawBaselineBanner, true, '基线修复执行期间对外暴露状态横幅数据');
    assert.equal(sawAgentLoad, true, '基线修复执行期间计入智能体负载');
    assert.equal(service.baselineRepairViews('team').length, 0, '基线修复结束后自动清理状态横幅');
    await service.tick('team', true);
    const waitDone = Date.now() + 20_000;
    while (service.task('team', issue.id)?.phase !== 'done' && Date.now() < waitDone) await delay(25);
    assert.equal(service.task('team', issue.id)?.phase, 'done', '基线修复后待合并业务单自动通过并完成');
  } finally {
    await service.close();
    closeDatabase(db);
  }
});
