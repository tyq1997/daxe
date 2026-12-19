import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';
import { closeDatabase, openDatabase } from '../../db/client.ts';
import { migrateDatabase } from '../../db/migrate.ts';
import { IssueService } from '../issues/service.ts';
import { Settings } from './contracts.ts';
import { shouldRetryPaid } from './execution.ts';
import type { PatrolExecution } from './execution.ts';
import { PatrolService } from './service.ts';
import { fixtureMetrics } from './capacity-fixture.test-support.ts';

const git = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();

test('锁定事项路由配置时跳过调度选型，失效模型与不可达仓库直接报因', { timeout: 120_000 }, async t => {
  const root = mkdtempSync(join(tmpdir(), 'daxe-patrol-locked-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const commit = (cwd: string, text: string) => git(cwd, '-c', 'user.name=Test', '-c', 'user.email=test@example.test',
    'commit', '-m', text);
  const makeRepo = (name: string) => {
    const path = join(root, name), bare = join(root, name + '.git');
    git(root, 'init', '--bare', bare);
    git(root, 'init', '--initial-branch=dev', path);
    writeFileSync(join(path, 'README.md'), 'Test ' + name);
    git(path, 'add', 'README.md');
    commit(path, 'Initial ' + name);
    git(path, 'remote', 'add', 'origin', bare);
    git(path, 'push', 'origin', 'dev');
    return path;
  };
  const lockedRepo = makeRepo('source-locked');
  const brokenRepo = makeRepo('source-broken');
  const quotaRepo = makeRepo('source-quota');
  const dshRepo = makeRepo('source-dsh');
  const db = openDatabase(join(root, 'test.db'));
  migrateDatabase(db);
  db.sqlite.prepare("INSERT INTO teams (id,name,key) VALUES ('team','锁定团队','LOCK')").run();
  db.sqlite.prepare("INSERT INTO projects (id,name,slug,team_id) VALUES ('project','锁定项目','locked','team')").run();
  for (const [id, adapter] of [['dispatcher', 'external'], ['worker', 'external'], ['broken', 'external'],
    ['workbuddy', 'workbuddy'], ['dsh', 'dsh']]) {
    db.sqlite.prepare("INSERT INTO agents (id,name,adapter_type,team_id,enabled) VALUES (?,?,?,'team',1)")
      .run(id, id, adapter);
  }
  const issues = new IssueService(db);
  const locked = issues.create({ teamId: 'team', title: '锁定配置直接派发', projectId: 'project', state: 'todo' });
  const broken = issues.create({ teamId: 'team', title: '失效模型明确报因', projectId: 'project', state: 'todo' });
  const missing = issues.create({ teamId: 'team', title: '不可达仓库明确报因', projectId: 'project', state: 'todo' });
  const quota = issues.create({ teamId: 'team', title: 'WorkBuddy 免费额度不足回退', projectId: 'project', state: 'todo' });
  const dshLocked = issues.create({ teamId: 'team', title: 'DSH 锁定配置直接派发', projectId: 'project', state: 'todo' });
  const plans: string[] = [];
  const works: Array<{ issueId: string; agent: string; model?: string; effort?: string; permission: string;
    paidOnQuota?: boolean; prompt: string }> = [];
  let quotaFallbacks = 0;
  let dshCatalogCalls = 0;
  const execution: Pick<PatrolExecution, 'agent' | 'models' | 'list' | 'turn' | 'archive'> = {
    agent: (id) => ['dispatcher', 'worker', 'broken', 'workbuddy', 'dsh'].includes(id) ? { id, name: id,
      adapterType: id === 'workbuddy' ? 'workbuddy' : id === 'dsh' ? 'dsh' : 'external', adapterConfig: '{}',
      command: null, args: '[]', cwd: null, deviceId: null, teamId: 'team', env: '{}', enabled: 1, modelRef: null } : undefined,
    models: async (agent) => {
      if (agent.adapterType === 'workbuddy') return { models: [
        { id: 'hy4flash-free', label: 'Hy4 flash 免费版', efforts: [{ id: 'enabled', label: '开启' },
          { id: 'medium', label: 'medium' }] },
        { id: 'hy4flash', label: 'Hy4 flash 付费版', efforts: [{ id: 'enabled', label: '开启' },
          { id: 'medium', label: 'medium' }] },
      ] };
      if (agent.adapterType === 'dsh') {
        dshCatalogCalls++;
        return { models: [{ id: 'dsh-model', label: 'DSH', efforts: [{ id: 'high', label: 'High' }] }] };
      }
      return { models: [
        { id: 'flash', label: 'Flash', efforts: [{ id: 'low', label: 'Low' }, { id: 'medium', label: 'Medium' }] },
        { id: 'strong', label: 'Strong', efforts: [{ id: 'high', label: 'High' }] },
      ] };
    },
    list: async () => [],
    archive: async () => undefined,
    turn: async (turn) => {
      if (turn.mode === 'plan') {
        plans.push(turn.issue.id);
        throw new Error('锁定配置不应调用调度选型');
      }
      works.push({ issueId: turn.issue.id, agent: turn.runner.agentId, model: turn.runner.model,
        effort: turn.runner.effort, permission: turn.runner.permission, paidOnQuota: turn.paidOnQuota,
        prompt: turn.prompt });
      if (turn.issue.id === quota.id) {
        quotaFallbacks++;
        turn.onQuotaFallback?.();
      }
      const session = turn.session ?? { id: 'session-' + works.length, directory: turn.directory,
        agentId: turn.runner.agentId };
      const runner = { ...turn.runner, model: turn.runner.model ?? 'flash', effort: turn.runner.effort ?? 'medium' };
      turn.onSession(session, runner);
      turn.onStarted(runner);
      writeFileSync(join(turn.directory, 'change.txt'), String(works.length));
      git(turn.directory, 'add', 'change.txt');
      commit(turn.directory, 'Work ' + works.length);
      return { session, runner, output: '已提交' };
    },
  };
  const service = new PatrolService({ metrics: fixtureMetrics, db, env: {}, workspace: () => root, issues: () => issues, eligible: () => true,
    authorizeOwner: () => undefined, execution, verifyMerge: async () => undefined });
  const config = Settings.parse({ enabled: true,
    dispatch: { agentId: 'dispatcher', model: 'strong', effort: 'high', permission: 'read-only' },
    executor: { agents: [
      { agentId: 'worker', models: ['other', 'flash'], effort: 'medium', permission: 'workspace-write' },
      { agentId: 'broken', model: 'ghost', effort: 'low', permission: 'workspace-write' },
      { agentId: 'workbuddy', model: 'hy4flash', effort: 'medium', permission: 'workspace-write' },
      { agentId: 'dsh', model: 'dsh-model', effort: 'high', permission: 'workspace-write' },
    ] },
    reviewer: null, projects: ['project'], issueIds: [locked.id, broken.id, missing.id, quota.id, dshLocked.id],
    issueRoutes: [
      { issueId: locked.id, agentId: 'worker', model: 'flash', address: lockedRepo },
      { issueId: broken.id, agentId: 'broken', address: brokenRepo },
      { issueId: missing.id, agentId: 'worker', address: join(root, 'missing-repo') },
      { issueId: quota.id, agentId: 'workbuddy', address: quotaRepo },
      { issueId: dshLocked.id, agentId: 'dsh', address: dshRepo },
    ],
    workBuddyPaidOnQuota: true, instructions: '本轮必须保留回归说明。', syncLinear: false });
  const waitFor = async (issueId: string, phase: string) => {
    const deadline = Date.now() + 60_000;
    while (Date.now() < deadline) {
      const latest = service.task('team', issueId);
      if (latest?.phase === phase && (phase === 'blocked' ? Boolean(latest.blocker) : true)) return latest;
      if (phase === 'done' && latest?.phase === 'blocked' && latest.blocker && !service.isProcessing(issueId)) {
        assert.fail('事项在交付前阻塞：' + latest.blocker.reason);
      }
      await delay(40);
    }
    assert.fail(`等待 ${phase} 超时：${JSON.stringify(service.task('team', issueId))}`);
  };
  try {
    service.save('team', 'owner', config);
    assert.equal(await service.tick('team'), true);
    await waitFor(locked.id, 'done');
    await waitFor(quota.id, 'done');
    await waitFor(dshLocked.id, 'done');
    const brokenTask = await waitFor(broken.id, 'blocked');
    const missingTask = await waitFor(missing.id, 'blocked');

    assert.deepEqual(plans, [], '锁定配置不应调用调度智能体选型');
    assert.equal(works.length, 3, '只有锁定配置、DSH 锁定配置和额度回退事项进入执行');
    const lockedWork = works.find(({ issueId }) => issueId === locked.id)!;
    assert.equal(lockedWork.agent, 'worker');
    assert.equal(lockedWork.model, 'flash');
    assert.equal(lockedWork.effort, 'medium');
    assert.equal(lockedWork.permission, 'workspace-write');
    assert.match(lockedWork.prompt, /额外指令备注：本轮必须保留回归说明。/);
    const lockedLog = service.logs('team').find(({ issueId, action }) => issueId === locked.id &&
      action === '配置已锁定，直接派发')!;
    assert.ok(lockedLog, '应记录锁定配置的选型依据');
    assert.match(lockedLog.detail, /事项路由锁定智能体、模型、档位、权限与仓库/);
    assert.match(lockedLog.detail, /worker · flash \/ medium · 权限 workspace-write/);
    assert.ok(lockedLog.detail.includes(service.task('team', locked.id)!.repository!));
    assert.match(lockedLog.detail, /已保留执行说明/);
    assert.equal(service.logs('team').some(({ issueId, action }) => issueId === locked.id &&
      action === '正在选择执行配置'), false);

    assert.match(brokenTask.blocker!.reason, /ghost/);
    assert.match(brokenTask.blocker!.reason, /模型/);
    assert.equal(works.some(({ issueId }) => issueId === broken.id), false, '失效模型不得改用其他模型执行');
    assert.match(missingTask.blocker!.reason, /仓库地址无效|不存在/);
    assert.equal(works.some(({ issueId }) => issueId === missing.id), false);

    const quotaWork = works.find(({ issueId }) => issueId === quota.id)!;
    assert.equal(quotaWork.agent, 'workbuddy');
    assert.equal(quotaWork.model, 'hy4flash');
    assert.equal(quotaWork.paidOnQuota, true, '原授权应继续允许免费额度不足时切付费版');
    assert.equal(quotaFallbacks, 1);
    assert.ok(service.logs('team').some(({ issueId, action }) => issueId === quota.id &&
      action === 'Hy4 flash 免费额度不足'));

    const dshWork = works.find(({ issueId }) => issueId === dshLocked.id)!;
    assert.equal(dshWork.agent, 'dsh');
    assert.equal(dshWork.model, 'dsh-model');
    assert.equal(dshWork.effort, 'high');
    assert.equal(dshCatalogCalls, 0, 'DSH 锁定配置交给原生会话复核，不再探测模型目录');
    assert.ok(service.logs('team').some(({ issueId, action, detail }) => issueId === dshLocked.id &&
      action === '配置已锁定，直接派发' && /DSH 原生会话复核模型/.test(detail)));
  } finally {
    await service.close();
    closeDatabase(db);
  }
});

test('WorkBuddy 免费额度不足时按原授权切付费版，付费版失败不再重试', () => {
  const session = { id: 'session', agentId: 'workbuddy', directory: 'C:/work' };
  const fallback = { workBuddy: true, paidOnQuota: true, session, model: 'hy4flash-free', aborted: false };
  for (const reason of ['quota_exceeded', 'insufficient_quota', '今日免费额度已用完', '免费模型次数不足',
    '消耗积分使用该模型']) {
    assert.equal(shouldRetryPaid({ ...fallback, reason }), true, reason);
  }
  assert.equal(shouldRetryPaid({ ...fallback, reason: 'network timeout' }), false);
  assert.equal(shouldRetryPaid({ ...fallback, paidOnQuota: false, reason: 'quota_exceeded' }), false);
  assert.equal(shouldRetryPaid({ ...fallback, model: 'hy4flash', reason: 'quota_exceeded' }), false);
  assert.equal(shouldRetryPaid({ ...fallback, session: undefined, reason: 'quota_exceeded' }), false);
  assert.equal(shouldRetryPaid({ ...fallback, workBuddy: false, reason: 'quota_exceeded' }), false);
  assert.equal(shouldRetryPaid({ ...fallback, aborted: true, reason: 'quota_exceeded' }), false);
});
