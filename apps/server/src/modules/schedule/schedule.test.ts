import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { buildApp } from '../../app.ts';
import { closeDatabase, openDatabase } from '../../db/client.ts';
import { migrateDatabase } from '../../db/migrate.ts';
import { ScheduleService } from './service.ts';
import { signToken } from '../auth/tokens.ts';

function fixture(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'daxe-schedule-'));
  const path = join(dir, 'daex.db');
  const handle = openDatabase(path);
  migrateDatabase(handle);
  t.after(() => {
    try { closeDatabase(handle); } catch { /* Windows 上应用可能已关闭同一连接。 */ }
    // SQLite/安全删除钩子在 Windows 上可能短暂占用临时目录，清理失败不影响断言。
    try { rmSync(dir, { recursive: true, force: true }); } catch { /* best effort */ }
  });
  let clock = Date.parse('2026-12-02T00:00:00.000Z');
  const now = () => new Date(clock);
  const at = () => now().toISOString();
  handle.sqlite.prepare('INSERT INTO teams (id, name, key, created_at, updated_at, version) VALUES (?, ?, ?, ?, ?, 1)')
    .run('team-a', '团队 A', 'TA', at(), at());
  handle.sqlite.prepare('INSERT INTO teams (id, name, key, created_at, updated_at, version) VALUES (?, ?, ?, ?, ?, 1)')
    .run('team-b', '团队 B', 'TB', at(), at());
  handle.sqlite.prepare('INSERT INTO projects (id, name, slug, created_at, updated_at, version) VALUES (?, ?, ?, ?, ?, 1)')
    .run('project-a', '项目 A', 'project-a', at(), at());
  handle.sqlite.prepare(
    'INSERT INTO agents (id, name, adapter_type, team_id, command, max_concurrent_runs, created_at, updated_at, version) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1)',
  ).run('agent-1', '调度 Agent', 'external', 'team-a', null, 5, at(), at());
  handle.sqlite.prepare('INSERT INTO project_teams (project_id, team_id, is_primary, created_at) VALUES (?, ?, 1, ?)')
    .run('project-a', 'team-a', at());
  for (const [id, teamId, state, updatedAt] of [
    ['issue-a', 'team-a', 'todo', '2026-12-01T00:00:00.000Z'],
    ['issue-b', 'team-a', 'done', '2026-12-01T01:00:00.000Z'],
    ['issue-c', 'team-b', 'todo', '2026-12-01T02:00:00.000Z'],
  ] as const) {
    handle.sqlite.prepare(
      `INSERT INTO issues (id, identifier, title, state, creator_type, creator_id, team_id, created_at, updated_at, version)
       VALUES (?, ?, ?, ?, 'user', 'u-1', ?, ?, ?, 1)`,
    ).run(id, id.toUpperCase(), id, state, teamId, updatedAt, updatedAt);
  }
  const deliveries: string[][] = [];
  const deliver = (_config: unknown, ids: string[]) => {
    deliveries.push([...ids]);
    return { delivered: [...ids], failed: [] };
  };
  return { handle, path, now, at, deliveries, deliver, advance: (ms: number) => { clock += ms; } };
}

test('TAN-11027：到期按频率同步、快照增量去重、暂停停止新轮次', (t) => {
  const f = fixture(t);
  const service = new ScheduleService(f.handle, { now: f.now, deliver: f.deliver });
  const config = service.upsert({ scope: 'team', refId: 'team-a', agentId: 'agent-1', frequencySeconds: 60, goal: '同步团队事项' });
  assert.equal(config.frequencySeconds, 60);
  assert.equal(service.list().length, 1);

  assert.equal(service.tick().processed, 0, '未到期不应同步');
  f.advance(61_000);
  const first = service.tick();
  assert.equal(first.processed, 1);
  assert.equal(first.runs[0]?.changed, 2, '只同步团队 A 的两条事项');
  assert.equal(first.runs[0]?.cursor, '2026-12-01T01:00:00.000Z');

  // 同一窗口重试：模拟上一轮已写运行记录但未推进 next_run_at 的崩溃场景。
  f.handle.sqlite.prepare("UPDATE schedule_configs SET next_run_at = '2026-12-02T00:01:00.000Z' WHERE scope = 'team' AND ref_id = 'team-a'").run();
  assert.equal(service.tick().skipped, 1);
  assert.equal(service.runs().length, 1);

  f.advance(61_000);
  const unchanged = service.tick();
  assert.equal(unchanged.processed, 1);
  assert.equal(unchanged.runs[0]?.changed, 0, '快照未变应跳过');

  // 变更一条事项后只处理这一条。
  f.handle.sqlite.prepare("UPDATE issues SET state = 'in_progress', version = 2, updated_at = ? WHERE id = 'issue-a'").run(f.at());
  f.advance(61_000);
  const changed = service.tick();
  assert.equal(changed.runs[0]?.changed, 1);

  service.pause('team', 'team-a', true);
  f.advance(120_000);
  assert.equal(service.tick().processed, 0, '暂停后不再启动新轮次');
  const manual = service.runNow('team', 'team-a');
  assert.equal(manual.state, 'succeeded', '显式立即运行不受自动暂停影响');
  assert.equal(manual.changed, 0);
});

test('TAN-11027：重启续跑、条件过滤与团队隔离', (t) => {
  const f = fixture(t);
  const first = new ScheduleService(f.handle, { now: f.now, deliver: f.deliver });
  first.upsert({
    scope: 'team', refId: 'team-a', agentId: 'agent-1', frequencySeconds: 60,
    conditions: { states: ['in_progress'] },
  });
  f.handle.sqlite.prepare("UPDATE issues SET state = 'in_progress' WHERE id = 'issue-a'").run();
  f.handle.sqlite.prepare(
    "UPDATE schedule_configs SET next_run_at = '2026-11-30T00:00:00.000Z' WHERE scope = 'team' AND ref_id = 'team-a'",
  ).run();
  const restarted = new ScheduleService(f.handle, { now: f.now, deliver: f.deliver });
  const result = restarted.tick();
  assert.equal(result.processed, 1, '重启后到期配置应恢复');
  assert.equal(result.runs[0]?.changed, 1, 'conditions.states 只同步符合条件的事项');
  assert.equal(restarted.get('team', 'team-b'), null, '团队之间配置隔离');

  const projectConfig = restarted.upsert({ scope: 'project', refId: 'project-a', agentId: 'agent-1', frequencySeconds: 60 });
  assert.equal(projectConfig.scope, 'project');
  assert.equal(restarted.list('project').length, 1);
});

