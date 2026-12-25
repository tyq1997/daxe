import assert from 'node:assert/strict';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import Fastify from 'fastify';
import { closeDatabase, openDatabase, type DbHandle } from '../../db/client.ts';
import { migrateDatabase } from '../../db/migrate.ts';
import { IssueService } from '../issues/service.ts';
import { fixtureMetrics } from './capacity-fixture.test-support.ts';
import { PatrolExecution } from './execution.ts';
import { registerPatrolRoutes } from './routes.ts';
import { PatrolService } from './service.ts';

function fixture(t: { after: (fn: () => void) => void }) {
  const db = openDatabase(':memory:');
  migrateDatabase(db);
  db.sqlite.prepare("INSERT INTO teams (id,name,key) VALUES ('team','测试团队','TAN')").run();
  db.sqlite.prepare("INSERT INTO projects (id,name,slug,team_id) VALUES ('project','项目','project','team')").run();
  const issue = new IssueService(db).create({ teamId: 'team', title: '阻塞事项', projectId: 'project', state: 'todo' });
  const insertConfig = db.sqlite.prepare(`INSERT INTO automation_patrol_configs
    (id,team_id,owner_id,settings,enabled,next_at) VALUES (?,?,?,?,0,0)`);
  const service = new PatrolService({
    metrics: fixtureMetrics, db, env: {}, issues: () => new IssueService(db), eligible: () => true,
    authorizeOwner: () => undefined,
  });
  t.after(() => { void service.close(); closeDatabase(db); });
  return { db, service, insertConfig, issueId: issue.id };
}

function insertTask(db: DbHandle, issueId: string, patch: Record<string, unknown> = {}) {
  const task = {
    issueId, patrolId: 'patrol-1', projectId: 'project', identifier: 'TAN-1', title: '阻塞事项',
    projectName: '项目', phase: 'blocked', repairs: 0,
    runner: { agentId: 'agent', model: 'm1', permission: 'workspace-write' },
    blocker: {
      reason: '429 Too Many Requests: quota exceeded', suggestion: '切换模型或补充额度', resume: 'ready',
      at: '2026-12-17T10:00:00.000Z', code: 'quota-exhausted', mode: 'manual', attempts: 1,
    },
    ...patch,
  };
  db.sqlite.prepare('INSERT INTO automation_patrol_tasks(issue_id,team_id,project_id,phase,data) VALUES (?,?,?,?,?)')
    .run(task.issueId, 'team', 'project', String(task.phase), JSON.stringify(task));
  return task;
}

test('TAN-11199：一键重试清除阻塞并回到原阶段，保留可审计日志', async (t) => {
  const { db, service, insertConfig, issueId } = fixture(t);
  insertConfig.run('patrol-1', 'team', 'owner', JSON.stringify({
    enabled: false, dispatch: { agentId: 'agent' }, executor: {}, reviewer: null, escalation: null,
    projects: null, repositories: [], syncLinear: false,
  }));
  insertTask(db, issueId, {
    blocker: {
      reason: '完全未知的执行失败', suggestion: '人工核对后重试', resume: 'ready',
      at: '2026-12-17T10:00:00.000Z', code: 'unknown', mode: 'auto', attempts: 1,
    },
  });

  const result = await service.runBlockerAction('team', issueId, 'owner', 'retry');
  assert.equal(result.action, 'retry');
  assert.equal('waiting' in result ? result.waiting : undefined, false);
  const saved = service.task('team', issueId)!;
  assert.equal(saved.phase, 'ready');
  assert.equal(saved.blocker, undefined);
  assert.equal(saved.recovery, undefined);
  assert.ok(service.logs('team').some((log) => log.action === '一键恢复阻塞'));
});

