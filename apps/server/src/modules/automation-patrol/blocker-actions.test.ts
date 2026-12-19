import assert from 'node:assert/strict';
import test from 'node:test';
import Fastify from 'fastify';
import { closeDatabase, openDatabase, type DbHandle } from '../../db/client.ts';
import { migrateDatabase } from '../../db/migrate.ts';
import { IssueService } from '../issues/service.ts';
import { fixtureMetrics } from './capacity-fixture.test-support.ts';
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