test('TAN-11027：API 配置、暂停、立即运行与运行历史', async (t) => {
  const f = fixture(t);
  const app = buildApp({
    dbHandle: f.handle,
    env: {
      NODE_ENV: 'test', LOG_LEVEL: 'silent', AUTH_TOKEN: 'schedule-token', DAEX_DB_PATH: f.path,
      DAEX_RATE_LIMIT: 'off', ELECTRON_RUN_AS_NODE: '1',
    },
  });
  t.after(async () => app.close());
  f.handle.sqlite.prepare(
    'INSERT INTO memberships (team_id, user_id, role, created_at, updated_at) VALUES (?, ?, ?, ?, ?)',
  ).run('team-a', 'local-user', 'owner', f.at(), f.at());
  const headers = { 'x-daex-token': 'schedule-token', 'content-type': 'application/json' };

  const created = await app.inject({
    method: 'PUT', url: '/api/schedule/configs', headers,
    payload: {
      scope: 'team', refId: 'team-a', agentId: 'agent-1', frequencySeconds: 60, goal: '周期同步',
      conditions: { states: ['todo', 'in_review'] },
    },
  });
  assert.equal(created.statusCode, 200, created.body);
  assert.equal((created.json() as { refId: string }).refId, 'team-a');

  const paused = await app.inject({
    method: 'POST', url: '/api/schedule/pause', headers,
    payload: { scope: 'team', refId: 'team-a', paused: true },
  });
  assert.equal((paused.json() as { paused: boolean }).paused, true);

  const run = await app.inject({
    method: 'POST', url: '/api/schedule/run-now', headers,
    payload: { scope: 'team', refId: 'team-a' },
  });
  assert.equal(run.statusCode, 200, run.body);
  const runBody = run.json() as { state: string; delivered: number; detail: string };
  assert.equal(runBody.state, 'running', '服务端只登记待领任务，不能凭空创建 run');
  assert.equal(runBody.delivered, 0, 'Worker 未领取前不算交付');
  assert.match(runBody.detail, /待 Worker 领取/);
  assert.equal(
    (f.handle.sqlite.prepare('SELECT COUNT(*) AS n FROM runs WHERE agent_id = ?').get('agent-1') as { n: number }).n,
    0,
    'external run 必须由 Worker 领取入口创建',
  );
  const offer = f.handle.sqlite.prepare(
    "SELECT status FROM schedule_dispatches WHERE issue_id = 'issue-a' AND agent_id = 'agent-1'",
  ).get() as { status: string } | undefined;
  assert.equal(offer?.status, 'pending');

  // 真实 Worker 入口：领任务 → 心跳 → 回报；runId 只能从这里产生。
  const key = await app.inject({ method: 'POST', url: '/api/agents/agent-1/worker-key', headers, payload: {} });
  assert.equal(key.statusCode, 200, key.body);
  const workerHeaders = { authorization: `Bearer ${(key.json() as { token: string }).token}`, 'content-type': 'application/json' };
  const claim = await app.inject({ method: 'POST', url: '/api/agent-worker/claim', headers: workerHeaders, payload: {} });
  assert.equal(claim.statusCode, 200, claim.body);
  const task = (claim.json() as { task: { runId: string; issue: { id: string } } | null }).task;
  assert.ok(task, 'Worker 必须从真实入口领到调度登记的事项');
  assert.equal(task.issue.id, 'issue-a');
  assert.match(task.runId, /^external-/);

  const heartbeat = await app.inject({
    method: 'POST', url: '/api/agent-worker/heartbeat', headers: workerHeaders,
    payload: { runId: task.runId },
  });
  assert.equal(heartbeat.statusCode, 200, heartbeat.body);
  const report = await app.inject({
    method: 'POST', url: '/api/agent-worker/report', headers: workerHeaders,
    payload: { runId: task.runId, outcome: 'succeeded', summary: '调度任务已完成' },
  });
  assert.equal(report.statusCode, 200, report.body);
  assert.deepEqual(f.handle.sqlite.prepare('SELECT state FROM issues WHERE id = ?').get('issue-a'), { state: 'in_review' });

  const confirmed = await app.inject({
    method: 'POST', url: '/api/schedule/run-now', headers,
    payload: { scope: 'team', refId: 'team-a' },
  });
  assert.equal(confirmed.statusCode, 200, confirmed.body);
  const confirmedBody = confirmed.json() as { state: string; delivered: number; cursor: string };
  assert.equal(confirmedBody.state, 'succeeded');
  assert.equal(confirmedBody.delivered, 1, `收到 Worker 的 runId 后才计入交付：${confirmed.body}`);
  assert.ok(confirmedBody.cursor > (created.json() as { cursor: string }).cursor, '确认后才推进游标');
  const delivered = f.handle.sqlite.prepare("SELECT id FROM runs WHERE agent_id = ?").all('agent-1') as Array<{ id: string }>;
  assert.deepEqual(delivered.map((row) => row.id), [task.runId], '数据库运行记录与 Worker 真实领取一致');
  assert.deepEqual(f.handle.sqlite.prepare(
    "SELECT status, run_id AS runId FROM schedule_dispatches WHERE issue_id = 'issue-a' AND agent_id = 'agent-1'",
  ).get(), { status: 'confirmed', runId: task.runId });

  const history = await app.inject({ method: 'GET', url: '/api/schedule/runs', headers });
  assert.equal((history.json() as { items: unknown[] }).items.length, 1, '同一窗口复用运行记录');
});