test('TAN-11199：额度阻塞一键切换备用模型，使用单事项覆盖而不是改整条配置', async (t) => {
  const { db, service, insertConfig, issueId } = fixture(t);
  insertConfig.run('patrol-1', 'team', 'owner', JSON.stringify({
    enabled: false, dispatch: { agentId: 'agent' },
    executor: { agents: [{ agentId: 'agent', models: ['m1', 'm2'], permission: 'workspace-write' }] },
    reviewer: null, escalation: null, projects: null, repositories: [], syncLinear: false,
  }));
  insertTask(db, issueId);

  const result = await service.runBlockerAction('team', issueId, 'owner', 'switch-model');
  assert.equal('waiting' in result ? result.waiting : undefined, false);
  const saved = service.task('team', issueId)!;
  assert.deepEqual(saved.modelOverride && { agentId: saved.modelOverride.agentId, model: saved.modelOverride.model },
    { agentId: 'agent', model: 'm2' });
  assert.equal(saved.phase, 'ready');
  assert.equal(service.config('patrol-1')?.settings.executor.agents?.[0]?.models?.[0], 'm1', '不改动整条轮巡配置');
});

test('TAN-11199：没有备用模型时明确拒绝；原会话停止未确认时只排队不开第二会话', async (t) => {
  const { db, service, insertConfig, issueId } = fixture(t);
  insertConfig.run('patrol-1', 'team', 'owner', JSON.stringify({
    enabled: false, dispatch: { agentId: 'agent' },
    executor: { agents: [{ agentId: 'agent', model: 'm1', permission: 'workspace-write' }] },
    reviewer: null, escalation: null, projects: null, repositories: [], syncLinear: false,
  }));
  insertTask(db, issueId);
  await assert.rejects(() => service.runBlockerAction('team', issueId, 'owner', 'switch-model'), /没有可切换的备用模型/);

  // 上一步失败不改变任务；随后模拟仍在运行的会话请求停止。
  const current = service.task('team', issueId)!;
  current.blocker = { ...current.blocker!, reason: '完全未知的执行失败', code: 'unknown' };
  current.trace = { stopRequestedAt: '2026-12-17T10:00:05.000Z', stopRequestedBy: 'daxe', lastActivityAt: '2026-12-17T10:00:05.000Z' };
  db.sqlite.prepare('UPDATE automation_patrol_tasks SET data=? WHERE team_id=? AND issue_id=?')
    .run(JSON.stringify(current), 'team', issueId);
  const queued = await service.runBlockerAction('team', issueId, 'owner', 'retry');
  assert.equal('waiting' in queued ? queued.waiting : undefined, true);
  assert.equal(service.task('team', issueId)?.phase, 'blocked');
  assert.ok(service.task('team', issueId)?.recovery?.nextRetryAt);
});

test('TAN-11199：blockers/actions 路由返回 202，非法动作与不支持的分类被拒绝', async (t) => {
  const { db, service, insertConfig, issueId } = fixture(t);
  insertConfig.run('patrol-1', 'team', 'owner', JSON.stringify({
    enabled: false, dispatch: { agentId: 'agent' }, executor: {}, reviewer: null, escalation: null,
    projects: null, repositories: [], syncLinear: false,
  }));
  insertTask(db, issueId, {
    blocker: {
      reason: '完全未知的执行失败', suggestion: '人工核对后重试', resume: 'ready',
      at: '2026-12-17T10:00:00.000Z', code: 'unknown', mode: 'auto', attempts: 1,
    },
  });
  const app = Fastify();
  registerPatrolRoutes(app, {
    service: () => service,
    desktop: () => true,
    authorize: () => 'owner',
    dbPath: () => db.path,
  });
  t.after(() => app.close());
  const url = '/api/automation/patrol/patrol-1/blockers/' + issueId + '/actions';

  const invalid = await app.inject({ method: 'POST', url, payload: { action: 'do-magic' } });
  assert.equal(invalid.statusCode, 400);
  const unsupported = await app.inject({ method: 'POST', url, payload: { action: 'repair-baseline' } });
  assert.equal(unsupported.statusCode, 400);

  const accepted = await app.inject({ method: 'POST', url, payload: { action: 'retry' } });
  assert.equal(accepted.statusCode, 202);
  assert.equal(accepted.json().action, 'retry');
  assert.equal(accepted.json().waiting, false);
  assert.equal(accepted.json().task.phase, 'ready');
  assert.equal(service.task('team', issueId)?.phase, 'ready');
});

