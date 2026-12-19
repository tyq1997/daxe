import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { buildApp } from '../../app.ts';
import { closeDatabase, openDatabase, type DbHandle } from '../../db/client.ts';
import { migrateDatabase } from '../../db/migrate.ts';
import { appError } from '../../http/errors.ts';
import { DispatchPlanService } from '../dispatch-plan/service.ts';
import type { DispatchPlanActor } from '../dispatch-plan/service.ts';
import { ScheduleService } from '../schedule/service.ts';
import type { ScheduleConfigInput } from '../schedule/service.ts';
import {
  ScheduleProposalService,
  type ProposalProducer,
  type ScheduleProposalDeps,
} from './service.ts';

const actor: DispatchPlanActor = { type: 'user', id: 'u-1' };

interface Fixture {
  handle: DbHandle;
  path: string;
  schedule: ScheduleService;
  plans: DispatchPlanService;
  service: ScheduleProposalService;
  at: () => string;
  config: ScheduleConfigInput;
  makeService: (overrides?: Partial<ScheduleProposalDeps>) => ScheduleProposalService;
  advance: (ms: number) => void;
  countProposals: () => number;
}

function fixture(t: TestContext, options: { producer?: ProposalProducer; timeoutMs?: number; withBlocker?: boolean } = {}): Fixture {
  const dir = mkdtempSync(join(tmpdir(), 'daxe-proposals-'));
  const path = join(dir, 'daex.db');
  const handle = openDatabase(path);
  migrateDatabase(handle);
  t.after(() => {
    try { closeDatabase(handle); } catch { /* Windows 上应用可能已关闭同一连接 */ }
    try { rmSync(dir, { recursive: true, force: true }); } catch { /* best effort */ }
  });
  let clock = Date.parse('2026-12-04T00:00:00.000Z');
  const now = () => new Date(clock);
  const at = () => now().toISOString();
  handle.sqlite.prepare('INSERT INTO teams (id, name, key, created_at, updated_at, version) VALUES (?, ?, ?, ?, ?, 1)')
    .run('team-a', '团队 A', 'TA', at(), at());
  handle.sqlite.prepare('INSERT INTO teams (id, name, key, created_at, updated_at, version) VALUES (?, ?, ?, ?, ?, 1)')
    .run('team-b', '团队 B', 'TB', at(), at());
  handle.sqlite.prepare('INSERT INTO issue_counters (team_id, next_value) VALUES (?, ?)').run('team-a', 100);
  handle.sqlite.prepare('INSERT INTO issue_counters (team_id, next_value) VALUES (?, ?)').run('team-b', 100);
  for (const [id, name, teamId] of [['label-a', '标签 A', 'team-a'], ['label-b', '标签 B', 'team-a']] as const) {
    handle.sqlite.prepare(
      'INSERT INTO labels (id, name, color, team_id, created_at, updated_at, version) VALUES (?, ?, ?, ?, ?, ?, 1)',
    ).run(id, name, '#fff', teamId, at(), at());
  }
  handle.sqlite.prepare('INSERT INTO projects (id, name, slug, created_at, updated_at, version) VALUES (?, ?, ?, ?, ?, 1)')
    .run('project-a', '项目 A', 'project-a', at(), at());
  handle.sqlite.prepare('INSERT INTO projects (id, name, slug, created_at, updated_at, version) VALUES (?, ?, ?, ?, ?, 1)')
    .run('project-b', '项目 B', 'project-b', at(), at());
  handle.sqlite.prepare('INSERT INTO project_teams (project_id, team_id, is_primary, created_at) VALUES (?, ?, 1, ?)')
    .run('project-a', 'team-a', at());
  handle.sqlite.prepare('INSERT INTO project_teams (project_id, team_id, is_primary, created_at) VALUES (?, ?, 1, ?)')
    .run('project-b', 'team-a', at());
  handle.sqlite.prepare(
    `INSERT INTO agents (id, name, adapter_type, team_id, command, max_concurrent_runs, created_at, updated_at, version)
     VALUES ('agent-1', '调度 Agent', 'external', 'team-a', NULL, 5, ?, ?, 1)`,
  ).run(at(), at());
  const seed = (id: string, identifier: string, title: string, state: string, projectId: string, updatedAt: string) => {
    handle.sqlite.prepare(
      `INSERT INTO issues (id, identifier, title, state, priority, creator_type, creator_id, team_id, project_id,
         created_at, updated_at, version) VALUES (?, ?, ?, ?, 'none', 'user', 'u-1', 'team-a', ?, ?, ?, 1)`,
    ).run(id, identifier, title, state, projectId, updatedAt, updatedAt);
  };
  seed('issue-a', 'TA-101', '事项 A', 'todo', 'project-a', '2026-12-03T00:00:00.000Z');
  seed('issue-b', 'TA-102', '事项 B', 'todo', 'project-b', '2026-12-03T01:00:00.000Z');
  seed('issue-done', 'TA-103', '已完成事项', 'done', 'project-a', '2026-12-03T02:00:00.000Z');
  if (options.withBlocker) {
    seed('issue-blocked', 'TA-104', '被阻塞事项', 'todo', 'project-a', '2026-12-03T03:00:00.000Z');
    seed('issue-blocker', 'TA-105', '阻塞方', 'in_progress', 'project-a', '2026-12-03T04:00:00.000Z');
    handle.sqlite.prepare(
      `INSERT INTO issue_relations (id, type, issue_id, related_issue_id, created_by_type, created_by_id, created_at)
       VALUES ('rel-1', 'blocked_by', 'issue-blocked', 'issue-blocker', 'user', 'u-1', ?)`,
    ).run(at());
  }
  handle.sqlite.prepare('INSERT INTO issue_labels (issue_id, label_id) VALUES (?, ?)').run('issue-a', 'label-a');

  const schedule = new ScheduleService(handle, { now, deliver: () => ({ delivered: [], failed: [] }) });
  const plans = new DispatchPlanService(handle, { now });
  const config: ScheduleConfigInput = {
    scope: 'team', refId: 'team-a', agentId: 'agent-1', frequencySeconds: 60,
    goal: '推进团队待办', conditions: { states: ['todo'] },
  };
  schedule.upsert(config);
  const makeService = (overrides: Partial<ScheduleProposalDeps> = {}) => new ScheduleProposalService({
    handle, schedule, plans, authorize: () => actor, now,
    ...(options.producer ? { producer: options.producer } : {}),
    ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
    ...overrides,
  });
  const service = makeService();
  return {
    handle, path, schedule, plans, service, at, config, makeService,
    advance: (ms) => { clock += ms; },
    countProposals: () => (handle.sqlite.prepare('SELECT COUNT(*) AS n FROM schedule_proposals').get() as { n: number }).n,
  };
}