test('TAN-11027 返修：交付失败不推进游标、不落快照，下一窗口重试且只交付一次', (t) => {
  const f = fixture(t);
  let attempts = 0;
  const schedule = new ScheduleService(f.handle, {
    now: f.now,
    deliver: (_config, ids) => {
      attempts += 1;
      return attempts === 1
        ? { delivered: [], failed: ids, detail: '调度 Agent 暂时不可用' }
        : { delivered: [...ids], failed: [] };
    },
  });
  const config = schedule.upsert({ scope: 'team', refId: 'team-a', agentId: 'agent-1', frequencySeconds: 60 });
  f.advance(61_000);
  assert.throws(() => schedule.tick(), /未确认交付/);
  const failed = schedule.runs()[0]!;
  assert.equal(failed.state, 'failed');
  assert.equal(failed.delivered, 0);
  assert.equal(schedule.get('team', 'team-a')?.cursor, config.cursor, '失败不推进游标');
  assert.equal(
    (f.handle.sqlite.prepare('SELECT COUNT(*) AS n FROM schedule_snapshots').get() as { n: number }).n,
    0,
    '失败不落快照，下一轮仍扫描同一批事项',
  );

  f.advance(61_000);
  const retried = schedule.tick();
  assert.equal(retried.processed, 1, '失败窗口允许同窗重试');
  assert.equal(retried.runs[0]?.delivered, 2);
  assert.equal(attempts, 2);
  assert.equal(schedule.runs().length, 2, '失败记录保留用于审计，但不会重复交付');
});

test('TAN-11027 返修：Worker 未领取确认前保持 running，不推进游标', (t) => {
  const f = fixture(t);
  let calls = 0;
  const schedule = new ScheduleService(f.handle, {
    now: f.now,
    deliver: (_config, ids) => {
      calls += 1;
      return calls === 1
        ? { delivered: [], failed: [], pending: [...ids], detail: '已登记，等待 Worker 领取' }
        : { delivered: [...ids], failed: [] };
    },
  });
  const config = schedule.upsert({ scope: 'team', refId: 'team-a', agentId: 'agent-1', frequencySeconds: 60 });
  f.advance(61_000);
  const first = schedule.tick();
  assert.equal(first.runs[0]?.state, 'running');
  assert.equal(first.runs[0]?.delivered, 0);
  assert.equal(schedule.get('team', 'team-a')?.cursor, config.cursor, '未确认不推进游标');
  assert.equal(
    (f.handle.sqlite.prepare('SELECT COUNT(*) AS n FROM schedule_snapshots').get() as { n: number }).n,
    0,
    '未确认不落快照',
  );
  assert.equal(schedule.runs().length, 1);

  f.advance(61_000);
  const second = schedule.tick();
  assert.equal(second.processed, 1);
  assert.equal(second.runs[0]?.state, 'succeeded');
  assert.equal(second.runs[0]?.delivered, 2);
  assert.equal(schedule.runs().length, 1, '同一窗口复用 running 记录，不重复建轮次');
  assert.ok(schedule.get('team', 'team-a')!.cursor > config.cursor, '确认后才推进游标');
});

test('TAN-11027 返修：两条事项分次确认，重启与重复轮询都不重复交付', (t) => {
  const f = fixture(t);
  const calls: string[][] = [];
  const deliver = (_config: unknown, ids: string[]) => {
    calls.push([...ids]);
    if (calls.length === 1) return { delivered: [], failed: [], pending: [...ids] };
    if (calls.length === 2) return { delivered: [ids[0]!], failed: [] };
    return { delivered: [...ids], failed: [] };
  };
  const first = new ScheduleService(f.handle, { now: f.now, deliver });
  const config = first.upsert({ scope: 'team', refId: 'team-a', agentId: 'agent-1', frequencySeconds: 60 });
  f.advance(61_000);
  assert.equal(first.tick().runs[0]?.delivered, 0);

  f.advance(61_000);
  const partial = first.tick();
  assert.equal(partial.runs[0]?.state, 'running');
  assert.equal(partial.runs[0]?.delivered, 1);
  assert.equal(first.get('team', 'team-a')?.cursor, config.cursor, '只确认一条时不推进游标');
  assert.equal(
    (f.handle.sqlite.prepare('SELECT COUNT(*) AS n FROM schedule_delivery_confirmations').get() as { n: number }).n,
    1,
    '部分确认必须按轮次持久化',
  );
  assert.deepEqual(calls[1], ['issue-a', 'issue-b']);

  // 模拟服务重启：确认结果从数据库恢复，已确认事项不再进入 deliver。
  const restarted = new ScheduleService(f.handle, { now: f.now, deliver });
  f.advance(61_000);
  const finished = restarted.tick();
  assert.equal(finished.runs[0]?.state, 'succeeded');
  assert.equal(finished.runs[0]?.delivered, 2);
  assert.deepEqual(calls[2], ['issue-b'], '重启后的后续轮询只处理剩余待领事项');
  assert.equal(restarted.runs().length, 1, '重复轮询复用同一调度轮次');
  assert.ok(restarted.get('team', 'team-a')!.cursor > config.cursor);
  assert.equal(
    (f.handle.sqlite.prepare('SELECT COUNT(*) AS n FROM schedule_snapshots').get() as { n: number }).n,
    2,
    '全部确认后才落快照',
  );
  const confirmations = f.handle.sqlite.prepare(
    'SELECT issue_id AS issueId, version FROM schedule_delivery_confirmations ORDER BY issue_id',
  ).all() as Array<{ issueId: string; version: number }>;
  assert.deepEqual(confirmations, [
    { issueId: 'issue-a', version: 1 },
    { issueId: 'issue-b', version: 1 },
  ]);

  f.advance(61_000);
  const duplicate = restarted.tick();
  assert.equal(duplicate.runs[0]?.delivered, 0, '已成功的窗口不会重复交付');
  assert.equal(calls.length, 3, '没有任何事项被重复投递');
});