test('一键 retry 同步清理失效的 accountProfileId 与已删除账号绑定', async (t) => {
  const { db, service, insertConfig, issueId } = fixture(t);
  insertConfig.run('patrol-1', 'team', 'owner', JSON.stringify({
    enabled: false, dispatch: { agentId: 'agent' }, executor: {}, reviewer: null, escalation: null,
    projects: null, repositories: [], syncLinear: false,
  }));
  insertTask(db, issueId, {
    accountProfileId: 'deleted-profile-id',
    runner: { agentId: 'agent', model: 'm1', permission: 'workspace-write', accountProfileId: 'deleted-profile-id' },
    blocker: {
      reason: 'Error: Please sign in to view available models', suggestion: '重新登录后重试', resume: 'ready',
      at: '2026-12-17T10:00:00.000Z', code: 'credentials-missing', mode: 'manual', attempts: 1,
    },
  });

  const result = await service.runBlockerAction('team', issueId, 'owner', 'retry');
  assert.equal('waiting' in result ? result.waiting : undefined, false);
  const saved = service.task('team', issueId)!;
  assert.equal(saved.phase, 'ready');
  assert.equal(saved.accountProfileId, undefined);
  assert.equal(saved.runner?.accountProfileId, undefined);
  assert.equal(saved.accountRelay, undefined);
});

test('事项手动标记 done 后，轮巡扫描同步把 ready 任务置为 done、撤销租约并计入已完成', async (t) => {
  const { db, service, insertConfig, issueId } = fixture(t);
  insertConfig.run('patrol-1', 'team', 'owner', JSON.stringify({
    enabled: true, dispatch: { agentId: 'agent' }, executor: {}, reviewer: null, escalation: null,
    projects: null, repositories: [], syncLinear: false,
  }));
  db.sqlite.prepare("UPDATE automation_patrol_configs SET enabled=1 WHERE id='patrol-1'").run();
  insertTask(db, issueId, {
    phase: 'ready',
    blocker: undefined,
    session: { agentId: 'agent', id: 'sess-1', directory: '/tmp/wt' },
    lease: {
      epoch: 2, ownerSessionId: 'sess-1', agentId: 'agent', kind: 'local',
      acquiredAt: '2026-12-24T03:00:00.000Z', expiresAt: '2099-12-24T04:00:00.000Z',
    },
  });
  db.sqlite.prepare("UPDATE issues SET state='done' WHERE id=?").run(issueId);

  await service.tick('patrol-1', true);

  const saved = service.task('team', issueId)!;
  assert.equal(saved.phase, 'done');
  assert.ok(saved.lease?.revokedAt, '应撤销残留租约');
  const overview = service.overview('patrol-1')!;
  assert.equal(overview.doneCount, 1);
  assert.equal(overview.waitCount, 0);
  assert.ok(service.logs('team').some((log) => log.action === '事项已完成，同步结束'));
});

test('wait-lease 冷却期内不重复派发，避免每秒自旋死循环', async (t) => {
  const { db, service, insertConfig, issueId } = fixture(t);
  insertConfig.run('patrol-1', 'team', 'owner', JSON.stringify({
    enabled: true, dispatch: { agentId: 'agent' }, executor: {}, reviewer: null, escalation: null,
    projects: null, repositories: [], syncLinear: false,
  }));
  db.sqlite.prepare("UPDATE automation_patrol_configs SET enabled=1 WHERE id='patrol-1'").run();
  const nowIso = new Date().toISOString();
  insertTask(db, issueId, {
    phase: 'ready',
    blocker: undefined,
    session: { agentId: 'agent', id: 'sess-wait', directory: '/tmp/wt' },
    lease: {
      epoch: 2, ownerSessionId: 'sess-wait', agentId: 'agent', kind: 'local',
      acquiredAt: nowIso, expiresAt: '2099-12-24T04:00:00.000Z',
    },
    reconciliation: {
      checkedAt: nowIso,
      action: 'wait-lease',
      reason: '无法确认原会话已停止，且租约（纪元 2）尚未过期，暂不接力。',
      nextStep: 'manual',
      nextStepDetail: '等待原会话状态可核实或租约过期后再对账',
      sessionRunning: null,
      sessionUnrecoverable: false,
      leaseActive: true,
      leaseEpoch: 2,
      remoteHead: 'abc123',
      remoteMoved: false,
      recordedShaLagged: false,
      remoteContainsDelivery: false,
      verificationComplete: false,
      dirty: false,
      uncommittedFiles: [],
    },
  });

  await service.tick('patrol-1', true);

  assert.equal(service.isProcessing(issueId), false, '冷却期且租约有效时不应再次拉起 process');
  assert.equal(service.logs('team').filter((log) => log.action === '唤醒派单').length, 0);
});