test('TAN-11077：固定快照重复生成幂等，审批后落快照且只应用一次', async (t) => {
  const f = fixture(t);
  const first = await f.service.generate({}, { scope: 'team', refId: 'team-a' });
  assert.equal(first.state, 'pending');
  assert.deepEqual(first.snapshot.items.map((item) => item.issueId), ['issue-a', 'issue-b']);
  assert.equal(first.operations.length, 2);

  const second = await f.service.generate({}, { scope: 'team', refId: 'team-a' });
  assert.equal(second.id, first.id, '同一快照回放同一提案');
  assert.equal(second.snapshotKey, first.snapshotKey);
  assert.equal(second.planId, first.planId, '同一快照复用同一计划，不重复建单');
  assert.equal(f.countProposals(), 1);

  const approved = f.service.decide({}, first.id, { decision: 'approve' });
  assert.equal(approved.state, 'applied');
  assert.equal(approved.planState, 'applied');
  assert.equal(approved.decisionBy, actor.id);
  const assignees = f.handle.sqlite.prepare('SELECT id, assignee_id AS assigneeId FROM issues WHERE id IN (?, ?)')
    .all('issue-a', 'issue-b') as Array<{ id: string; assigneeId: string | null }>;
  assert.deepEqual(assignees.map((row) => row.assigneeId), ['agent-1', 'agent-1']);
  assert.ok(f.schedule.get('team', 'team-a')!.cursor > '', '审批通过后才推进游标');
  assert.equal(
    (f.handle.sqlite.prepare('SELECT COUNT(*) AS n FROM schedule_snapshots').get() as { n: number }).n,
    2,
  );

  const replay = f.service.decide({}, first.id, { decision: 'approve' });
  assert.equal(replay.state, 'applied', '重复审批回放原结果');
  const after = await f.service.generate({}, { scope: 'team', refId: 'team-a' });
  assert.equal(after.state, 'no_op');
  assert.equal(after.reason, 'no_changes');
  assert.equal(f.countProposals(), 2, '快照未变不生成新提案');
});

test('TAN-11077：试运行只返回预览，不落提案/计划、不写事项、不推进游标', async (t) => {
  const f = fixture(t);
  const preview = await f.service.generate({}, { scope: 'team', refId: 'team-a', dryRun: true });
  assert.equal(preview.dryRun, true);
  assert.equal(preview.state, 'pending');
  assert.ok(preview.preview.every((item) => item.status === 'applied'), '预校验通过');
  assert.equal(f.countProposals(), 0);
  assert.equal((f.handle.sqlite.prepare('SELECT COUNT(*) AS n FROM dispatch_plans').get() as { n: number }).n, 0);
  assert.equal(
    (f.handle.sqlite.prepare('SELECT assignee_id AS a FROM issues WHERE id = ?').get('issue-a') as { a: string | null }).a,
    null,
  );
  assert.equal(f.schedule.get('team', 'team-a')!.cursor, '');
});