test('TAN-11027 返修：HTTP 两条事项分次从 Worker 领取，重复轮询不重复交付', async (t) => {
  const f = fixture(t);
  f.handle.sqlite.prepare(
    `INSERT INTO issues (id, identifier, title, state, creator_type, creator_id, team_id, created_at, updated_at, version)
     VALUES (?, ?, ?, 'todo', 'user', 'u-1', ?, ?, ?, 1)`,
  ).run('issue-a2', 'ISSUE-A2', 'issue-a2', 'team-a', '2026-12-01T00:30:00.000Z', '2026-12-01T00:30:00.000Z');
  // 并发上限 1 时也不能拒绝登记第二条：Worker 会在第一条完成后再领取。
  f.handle.sqlite.prepare('UPDATE agents SET max_concurrent_runs = 1 WHERE id = ?').run('agent-1');
  f.handle.sqlite.prepare(
    'INSERT INTO memberships (team_id, user_id, role, created_at, updated_at) VALUES (?, ?, ?, ?, ?)',
  ).run('team-a', 'local-user', 'owner', f.at(), f.at());
  const app = buildApp({
    dbHandle: f.handle,
    env: {
      NODE_ENV: 'test', LOG_LEVEL: 'silent', AUTH_TOKEN: 'schedule-token', DAEX_DB_PATH: f.path,
      DAEX_RATE_LIMIT: 'off', ELECTRON_RUN_AS_NODE: '1',
    },
  });
  t.after(async () => app.close());
  const headers = { 'x-daex-token': 'schedule-token', 'content-type': 'application/json' };
  const runNow = () => app.inject({ method: 'POST', url: '/api/schedule/run-now', headers, payload: { scope: 'team', refId: 'team-a' } });
  const create = await app.inject({
    method: 'PUT', url: '/api/schedule/configs', headers,
    payload: {
      scope: 'team', refId: 'team-a', agentId: 'agent-1', frequencySeconds: 60,
      conditions: { states: ['todo', 'in_review'] },
    },
  });
  assert.equal(create.statusCode, 200, create.body);

  const first = await runNow();
  assert.equal(first.statusCode, 200, first.body);
  assert.deepEqual(
    [first.json() as { state: string; delivered: number }].map((row) => [row.state, row.delivered]),
    [['running', 0]],
  );

  const key = await app.inject({ method: 'POST', url: '/api/agents/agent-1/worker-key', headers, payload: {} });
  assert.equal(key.statusCode, 200, key.body);
  const workerHeaders = { authorization: `Bearer ${(key.json() as { token: string }).token}`, 'content-type': 'application/json' };
  const claim = async () => {
    const response = await app.inject({ method: 'POST', url: '/api/agent-worker/claim', headers: workerHeaders, payload: {} });
    assert.equal(response.statusCode, 200, response.body);
    return (response.json() as { task: { runId: string; issue: { id: string } } | null }).task;
  };
  const report = (runId: string) => app.inject({
    method: 'POST', url: '/api/agent-worker/report', headers: workerHeaders,
    payload: { runId, outcome: 'succeeded', summary: '分次领取完成' },
  });

  const taskA = await claim();
  assert.equal(taskA?.issue.id, 'issue-a');
  assert.equal((await report(taskA!.runId)).statusCode, 200);
  const partial = await runNow();
  assert.equal(partial.statusCode, 200, `部分确认后轮询不应 409：${partial.body}`);
  const partialBody = partial.json() as { state: string; delivered: number };
  assert.equal(partialBody.state, 'running');
  assert.equal(partialBody.delivered, 1, `已确认事项继续计入：${partial.body}`);
  assert.equal(
    (f.handle.sqlite.prepare('SELECT COUNT(*) AS n FROM schedule_delivery_confirmations').get() as { n: number }).n,
    1,
    `部分确认必须持久化：${partial.body}`,
  );
  const statuses = f.handle.sqlite.prepare(
    'SELECT issue_id AS issueId, status FROM schedule_dispatches ORDER BY issue_id',
  ).all() as Array<{ issueId: string; status: string }>;
  assert.deepEqual(statuses, [
    { issueId: 'issue-a', status: 'confirmed' },
    { issueId: 'issue-a2', status: 'pending' },
  ]);

  const taskB = await claim();
  assert.equal(taskB?.issue.id, 'issue-a2');
  assert.notEqual(taskB?.runId, taskA!.runId);
  assert.equal((await report(taskB!.runId)).statusCode, 200);
  const finished = await runNow();
  assert.equal(finished.statusCode, 200, finished.body);
  const finishedBody = finished.json() as { state: string; delivered: number; cursor: string };
  assert.equal(finishedBody.state, 'succeeded');
  assert.equal(finishedBody.delivered, 2, '全部确认后才完成');
  assert.equal(finishedBody.cursor > (create.json() as { cursor: string }).cursor, true);
  assert.equal(
    (f.handle.sqlite.prepare('SELECT COUNT(*) AS n FROM schedule_delivery_confirmations').get() as { n: number }).n,
    2,
  );
  assert.deepEqual(
    (f.handle.sqlite.prepare('SELECT worker_run_id AS runId FROM schedule_delivery_confirmations ORDER BY issue_id').all() as Array<{ runId: string }>).map((row) => row.runId),
    [taskA!.runId, taskB!.runId],
  );

  const duplicate = await runNow();
  assert.equal(duplicate.statusCode, 200, duplicate.body);
  assert.equal((duplicate.json() as { delivered: number }).delivered, 0, '成功后重复轮询不再交付');
  assert.equal(
    (f.handle.sqlite.prepare('SELECT COUNT(*) AS n FROM schedule_delivery_confirmations').get() as { n: number }).n,
    2,
    '已确认事项不会重复计入',
  );
});