test('PatrolExecution 探测隔离 worktree 中的 Antigravity 会话时使用任务目录而非智能体默认 cwd', async (t) => {
  const { db } = fixture(t);
  const defaultCwd = join(tmpdir(), 'daxe-agent-default-cwd');
  const worktreeCwd = join(tmpdir(), 'daxe-patrol-worktree-abc');
  const sessionId = '132945d8-a0a2-44ec-aa9e-be861ede0603';
  const agent = {
    id: 'agy-1',
    name: 'AntiGravity',
    adapterType: 'antigravity',
    adapterConfig: '{}',
    command: null,
    args: '[]',
    cwd: defaultCwd,
    deviceId: null,
    teamId: 'team',
    env: '{}',
    enabled: 1,
    modelRef: null,
  };
  db.sqlite.prepare(
    "INSERT INTO agents(id,name,adapter_type,team_id,cwd,enabled) VALUES (?,?,?,?,?,1)",
  ).run(agent.id, agent.name, agent.adapterType, agent.teamId, agent.cwd);
  db.sqlite.prepare(
    'INSERT INTO native_agent_chat(id,agent_id,title,cwd,updated_at,messages) VALUES (?,?,?,?,?,?)',
  ).run(
    sessionId,
    agent.id,
    'patrol worktree session',
    worktreeCwd,
    '2026-12-24T04:09:49.000Z',
    JSON.stringify([{ id: 'm1', role: 'assistant', content: 'done', status: 'done', createdAt: '2026-12-24T04:09:49.000Z' }]),
  );

  const execution = new PatrolExecution(db, {});
  const activity = await execution.sessionActivity(agent, sessionId, undefined, worktreeCwd);
  assert.equal(activity?.busy, false);
  assert.equal(activity?.messages, 1);
  assert.equal(await execution.sessionBusy(agent, sessionId, undefined, worktreeCwd), false);
});

test('overview 统计口径与详情面板一致：ready/mergeRepairPending 计入等待中而非处理中或待合并', (t) => {
  const { db, service, insertConfig, issueId } = fixture(t);
  const issues = new IssueService(db);
  const mergeRepairIssue = issues.create({ teamId: 'team', title: '待合并返修事项', projectId: 'project', state: 'in_progress' });
  insertConfig.run('patrol-1', 'team', 'owner', JSON.stringify({
    enabled: true, dispatch: { agentId: 'agent' }, executor: {}, reviewer: null, escalation: null,
    projects: null, repositories: [], syncLinear: false,
  }));
  insertTask(db, issueId, { phase: 'ready', blocker: undefined });
  insertTask(db, mergeRepairIssue.id, {
    identifier: mergeRepairIssue.identifier,
    title: mergeRepairIssue.title,
    phase: 'approved',
    blocker: undefined,
    mergeRepair: { pending: true, attempts: 1, base: 'abc', head: 'def', summary: '冲突', files: [], at: '2026-12-24T04:00:00.000Z' },
  });
  // 模拟 ready 阶段正在做对账/仓库检查（处于 active 集合但尚未进入 working）
  (service as unknown as { active: Map<string, Promise<void>> }).active.set(issueId, Promise.resolve());

  const overview = service.overview('patrol-1')!;
  assert.equal(overview.issueCount, 2);
  assert.equal(overview.activeCount, 0, 'ready 阶段对账中不应计入处理中，与展开详情一致');
  assert.equal(overview.mergeCount, 0, 'mergeRepairPending 不应计入待合并');
  assert.equal(overview.waitCount, 2);
});