test('TAN-11077：人工驳回不写事项但推进游标，避免无限重提', async (t) => {
  const f = fixture(t);
  const proposal = await f.service.generate({}, { scope: 'team', refId: 'team-a' });
  const rejected = f.service.decide({}, proposal.id, { decision: 'reject', note: '暂不处理' });
  assert.equal(rejected.state, 'rejected');
  assert.equal(rejected.decisionNote, '暂不处理');
  assert.equal(
    (f.handle.sqlite.prepare('SELECT assignee_id AS a FROM issues WHERE id = ?').get('issue-a') as { a: string | null }).a,
    null,
  );
  assert.ok(f.schedule.get('team', 'team-a')!.cursor > '');
  const after = await f.service.generate({}, { scope: 'team', refId: 'team-a' });
  assert.equal(after.state, 'no_op');
});

test('TAN-11077：调度 Agent 的增删改提案经人工通过后生效', async (t) => {
  const producer: ProposalProducer = () => ({
    operations: [
      {
        kind: 'create',
        dedupeKey: 'tan11077:new',
        draft: { title: '新增事项', priority: 'high', projectId: 'project-a' },
      },
      { kind: 'update', issueId: 'issue-b', expectedVersion: 1, patch: { priority: 'urgent' } },
    ],
    note: '模拟调度 Agent 的结构化输出',
  });
  const f = fixture(t, { producer });
  const proposal = await f.service.generate({}, { scope: 'team', refId: 'team-a' });
  assert.equal(proposal.operations.length, 3, '结构化增删改 + 未覆盖事项的派单提案');
  assert.deepEqual(proposal.operations.map((op) => op.kind), ['create', 'update', 'update']);
  const approved = f.service.decide({}, proposal.id, { decision: 'approve' });
  assert.equal(approved.state, 'applied');
  assert.equal(
    (f.handle.sqlite.prepare('SELECT priority FROM issues WHERE id = ?').get('issue-b') as { priority: string }).priority,
    'urgent',
  );
  assert.equal(
    (f.handle.sqlite.prepare("SELECT COUNT(*) AS n FROM issues WHERE title = '新增事项'").get() as { n: number }).n,
    1,
  );
  // 重放不会重复建单：DispatchPlanService 与建单台账共同保证幂等。
  assert.equal(f.service.decide({}, proposal.id, { decision: 'approve' }).state, 'applied');
  assert.equal(
    (f.handle.sqlite.prepare("SELECT COUNT(*) AS n FROM issues WHERE title = '新增事项'").get() as { n: number }).n,
    1,
  );
});

test('TAN-11077：超时输出记为 timeout，不建计划、不推进游标，允许重试', async (t) => {
  const producer: ProposalProducer = () => new Promise(() => { /* 永不返回 */ });
  const f = fixture(t, { producer, timeoutMs: 20 });
  const failed = await f.service.generate({}, { scope: 'team', refId: 'team-a' });
  assert.equal(failed.state, 'failed');
  assert.equal(failed.reason, 'timeout');
  assert.equal(failed.planId, null);
  assert.match(failed.detail ?? '', /超时/);
  assert.equal(f.schedule.get('team', 'team-a')!.cursor, '');

  const retry = await f.makeService({ producer: () => ({ operations: [] }) })
    .generate({}, { scope: 'team', refId: 'team-a' });
  assert.equal(retry.state, 'pending', '失败提案允许同快照重试');
  assert.equal(retry.id, failed.id);
});

test('TAN-11077：不完整输出记为 incomplete_output，不写事项', async (t) => {
  const producer: ProposalProducer = () => ({ operations: [{ kind: 'update', issueId: 'issue-a' }] }) as never;
  const f = fixture(t, { producer });
  const failed = await f.service.generate({}, { scope: 'team', refId: 'team-a' });
  assert.equal(failed.state, 'failed');
  assert.equal(failed.reason, 'incomplete_output');
  assert.match(failed.detail ?? '', /patch/);
  assert.equal((f.handle.sqlite.prepare('SELECT COUNT(*) AS n FROM dispatch_plans').get() as { n: number }).n, 0);
  assert.equal(f.schedule.get('team', 'team-a')!.cursor, '');
});

test('TAN-11077：无权限生成被拒绝，不留提案', async (t) => {
  const f = fixture(t);
  const denied = f.makeService({
    authorize: () => { throw appError('FORBIDDEN', '无权访问该团队'); },
  });
  await assert.rejects(
    denied.generate({}, { scope: 'team', refId: 'team-a' }),
    (error: { code?: string }) => error.code === 'FORBIDDEN',
  );
  assert.equal(f.countProposals(), 0);
});