test('TAN-11027 返修：确认后修改事项，新版必须由真实 Worker 重新交付', async (t) => {
  const f = fixture(t);
  f.handle.sqlite.prepare(
    `INSERT INTO issues (id, identifier, title, state, creator_type, creator_id, team_id, created_at, updated_at, version)
     VALUES (?, ?, ?, 'todo', 'user', 'u-1', ?, ?, ?, 1)`,
  ).run('issue-a2', 'ISSUE-A2', 'issue-a2', 'team-a', '2026-12-01T00:30:00.000Z', '2026-12-01T00:30:00.000Z');
  f.handle.sqlite.prepare(
    'INSERT INTO memberships (team_id, user_id, role, created_at, updated_at) VALUES (?, ?, ?, ?, ?)',
  ).run('team-a', 'local-user', 'owner', f.at(), f.at());
  const app = buildApp({
    dbHandle: f.handle,
    env: {
      NODE_ENV: 'test', LOG_LEVEL: 'silent', AUTH_TOKEN: 'schedule-token', DAEX_DB_PATH: f.path,
      DAEX_RATE_LIMIT: 'off', ELECTRON_RUN_AS_NODE: '1',
    },
  });
  t.after(async () => app.close());
  const headers = { 'x-daex-token': 'schedule-token', 'content-type': 'application/json' };
  const runNow = () => app.inject({ method: 'POST', url: '/api/schedule/run-now', headers, payload: { scope: 'team', refId: 'team-a' } });
  const create = await app.inject({
    method: 'PUT', url: '/api/schedule/configs', headers,
    payload: {
      scope: 'team', refId: 'team-a', agentId: 'agent-1', frequencySeconds: 60,
      conditions: { states: ['todo', 'in_review'] },
    },
  });
  assert.equal(create.statusCode, 200, create.body);

  assert.equal((await runNow()).statusCode, 200);
  const key = await app.inject({ method: 'POST', url: '/api/agents/agent-1/worker-key', headers, payload: {} });
  assert.equal(key.statusCode, 200, key.body);
  const workerHeaders = { authorization: `Bearer ${(key.json() as { token: string }).token}`, 'content-type': 'application/json' };
  const claim = async () => {
    const response = await app.inject({ method: 'POST', url: '/api/agent-worker/claim', headers: workerHeaders, payload: {} });
    assert.equal(response.statusCode, 200, response.body);
    return (response.json() as { task: { runId: string; issue: { id: string } } | null }).task;
  };
  const report = (runId: string) => app.inject({
    method: 'POST', url: '/api/agent-worker/report', headers: workerHeaders,
    payload: { runId, outcome: 'succeeded', summary: '旧版完成' },
  });

  // A 的旧版先由 Worker 领取并回报，确认留在轮次中。
  const oldA = await claim();
  assert.equal(oldA?.issue.id, 'issue-a');
  assert.equal((await report(oldA!.runId)).statusCode, 200);
  const partial = await runNow();
  assert.equal((partial.json() as { state: string; delivered: number }).state, 'running');
  assert.equal((partial.json() as { delivered: number }).delivered, 1);

  // A 确认后被修改：旧版确认不能再代表新版已交付。
  f.handle.sqlite.prepare("UPDATE issues SET title = ?, version = 2, updated_at = ? WHERE id = ?")
    .run('确认后修改的 A', '2026-12-02T01:00:00.000Z', 'issue-a');
  const afterEdit = await runNow();
  assert.equal(afterEdit.statusCode, 200, afterEdit.body);
  const afterEditBody = afterEdit.json() as { state: string; delivered: number };
  assert.equal(afterEditBody.state, 'running', '新版 A 与 B 都还待领取');
  assert.equal(afterEditBody.delivered, 0, '旧版确认不能计入新版交付');
  const offers = f.handle.sqlite.prepare(
    "SELECT issue_id AS issueId, status FROM schedule_dispatches ORDER BY issue_id",
  ).all() as Array<{ issueId: string; status: string }>;
  assert.deepEqual(offers, [
    { issueId: 'issue-a', status: 'pending' },
    { issueId: 'issue-a2', status: 'pending' },
  ]);

  const claimed = [await claim(), await claim()];
  const tasks = new Map(claimed.map((task) => [task!.issue.id, task!.runId]));
  assert.deepEqual([...tasks.keys()].sort(), ['issue-a', 'issue-a2'], '新版 A 与 B 都必须能真实领取');
  assert.notEqual(tasks.get('issue-a'), oldA!.runId, '新版 A 必须使用新的 Worker runId');
  for (const runId of tasks.values()) {
    assert.equal((await report(runId)).statusCode, 200);
  }

  const finished = await runNow();
  const finishedBody = finished.json() as { state: string; delivered: number; cursor: string };
  assert.equal(finished.statusCode, 200, finished.body);
  assert.equal(finishedBody.state, 'succeeded');
  assert.equal(finishedBody.delivered, 2);
  assert.ok(finishedBody.cursor > (create.json() as { cursor: string }).cursor);

  const confirmations = f.handle.sqlite.prepare(
    `SELECT issue_id AS issueId, version, worker_run_id AS workerRunId
       FROM schedule_delivery_confirmations ORDER BY issue_id, version`,
  ).all() as Array<{ issueId: string; version: number; workerRunId: string }>;
  const aConfirmations = confirmations.filter((row) => row.issueId === 'issue-a');
  assert.ok(aConfirmations.length >= 2, 'A 的旧版与新版必须分别留下确认');
  assert.ok(aConfirmations.some((row) => row.workerRunId === oldA!.runId), '旧版确认保留');
  assert.ok(aConfirmations.some((row) => row.workerRunId === tasks.get('issue-a') && row.version > 1),
    '新版 A 的确认对应真实的新 runId 与更高版本');
  assert.ok(confirmations.some((row) => row.issueId === 'issue-a2' && row.workerRunId === tasks.get('issue-a2')),
    'B 的确认仍对应自己的 runId');
  assert.equal(
    (f.handle.sqlite.prepare('SELECT COUNT(*) AS n FROM schedule_snapshots').get() as { n: number }).n,
    2,
    '只落实际交付过的版本快照',
  );

  const duplicate = await runNow();
  assert.equal((duplicate.json() as { delivered: number }).delivered, 0, '成功后不重复交付新版 A');
});