test('Antigravity 轮巡会话不重定向 HOME/USERPROFILE，且一键 retry 重置冷却/熔断中的账号 Profile', async (t) => {
  const { db, service, insertConfig, issueId } = fixture(t);
  const worktreeCwd = join(tmpdir(), 'daxe-patrol-agy-switch-wt');
  const sessionId = '132945d8-a0a2-44ec-aa9e-be861ede0604';
  const agent = {
    id: 'agy-switch',
    name: 'AntiGravity',
    adapterType: 'antigravity',
    adapterConfig: '{}',
    command: null,
    args: '[]',
    cwd: join(tmpdir(), 'daxe-agy-default-cwd'),
    deviceId: null,
    teamId: 'team',
    env: '{}',
    enabled: 1,
    modelRef: null,
  };
  db.sqlite.prepare(
    'INSERT INTO agents(id,name,adapter_type,team_id,cwd,enabled) VALUES (?,?,?,?,?,1)',
  ).run(agent.id, agent.name, agent.adapterType, agent.teamId, agent.cwd);
  db.sqlite.prepare(
    `INSERT INTO agent_account_profiles(id,team_id,agent_id,provider,label,profile_dir,session_share_mode,billing_type,priority,enabled,state,cooldown_until,last_fault_code)
     VALUES ('prof-agy','team','agy-switch','antigravity','agy-main','agy-main','shared','subscription',1,1,'cooling','2099-12-24T06:00:00.000Z','quota-exhausted')`,
  ).run();
  db.sqlite.prepare(
    'INSERT INTO native_agent_chat(id,agent_id,title,cwd,updated_at,messages) VALUES (?,?,?,?,?,?)',
  ).run(
    sessionId,
    agent.id,
    'switched account session',
    worktreeCwd,
    '2026-12-24T05:00:00.000Z',
    JSON.stringify([{ id: 'm1', role: 'assistant', content: 'resumed', status: 'done', createdAt: '2026-12-24T05:00:00.000Z' }]),
  );

  // 即使绑定了处于 cooling 的 antigravity profile，PatrolExecution 也不注入隔离 HOME/USERPROFILE 抛错。
  const execution = new PatrolExecution(db, {});
  const activity = await execution.sessionActivity(agent, sessionId, 'prof-agy', worktreeCwd);
  assert.equal(activity?.busy, false);
  assert.equal(activity?.messages, 1);

  insertConfig.run('patrol-1', 'team', 'owner', JSON.stringify({
    enabled: false, dispatch: { agentId: 'agy-switch' }, executor: {}, reviewer: null, escalation: null,
    projects: null, repositories: [], syncLinear: false,
  }));
  insertTask(db, issueId, {
    accountProfileId: 'prof-agy',
    runner: { agentId: 'agy-switch', model: 'gemini-4-neon-high', permission: 'danger-full-access', accountProfileId: 'prof-agy' },
    blocker: {
      reason: 'Error: Please sign in to view available models', suggestion: '重新登录后重试', resume: 'ready',
      at: '2026-12-24T05:27:00.000Z', code: 'credentials-missing', mode: 'manual', attempts: 2,
    },
  });

  await service.runBlockerAction('team', issueId, 'owner', 'retry');
  const row = db.sqlite.prepare("SELECT state, cooldown_until AS cooldownUntil FROM agent_account_profiles WHERE id='prof-agy'")
    .get() as { state: string; cooldownUntil: string | null };
  assert.equal(row.state, 'healthy', '一键 retry 应同步把账号 Profile 恢复为 healthy');
  assert.equal(row.cooldownUntil, null);
});