test('TAN-11077：阻塞事项明确出局，不进入派单提案', async (t) => {
  const f = fixture(t, { withBlocker: true });
  const proposal = await f.service.generate({}, { scope: 'team', refId: 'team-a' });
  assert.equal(proposal.snapshot.items.length, 3);
  assert.equal(proposal.blocked.length, 1);
  assert.equal(proposal.blocked[0]?.issueId, 'issue-blocked');
  assert.equal(proposal.blocked[0]?.reason, 'blocked');
  assert.deepEqual(proposal.blocked[0]?.relatedIdentifiers, ['TA-105']);
  assert.equal(proposal.operations.some((op) => 'issueId' in op && op.issueId === 'issue-blocked'), false);
  const approved = f.service.decide({}, proposal.id, { decision: 'approve' });
  assert.equal(approved.state, 'applied');
  assert.equal(
    (f.handle.sqlite.prepare('SELECT assignee_id AS a FROM issues WHERE id = ?').get('issue-blocked') as { a: string | null }).a,
    null,
  );
});

test('TAN-11077：暂停时拒绝生成，恢复后可继续', async (t) => {
  const f = fixture(t);
  f.schedule.pause('team', 'team-a', true);
  const paused = await f.service.generate({}, { scope: 'team', refId: 'team-a' });
  assert.equal(paused.state, 'failed');
  assert.equal(paused.reason, 'paused');
  assert.equal(f.countProposals(), 1);
  assert.equal(f.schedule.get('team', 'team-a')!.cursor, '');

  const snapshotKey = paused.snapshotKey;
  f.schedule.pause('team', 'team-a', false);
  const resumed = await f.service.generate({}, { scope: 'team', refId: 'team-a' });
  assert.equal(resumed.state, 'pending');
  assert.equal(resumed.snapshotKey, snapshotKey, '恢复后复用同一固定快照');
  assert.equal(resumed.id, paused.id);
});

test('TAN-11077：项目与标签范围只纳入真实命中的事项', async (t) => {
  const f = fixture(t);
  const projectConfig: ScheduleConfigInput = {
    scope: 'project', refId: 'project-a', agentId: 'agent-1', frequencySeconds: 60,
    conditions: { labelIds: ['label-a'], states: ['todo'] },
  };
  f.schedule.upsert(projectConfig);
  const proposal = await f.service.generate({}, { scope: 'project', refId: 'project-a' });
  assert.deepEqual(proposal.snapshot.items.map((item) => item.issueId), ['issue-a']);
  assert.equal(proposal.operations.length, 1);
  const approved = f.service.decide({}, proposal.id, { decision: 'approve' });
  assert.equal(approved.state, 'applied');
  assert.equal(
    (f.handle.sqlite.prepare('SELECT assignee_id AS a FROM issues WHERE id = ?').get('issue-b') as { a: string | null }).a,
    null,
    '标签范围外的事项不受影响',
  );
});

test('TAN-11077：REST 生成/审批可用，未登录拒绝', async (t) => {
  const f = fixture(t);
  const app = buildApp({
    dbHandle: f.handle,
    env: {
      NODE_ENV: 'test', LOG_LEVEL: 'silent', AUTH_TOKEN: 'proposal-token', DAEX_DB_PATH: f.path,
      DAEX_RATE_LIMIT: 'off', ELECTRON_RUN_AS_NODE: '1',
    },
  });
  t.after(async () => app.close());
  const headers = { 'x-daex-token': 'proposal-token', 'content-type': 'application/json' };
  const body = { scope: 'team', refId: 'team-a' };

  const unauth = await app.inject({ method: 'POST', url: '/api/schedule/proposals', payload: body });
  assert.equal(unauth.statusCode, 401, '无凭据生成被拒绝');

  const created = await app.inject({ method: 'POST', url: '/api/schedule/proposals', headers, payload: body });
  assert.equal(created.statusCode, 200, created.body);
  const proposal = created.json() as { id: string; state: string };
  assert.equal(proposal.state, 'pending');

  const denied = await app.inject({
    method: 'POST', url: `/api/schedule/proposals/${proposal.id}/decide`, payload: { decision: 'approve' },
  });
  assert.equal(denied.statusCode, 401, '无凭据审批被拒绝');

  const decided = await app.inject({
    method: 'POST', url: `/api/schedule/proposals/${proposal.id}/decide`, headers, payload: { decision: 'approve' },
  });
  assert.equal(decided.statusCode, 200, decided.body);
  assert.equal((decided.json() as { state: string }).state, 'applied');

  const listed = await app.inject({
    method: 'GET', url: '/api/schedule/proposals?scope=team&refId=team-a', headers,
  });
  assert.equal(listed.statusCode, 200, listed.body);
  assert.equal((listed.json() as { items: unknown[] }).items.length, 1);
});