test('TAN-11027 返修：领取后确认前编辑，旧 run 不确认新版，新 run 交付 v2', async (t) => {
  const f = fixture(t);
  f.handle.sqlite.prepare(
    'INSERT INTO memberships (team_id, user_id, role, created_at, updated_at) VALUES (?, ?, ?, ?, ?)',
  ).run('team-a', 'local-user', 'owner', f.at(), f.at());
  // 预先指派给同一 Agent，避免登记时的自动指派改变版本，让 v1→v2 的归属清晰。
  f.handle.sqlite.prepare("UPDATE issues SET assignee_type = 'agent', assignee_id = 'agent-1' WHERE id = 'issue-a'")
    .run();
  const app = buildApp({
    dbHandle: f.handle,
    env: {
      NODE_ENV: 'test', LOG_LEVEL: 'silent', AUTH_TOKEN: 'schedule-token', DAEX_DB_PATH: f.path,
      DAEX_RATE_LIMIT: 'off', ELECTRON_RUN_AS_NODE: '1',
    },
  });
  t.after(async () => app.close());
  const headers = { 'x-daex-token': 'schedule-token', 'content-type': 'application/json' };
  const runNow = () => app.inject({
    method: 'POST', url: '/api/schedule/run-now', headers, payload: { scope: 'team', refId: 'team-a' },
  });
  const create = await app.inject({
    method: 'PUT', url: '/api/schedule/configs', headers,
    payload: {
      scope: 'team', refId: 'team-a', agentId: 'agent-1', frequencySeconds: 60,
      conditions: { states: ['todo', 'in_review'] },
    },
  });
  assert.equal(create.statusCode, 200, create.body);
  assert.equal((await runNow()).statusCode, 200);
  const key = await app.inject({ method: 'POST', url: '/api/agents/agent-1/worker-key', headers, payload: {} });
  assert.equal(key.statusCode, 200, key.body);
  const workerHeaders = {
    authorization: `Bearer ${(key.json() as { token: string }).token}`,
    'content-type': 'application/json',
  };
  const claim = async () => {
    const response = await app.inject({
      method: 'POST', url: '/api/agent-worker/claim', headers: workerHeaders, payload: {},
    });
    assert.equal(response.statusCode, 200, response.body);
    return (response.json() as { task: { runId: string; issue: { id: string; version: number } } | null }).task;
  };
  const claimRow = () => f.handle.sqlite.prepare(
    `SELECT status, run_id AS runId, claimed_version AS claimedVersion, claimed_hash AS claimedHash
       FROM schedule_dispatches WHERE issue_id = ?`,
  ).get('issue-a') as {
    status: string; runId: string | null; claimedVersion: number | null; claimedHash: string | null;
  };

  const v1 = await claim();
  assert.equal(v1?.issue.id, 'issue-a');
  assert.equal(v1?.issue.version, 1, 'Worker 收到的是领取时的 v1');
  const bound = claimRow();
  assert.equal(bound.status, 'claimed');
  assert.equal(bound.runId, v1!.runId);
  assert.equal(bound.claimedVersion, 1, '领取事务绑定 v1');
  assert.ok(bound.claimedHash, '领取事务绑定内容指纹');

  // 旧 run 尚未回报，用户先把事项改成 v2。
  f.handle.sqlite.prepare("UPDATE issues SET title = ?, version = 2, updated_at = ? WHERE id = ?")
    .run('领取后修改的 A', '2026-12-02T01:00:00.000Z', 'issue-a');
  const stale = await runNow();
  assert.equal(stale.statusCode, 200, stale.body);
  const staleBody = stale.json() as { state: string; delivered: number };
  assert.equal(staleBody.state, 'running', '旧 run 不能确认新版');
  assert.equal(staleBody.delivered, 0, 'v2 未被错误计入交付');
  assert.equal(
    (f.handle.sqlite.prepare(
      "SELECT COUNT(*) AS n FROM schedule_delivery_confirmations WHERE issue_id = 'issue-a'",
    ).get() as { n: number }).n,
    0, 'v2 没有确认记录',
  );
  assert.equal(
    (f.handle.sqlite.prepare(
      "SELECT COUNT(*) AS n FROM schedule_snapshots WHERE scope = 'team' AND ref_id = 'team-a' AND item_key = 'issue-a'",
    ).get() as { n: number }).n,
    0, 'v2 未落快照',
  );
  assert.equal(
    (f.handle.sqlite.prepare('SELECT status FROM runs WHERE id = ?').get(v1!.runId) as { status: string }).status,
    'failed', '旧 run 被作废',
  );
  const reopened = claimRow();
  assert.equal(reopened.status, 'pending', '变化的版本保留重投资格');
  assert.equal(reopened.runId, null);

  // 同一 Worker 路径重新领取，必须收到 v2 并绑定新的版本指纹。
  const v2 = await claim();
  assert.equal(v2?.issue.id, 'issue-a');
  assert.notEqual(v2?.runId, v1!.runId, '新版使用新的 Worker run');
  assert.equal(v2?.issue.version, 2, '新 run 收到 v2');
  const rebound = claimRow();
  assert.equal(rebound.status, 'claimed');
  assert.equal(rebound.runId, v2!.runId);
  assert.equal(rebound.claimedVersion, 2);
  assert.notEqual(rebound.claimedHash, bound.claimedHash, '新版指纹不同于领取时的 v1');

  const finished = await runNow();
  assert.equal(finished.statusCode, 200, finished.body);
  const finishedBody = finished.json() as { state: string; delivered: number };
  assert.equal(finishedBody.state, 'succeeded');
  assert.equal(finishedBody.delivered, 1);
  assert.deepEqual(
    f.handle.sqlite.prepare(
      `SELECT version, worker_run_id AS workerRunId FROM schedule_delivery_confirmations
        WHERE issue_id = 'issue-a' ORDER BY version`,
    ).all() as Array<{ version: number; workerRunId: string }>,
    [{ version: 2, workerRunId: v2!.runId }],
    'v2 的确认归属真实的新 run',
  );
  assert.equal(
    (f.handle.sqlite.prepare(
      "SELECT COUNT(*) AS n FROM schedule_snapshots WHERE scope = 'team' AND ref_id = 'team-a' AND item_key = 'issue-a'",
    ).get() as { n: number }).n,
    1, '只落实际交付过的 v2 快照',
  );
  assert.equal((await runNow()).json().delivered, 0, '成功后不重复交付');
});

test('TAN-11027 返修：领取与回报之间用户编辑，且回报早于轮询，旧 run 不得确认新版', async (t) => {
  const f = fixture(t);
  f.handle.sqlite.prepare(
    'INSERT INTO memberships (team_id, user_id, role, created_at, updated_at) VALUES (?, ?, ?, ?, ?)',
  ).run('team-a', 'local-user', 'owner', f.at(), f.at());
  f.handle.sqlite.prepare("UPDATE issues SET assignee_type = 'agent', assignee_id = 'agent-1' WHERE id = 'issue-a'")
    .run();
  const app = buildApp({
    dbHandle: f.handle,
    env: {
      NODE_ENV: 'test', LOG_LEVEL: 'silent', AUTH_TOKEN: 'schedule-token', DAEX_DB_PATH: f.path,
      DAEX_RATE_LIMIT: 'off', ELECTRON_RUN_AS_NODE: '1',
    },
  });
  t.after(async () => app.close());
  const headers = { 'x-daex-token': 'schedule-token', 'content-type': 'application/json' };
  const runNow = () => app.inject({
    method: 'POST', url: '/api/schedule/run-now', headers, payload: { scope: 'team', refId: 'team-a' },
  });
  const create = await app.inject({
    method: 'PUT', url: '/api/schedule/configs', headers,
    payload: {
      scope: 'team', refId: 'team-a', agentId: 'agent-1', frequencySeconds: 60,
      conditions: { states: ['todo', 'in_review'] },
    },
  });
  assert.equal(create.statusCode, 200, create.body);
  assert.equal((await runNow()).statusCode, 200);
  const key = await app.inject({ method: 'POST', url: '/api/agents/agent-1/worker-key', headers, payload: {} });
  assert.equal(key.statusCode, 200, key.body);
  const workerHeaders = {
    authorization: `Bearer ${(key.json() as { token: string }).token}`,
    'content-type': 'application/json',
  };
  const claim = async () => {
    const response = await app.inject({
      method: 'POST', url: '/api/agent-worker/claim', headers: workerHeaders, payload: {},
    });
    assert.equal(response.statusCode, 200, response.body);
    return (response.json() as { task: { runId: string; issue: { id: string; version: number } } | null }).task;
  };
  const report = (runId: string) => app.inject({
    method: 'POST', url: '/api/agent-worker/report', headers: workerHeaders,
    payload: { runId, outcome: 'succeeded', summary: '旧版完成' },
  });

  const v1 = await claim();
  assert.equal(v1?.issue.id, 'issue-a');
  assert.equal(v1?.issue.version, 1);
  // 用户编辑发生在 Worker 回报之前；回执仍应是领取时的 v1。
  f.handle.sqlite.prepare("UPDATE issues SET title = ?, version = 2, updated_at = ? WHERE id = ?")
    .run('回报前被用户修改的 A', '2026-12-02T01:00:00.000Z', 'issue-a');
  const reported = await report(v1!.runId);
  assert.equal(reported.statusCode, 200, reported.body);

  const done = f.handle.sqlite.prepare(
    "SELECT payload FROM run_events WHERE run_id = ? AND seq = 2 AND type = 'done'",
  ).get(v1!.runId) as { payload: string };
  const donePayload = JSON.parse(done.payload) as {
    stale: boolean; claimVersion: number; producedVersion: number | null;
  };
  assert.equal(donePayload.claimVersion, 1, '回报携带不可变领取回执');
  assert.equal(donePayload.stale, true, '回报时已不在领取版本上');
  assert.equal(donePayload.producedVersion, null, '用户编辑不得记为该 run 产生的状态推进');
  const afterReport = f.handle.sqlite.prepare('SELECT state, version FROM issues WHERE id = ?')
    .get('issue-a') as { state: string; version: number };
  assert.deepEqual(afterReport, { state: 'todo', version: 2 }, '旧 run 不推进用户编辑后的状态');

  // 调度器在回报之后才轮询：旧 run 不得确认 v2。
  const stale = await runNow();
  assert.equal(stale.statusCode, 200, stale.body);
  assert.equal((stale.json() as { delivered: number }).delivered, 0);
  assert.equal(
    (f.handle.sqlite.prepare("SELECT COUNT(*) AS n FROM schedule_delivery_confirmations WHERE issue_id = 'issue-a'").get() as { n: number }).n,
    0, 'v2 无确认记录',
  );
  assert.equal(
    (f.handle.sqlite.prepare("SELECT COUNT(*) AS n FROM schedule_snapshots WHERE scope = 'team' AND ref_id = 'team-a' AND item_key = 'issue-a'").get() as { n: number }).n,
    0, 'v2 无快照',
  );
  assert.equal(
    (f.handle.sqlite.prepare("SELECT status FROM schedule_dispatches WHERE issue_id = 'issue-a'").get() as { status: string }).status,
    'pending', 'v2 保留重投资格',
  );

  const v2 = await claim();
  assert.equal(v2?.issue.id, 'issue-a');
  assert.notEqual(v2?.runId, v1!.runId);
  assert.equal(v2?.issue.version, 2, '新 run 收到用户编辑后的 v2');
  const finished = await runNow();
  assert.equal(finished.statusCode, 200, finished.body);
  assert.equal((finished.json() as { state: string; delivered: number }).state, 'succeeded');
  assert.equal((finished.json() as { delivered: number }).delivered, 1);
  assert.deepEqual(
    f.handle.sqlite.prepare(
      "SELECT version, worker_run_id AS workerRunId FROM schedule_delivery_confirmations WHERE issue_id = 'issue-a'",
    ).all() as Array<{ version: number; workerRunId: string }>,
    [{ version: 2, workerRunId: v2!.runId }],
    '只有新 run 能确认 v2',
  );
});

test('TAN-11027 返修：双团队 HTTP 授权与范围限制', async (t) => {
  const f = fixture(t);
  const secret = 'schedule-auth-secret-0123456789-abcdef';
  const now = f.at();
  for (const id of ['u-a', 'u-b']) {
    f.handle.sqlite.prepare(
      "INSERT INTO users (id, email, name, password_hash, created_at, updated_at) VALUES (?, ?, ?, 'x', ?, ?)",
    ).run(id, `${id}@example.com`, id, now, now);
    f.handle.sqlite.prepare(
      'INSERT INTO sessions (id, user_id, refresh_hash, created_at, last_seen_at, expires_at) VALUES (?, ?, ?, ?, ?, ?)',
    ).run(`s-${id}`, id, `h-${id}`, now, now, '2030-01-01T00:00:00.000Z');
  }
  f.handle.sqlite.prepare('INSERT INTO memberships (team_id, user_id, role, created_at, updated_at) VALUES (?, ?, ?, ?, ?)')
    .run('team-a', 'u-a', 'owner', now, now);
  f.handle.sqlite.prepare('INSERT INTO memberships (team_id, user_id, role, created_at, updated_at) VALUES (?, ?, ?, ?, ?)')
    .run('team-b', 'u-b', 'owner', now, now);
  f.handle.sqlite.prepare(
    'INSERT INTO agents (id, name, adapter_type, team_id, command, created_at, updated_at, version) VALUES (?, ?, ?, ?, ?, ?, ?, 1)',
  ).run('agent-b', 'B 调度', 'external', 'team-b', null, now, now);

  const app = buildApp({
    dbHandle: f.handle,
    env: {
      NODE_ENV: 'test', LOG_LEVEL: 'silent', AUTH_TOKEN: 'schedule-token',
      DAEX_DB_PATH: f.path, DAEX_AUTH_SECRET: secret, DAEX_RATE_LIMIT: 'off',
    },
  });
  t.after(async () => app.close());
  const admin = { 'x-daex-token': 'schedule-token', 'content-type': 'application/json' };
  const aHeaders = {
    'x-daex-token': 'schedule-token',
    authorization: `Bearer ${signToken({ userId: 'u-a', sessionId: 's-u-a', type: 'access', ttlSeconds: 3600 }, secret)}`,
    'content-type': 'application/json',
    'x-daex-team': 'team-a',
  };
  const bHeaders = {
    'x-daex-token': 'schedule-token',
    authorization: `Bearer ${signToken({ userId: 'u-b', sessionId: 's-u-b', type: 'access', ttlSeconds: 3600 }, secret)}`,
    'content-type': 'application/json',
    'x-daex-team': 'team-b',
  };

  const configA = await app.inject({
    method: 'PUT', url: '/api/schedule/configs', headers: admin,
    payload: { scope: 'team', refId: 'team-a', agentId: 'agent-1', frequencySeconds: 60 },
  });
  assert.equal(configA.statusCode, 200, configA.body);
  const configB = await app.inject({
    method: 'PUT', url: '/api/schedule/configs', headers: admin,
    payload: { scope: 'team', refId: 'team-b', agentId: 'agent-b', frequencySeconds: 60 },
  });
  assert.equal(configB.statusCode, 200, configB.body);

  const crossWrite = await app.inject({
    method: 'PUT', url: '/api/schedule/configs', headers: aHeaders,
    payload: { scope: 'team', refId: 'team-b', agentId: 'agent-b', frequencySeconds: 60 },
  });
  assert.ok(crossWrite.statusCode >= 400, '不能给其他团队写调度配置');
  const wrongAgent = await app.inject({
    method: 'PUT', url: '/api/schedule/configs', headers: admin,
    payload: { scope: 'team', refId: 'team-a', agentId: 'agent-b', frequencySeconds: 60 },
  });
  assert.ok(wrongAgent.statusCode >= 400, '调度 Agent 必须归属目标团队');

  const listA = await app.inject({ method: 'GET', url: '/api/schedule/configs', headers: aHeaders });
  assert.equal(listA.statusCode, 200, listA.body);
  assert.deepEqual((listA.json() as { items: Array<{ refId: string }> }).items.map((item) => item.refId), ['team-a']);
  const listB = await app.inject({ method: 'GET', url: '/api/schedule/configs', headers: bHeaders });
  assert.deepEqual((listB.json() as { items: Array<{ refId: string }> }).items.map((item) => item.refId), ['team-b']);

  const crossPause = await app.inject({
    method: 'POST', url: '/api/schedule/pause', headers: aHeaders,
    payload: { scope: 'team', refId: 'team-b', paused: true },
  });
  assert.ok(crossPause.statusCode >= 400, '不能暂停其他团队');
  f.handle.sqlite.prepare("UPDATE schedule_configs SET next_run_at = '2026-11-30T00:00:00.000Z'").run();
  const tickA = await app.inject({ method: 'POST', url: '/api/schedule/tick', headers: aHeaders, payload: {} });
  assert.equal(tickA.statusCode, 200, tickA.body);
  assert.equal((tickA.json() as { processed: number }).processed, 1, '全局 tick 只处理授权团队');
  const historyB = await app.inject({ method: 'GET', url: '/api/schedule/runs?scope=team&refId=team-b', headers: aHeaders });
  assert.ok(historyB.statusCode >= 400, '不能查看其他团队同步历史');
  const historyA = await app.inject({ method: 'GET', url: '/api/schedule/runs', headers: aHeaders });
  assert.equal(historyA.statusCode, 200, historyA.body);
  assert.ok((historyA.json() as { items: Array<{ refId: string }> }).items.every((item) => item.refId === 'team-a'));
});
