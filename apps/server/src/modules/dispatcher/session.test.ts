import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { closeDatabase, openDatabase, type DbHandle } from '../../db/client.ts';
import { migrateDatabase } from '../../db/migrate.ts';
import { AgentConnectionService } from '../agent-connections/service.ts';
import { WorkerAccessService, type WorkerRegistrationView } from '../agent-worker/service.ts';
import { RunService } from '../runs/service.ts';
import { DispatcherService } from './service.ts';
import { DispatchSessionService, type IssueSessionView } from './session.ts';

/**
 * TAN-11078 验收：标签/能力/设备/ACL/优先级选择、双抢唯一、重复回执幂等、
 * 断线/重启恢复、撤销拒绝与审核前不结束。
 *
 * 全部使用真实 SQLite、真实 DispatcherService / WorkerAccessService / AgentConnectionService；
 * 执行器是确定性的本地 fake（桥接 run 本就不在服务端执行）。设备 token 为运行时随机占位值。
 */
const TEAM = 'team-e05';
const clock = () => ({ now: Date.parse('2026-04-01T00:00:00.000Z') });
type Clock = ReturnType<typeof clock>;

interface Harness {
  dir: string;
  handle: DbHandle;
  time: Clock;
  dispatcher: DispatcherService;
  access: WorkerAccessService;
  sessions: DispatchSessionService;
  connections: AgentConnectionService;
}

function setup(t: TestContext): Harness {
  const dir = mkdtempSync(join(tmpdir(), 'daex-e05-'));
  const handle = openDatabase(join(dir, 'test.db'));
  migrateDatabase(handle);
  handle.sqlite
    .prepare("INSERT INTO teams (id, name, key) VALUES (?, 'E05', 'E05')")
    .run(TEAM);
  const time = clock();
  const runService = new RunService(handle, {
    executor: async () => ({ exitCode: 0, stdout: 'ok' }),
    runsDir: join(dir, 'runs'),
    defaultTimeoutMs: 5_000,
    now: () => new Date(time.now),
  });
  const dispatcher = new DispatcherService(handle, {
    runService,
    config: { leaseMs: 2_000, leaseExpireMs: 10_000, maxAttempts: 2, backoffBaseMs: 0 },
    now: () => new Date(time.now),
  });
  const access = new WorkerAccessService({
    db: () => handle,
    now: () => new Date(time.now),
    authenticateDevice: (token) => {
      const row = handle.sqlite.prepare(
        'SELECT id, team_id AS teamId, status, revoked_at AS revokedAt FROM devices WHERE token_hash = ?',
      ).get(token) as { id: string; teamId: string | null; status: string; revokedAt: string | null } | undefined;
      return row ?? null;
    },
  });
  const connections = new AgentConnectionService(handle, { now: () => new Date(time.now) });
  const sessions = new DispatchSessionService({
    handle, dispatcher, access, connections, now: () => new Date(time.now),
  });
  t.after(() => closeDatabase(handle));
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
  return { dir, handle, time, dispatcher, access, sessions, connections };
}

/** 占位设备：只存 token 哈希，测试不读取任何真实凭据。 */
function addDevice(handle: DbHandle, name: string): { id: string; token: string } {
  const id = `dev-${randomBytes(8).toString('hex')}`;
  // 测试只持有随机占位 token 哈希，不接触真实设备凭据。
  const tokenHash = `placeholder-hash-${randomBytes(16).toString('hex')}`;
  handle.sqlite.prepare(
    `INSERT INTO devices (id, name, public_key, fingerprint, token_hash, status, paired_at, created_at)
     VALUES (?, ?, 'placeholder-public-key', ?, ?, 'offline', ?, ?)`,
  ).run(id, name, `fp-${randomBytes(16).toString('hex')}`, tokenHash,
    new Date().toISOString(), new Date().toISOString());
  return { id, token: tokenHash };
}

function addAgent(
  handle: DbHandle,
  id: string,
  options: { mode?: 'off' | 'assigned' | 'labeled' | 'all'; labels?: string[]; platformId?: string } = {},
): void {
  handle.sqlite.prepare(
    `INSERT INTO agents (id, name, adapter_type, platform_id, scope, command, enabled, health,
                         auto_process_mode, auto_process_labels, max_concurrent_runs, team_id, created_at, updated_at)
     VALUES (?, ?, 'external', ?, 'remote', NULL, 1, 'connected', ?, ?, 1, ?, ?, ?)`,
  ).run(
    id, id, options.platformId ?? 'doubao', options.mode ?? 'all',
    JSON.stringify(options.labels ?? []), TEAM,
    '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z',
  );
}

function addIssue(handle: DbHandle, id: string, priority: string, labelId?: string): void {
  const now = '2026-01-01T00:00:00.000Z';
  handle.sqlite.prepare(
    `INSERT INTO issues (id, identifier, title, description, state, priority, team_id,
                         creator_type, creator_id, created_at, updated_at, version)
     VALUES (?, ?, ?, ?, 'todo', ?, ?, 'user', 'u1', ?, ?, 1)`,
  ).run(id, `E05-${id}`, `issue ${id}`, `描述 ${id}`, priority, TEAM, now, now);
  if (labelId) {
    handle.sqlite.prepare(
      'INSERT OR IGNORE INTO labels (id, name, color, team_id) VALUES (?, ?, ?, ?)',
    ).run(labelId, labelId, '#000000', TEAM);
    handle.sqlite.prepare('INSERT OR IGNORE INTO issue_labels (issue_id, label_id) VALUES (?, ?)')
      .run(id, labelId);
  }
}

function register(
  access: WorkerAccessService,
  agentId: string,
  device: { id: string; token: string },
  capabilities: string[] = ['dispatcher', 'mcp'],
  dirs: string[] = ['/work/a'],
): WorkerRegistrationView {
  return access.register({
    agentId, teamId: TEAM, deviceId: device.id, deviceToken: device.token,
    accountRef: `acct-${randomBytes(8).toString('hex')}`, allowedDirs: dirs, capabilities,
  });
}

function claim(sessions: DispatchSessionService, agentId: string, deviceId: string, cwd = '/work/a', sessionKey?: string) {
  return sessions.claim({ agentId, teamId: TEAM, deviceId, cwd, ...(sessionKey ? { sessionKey } : {}) });
}

function errorCode(error: unknown): string {
  const details = (error as { details?: { kind?: string }; code?: string }).details;
  return String(details?.kind ?? (error as { code?: string }).code ?? '');
}

function sessionFor(handle: DbHandle, runId: string): IssueSessionView {
  const row = handle.sqlite.prepare('SELECT * FROM dispatch_issue_sessions WHERE run_id = ?')
    .get(runId) as Record<string, unknown>;
  assert.ok(row, `缺少 run=${runId} 的会话绑定`);
  const selection = JSON.parse(String(row['selection'])) as Record<string, unknown>;
  return {
    id: String(row['id']), issueId: String(row['issue_id']), runId: String(row['run_id']),
    agentId: String(row['agent_id']), teamId: String(row['team_id']),
    connectionId: (row['connection_id'] as string | null) ?? null,
    sessionKey: String(row['session_key']), deviceId: String(row['device_id']),
    registrationId: (row['registration_id'] as string | null) ?? null,
    accountRef: String(row['account_ref']), platformId: String(row['platform_id']),
    priority: String(row['priority']), claimSource: String(row['claim_source']), selection,
    status: String(row['status']) as IssueSessionView['status'],
    claimVersion: (row['claim_version'] as number | null) ?? null,
    claimHash: (row['claim_hash'] as string | null) ?? null,
    outcome: (row['outcome'] as string | null) ?? null,
    result: (row['result'] as string | null) ?? null,
    leaseUntil: (row['lease_until'] as string | null) ?? null,
    recoveredFrom: (row['recovered_from'] as string | null) ?? null,
    createdAt: String(row['created_at']), updatedAt: String(row['updated_at']),
    finishedAt: (row['finished_at'] as string | null) ?? null,
    version: Number(row['version']),
  };
}

test('E05-1 按标签/能力/优先级选择：labeled Agent 只领命中标签的最高优先级事项', (t) => {
  const h = setup(t);
  addAgent(h.handle, 'agent-l', { mode: 'labeled', labels: ['label-lang'] });
  addAgent(h.handle, 'agent-all', { mode: 'all' });
  addIssue(h.handle, 'issue-low', 'medium', 'label-lang');
  addIssue(h.handle, 'issue-urgent', 'urgent', 'label-lang');
  addIssue(h.handle, 'issue-other', 'urgent', 'label-other');
  const deviceL = addDevice(h.handle, 'device-l');
  register(h.access, 'agent-l', deviceL);

  const first = claim(h.sessions, 'agent-l', deviceL.id);
  assert.ok(first, 'labeled Agent 应领到事项');
  assert.equal(first.session.issueId, 'issue-urgent', '同等标签内按优先级优先');
  assert.equal(first.session.selection.priority, 'urgent');
  assert.deepEqual(first.session.selection.labels, [{ id: 'label-lang', name: 'label-lang' }]);
  assert.deepEqual(first.session.selection.capability, { adapterType: 'external', connection: 'bridge' });
  assert.equal(first.session.deviceId, deviceL.id, '设备 ID 应写入绑定');
  assert.ok(first.session.connectionId, '应保存 C01 会话连接绑定');
  assert.ok(first.task.issue.acceptance.supported === false, '验收条件仍如实声明不支持');

  const deviceAll = addDevice(h.handle, 'device-all');
  register(h.access, 'agent-all', deviceAll);
  const second = claim(h.sessions, 'agent-all', deviceAll.id);
  assert.ok(second);
  assert.equal(second.session.issueId, 'issue-other', '另一个 Agent 领到剩余事项');
  assert.equal(h.sessions.list({ teamId: TEAM }).length, 2, 'issue-run-session 绑定逐条落库');
});

test('E05-2 设备/ACL 门禁：未注册设备、越权目录与未授权能力都被拒绝', (t) => {
  const h = setup(t);
  addAgent(h.handle, 'agent-a');
  addAgent(h.handle, 'agent-c');
  addIssue(h.handle, 'issue-acl', 'high');
  const deviceA = addDevice(h.handle, 'device-a');
  const deviceB = addDevice(h.handle, 'device-b');
  const deviceC = addDevice(h.handle, 'device-c');
  register(h.access, 'agent-a', deviceA, ['dispatcher', 'mcp'], ['/work/a']);
  register(h.access, 'agent-c', deviceC, ['mcp'], ['/work/c']);

  assert.throws(() => claim(h.sessions, 'agent-a', deviceB.id), (error: unknown) =>
    errorCode(error) === 'device-not-registered');
  assert.throws(() => claim(h.sessions, 'agent-a', deviceA.id, '/work/other'), (error: unknown) =>
    errorCode(error) === 'directory-not-allowed');
  assert.throws(() => claim(h.sessions, 'agent-c', deviceC.id, '/work/c'), (error: unknown) =>
    errorCode(error) === 'capability-not-granted');
  assert.equal(h.sessions.list({ teamId: TEAM }).length, 0, '门禁拒绝不应留下会话');
  assert.ok(claim(h.sessions, 'agent-a', deviceA.id), '授权设备/目录/能力后应能领取');
});

test('E05-3 两个 Agent 同抢：同库双连接只有一人拿到任务', async (t) => {
  const h = setup(t);
  addAgent(h.handle, 'agent-a');
  addAgent(h.handle, 'agent-b');
  addIssue(h.handle, 'issue-race', 'urgent');
  const deviceA = addDevice(h.handle, 'dev-race-a');
  const deviceB = addDevice(h.handle, 'dev-race-b');
  register(h.access, 'agent-a', deviceA);
  register(h.access, 'agent-b', deviceB);

  // 同一 SQLite 文件上两个独立连接，各自跑完整认领事务（真实写锁竞争，非单进程 mock）。
  const h2 = openDatabase(h.handle.path);
  h2.sqlite.pragma('busy_timeout = 5000');
  try {
    const runService2 = new RunService(h2, { executor: async () => ({ exitCode: 0, stdout: 'ok' }) });
    const dispatcher2 = new DispatcherService(h2, { runService: runService2 });
    const access2 = new WorkerAccessService({
      db: () => h2,
      authenticateDevice: (token) => {
        const row = h2.sqlite.prepare('SELECT id FROM devices WHERE token_hash = ?').get(token) as { id: string } | undefined;
        return row ? { id: row.id, teamId: TEAM } : null;
      },
    });
    const sessions2 = new DispatchSessionService({ handle: h2, dispatcher: dispatcher2, access: access2 });

    const results = await Promise.allSettled([
      Promise.resolve().then(() => claim(h.sessions, 'agent-a', deviceA.id)),
      Promise.resolve().then(() => claim(sessions2, 'agent-b', deviceB.id)),
    ]);
    const tasks = results.map((result) => result.status === 'fulfilled' ? result.value : null);
    assert.equal(tasks.filter(Boolean).length, 1, '只能有一个 Agent 抢到任务');
    const runs = h.handle.sqlite.prepare('SELECT COUNT(*) AS n FROM runs WHERE issue_id = ?')
      .get('issue-race') as { n: number };
    assert.equal(runs.n, 1, '只允许产生一条 run');
    const active = h.handle.sqlite.prepare(
      "SELECT COUNT(*) AS n FROM dispatch_issue_sessions WHERE issue_id = ? AND status IN ('running','recovering')",
    ).get('issue-race') as { n: number };
    assert.equal(active.n, 1, '只允许一个活跃会话');
  } finally {
    closeDatabase(h2);
  }
});

test('E05-4 重复回执幂等：相同结果不重复写评论与会话版本，不同结果被拒绝', (t) => {
  const h = setup(t);
  addAgent(h.handle, 'agent-a');
  addIssue(h.handle, 'issue-report', 'high');
  const device = addDevice(h.handle, 'dev-report');
  register(h.access, 'agent-a', device);
  const claimed = claim(h.sessions, 'agent-a', device.id)!;
  const runId = claimed.task.runId;

  const first = h.sessions.report({ agentId: 'agent-a', teamId: TEAM, deviceId: device.id, runId,
    outcome: 'succeeded', summary: '完成实现与测试' });
  assert.equal(first.duplicate, false);
  assert.equal(first.session.status, 'completed');
  assert.equal(first.session.result, '完成实现与测试', '结果写入 issue-run-session 绑定');
  const stateBefore = (h.handle.sqlite.prepare('SELECT state FROM issues WHERE id = ?').get('issue-report') as { state: string }).state;
  const version = sessionFor(h.handle, runId).version;

  const again = h.sessions.report({ agentId: 'agent-a', teamId: TEAM, deviceId: device.id, runId,
    outcome: 'succeeded', summary: '重复回执含不同文案' });
  assert.equal(again.duplicate, true, '重复回执应被识别');
  assert.equal(sessionFor(h.handle, runId).version, version, '重复回执不改变会话版本');
  assert.equal(sessionFor(h.handle, runId).result, '完成实现与测试', '重复回执不覆盖首次结果');
  const comments = h.handle.sqlite.prepare(
    "SELECT COUNT(*) AS n FROM comments WHERE issue_id = ? AND author_id = 'agent-a'",
  ).get('issue-report') as { n: number };
  assert.equal(comments.n, 1, '重复回执不重复写评论');
  assert.throws(() => h.sessions.report({ agentId: 'agent-a', teamId: TEAM, deviceId: device.id, runId,
    outcome: 'failed', summary: '覆盖尝试' }), (error: unknown) => (error as { code?: string }).code === 'CONFLICT');
  const stateAfter = (h.handle.sqlite.prepare('SELECT state FROM issues WHERE id = ?').get('issue-report') as { state: string }).state;
  assert.equal(stateAfter, stateBefore, '重复回执不改变事项状态');
});

test('E05-5 断线/租约过期与重启：会话恢复后另一台授权设备可重领', (t) => {
  const h = setup(t);
  addAgent(h.handle, 'agent-a');
  addAgent(h.handle, 'agent-b');
  addIssue(h.handle, 'issue-recover', 'high');
  const deviceA = addDevice(h.handle, 'dev-recover-a');
  const deviceB = addDevice(h.handle, 'dev-recover-b');
  register(h.access, 'agent-a', deviceA);
  register(h.access, 'agent-b', deviceB);
  const claimed = claim(h.sessions, 'agent-a', deviceA.id)!;
  const runId = claimed.task.runId;

  // 断线：注册离线、租约过期、run 因进程崩溃而不再活跃。
  h.access.markOffline(h.access.list(TEAM).find((row) => row.agentId === 'agent-a')!.id);
  h.handle.sqlite.prepare("UPDATE runs SET status = 'failed' WHERE id = ?").run(runId);
  h.handle.sqlite.prepare("UPDATE dispatch_jobs SET lease_until = ? WHERE issue_id = ?")
    .run(new Date(h.time.now - 60_000).toISOString(), 'issue-recover');

  // 重启：用同一数据库重建服务，recover() 必须幂等。
  const runService = new RunService(h.handle, { executor: async () => ({ exitCode: 0, stdout: 'ok' }) });
  const dispatcher = new DispatcherService(h.handle, {
    runService,
    config: { leaseMs: 2_000, leaseExpireMs: 10_000, maxAttempts: 2, backoffBaseMs: 0 },
    now: () => new Date(h.time.now),
  });
  const restarted = new DispatchSessionService({ handle: h.handle, dispatcher, access: h.access, now: () => new Date(h.time.now) });
  const result = restarted.recover();
  assert.ok(result.recovered >= 1, '过期会话应被恢复');
  assert.equal(sessionFor(h.handle, runId).status, 'recovering', '旧会话进入可恢复态');
  assert.equal(
    (h.handle.sqlite.prepare('SELECT state FROM dispatch_jobs WHERE issue_id = ?').get('issue-recover') as { state: string }).state,
    'queued', 'job 回到队列，允许另一台设备重领',
  );
  assert.deepEqual(restarted.recover(), { recovered: 0, released: 0, rebuilt: 0 }, '重复恢复应保持幂等');

  const next = claim(restarted, 'agent-b', deviceB.id);
  assert.ok(next, '另一台授权设备应能重新认领');
  assert.notEqual(next.task.runId, runId);
  assert.equal(
    (h.handle.sqlite.prepare(
      "SELECT COUNT(*) AS n FROM dispatch_issue_sessions WHERE issue_id = ? AND status IN ('running','recovering')",
    ).get('issue-recover') as { n: number }).n, 1,
  );
});

test('E05-6 撤销后拒绝新任务与回报，但历史回执仍可读；活跃会话被释放', (t) => {
  const h = setup(t);
  addAgent(h.handle, 'agent-a');
  addAgent(h.handle, 'agent-b');
  addIssue(h.handle, 'issue-revoke', 'high');
  addIssue(h.handle, 'issue-revoke-active', 'urgent');
  const deviceA = addDevice(h.handle, 'dev-revoke-a');
  const deviceB = addDevice(h.handle, 'dev-revoke-b');
  const regA = register(h.access, 'agent-a', deviceA);
  register(h.access, 'agent-b', deviceB);

  const done = claim(h.sessions, 'agent-a', deviceA.id)!;
  h.sessions.report({ agentId: 'agent-a', teamId: TEAM, deviceId: deviceA.id, runId: done.task.runId,
    outcome: 'succeeded', summary: '已完成' });
  const active = claim(h.sessions, 'agent-a', deviceA.id)!;

  h.access.revoke(regA.id, 'test-admin');
  const released = h.sessions.revoke(regA.id);
  assert.equal(released, 1, '撤销应释放活跃会话');
  assert.equal(sessionFor(h.handle, active.task.runId).status, 'revoked');
  assert.throws(() => claim(h.sessions, 'agent-a', deviceA.id), (error: unknown) =>
    errorCode(error) === 'worker-revoked');
  assert.throws(() => h.sessions.report({ agentId: 'agent-a', teamId: TEAM, deviceId: deviceA.id,
    runId: done.task.runId, outcome: 'succeeded', summary: '撤销后补报' }), (error: unknown) =>
    errorCode(error) === 'worker-revoked');

  const history = h.access.history({ id: 'agent-a', teamId: TEAM });
  assert.ok(history.some((event) => event.runId === done.task.runId && event.kind === 'task_completed'), '已完成回执不因撤销消失');
  const reassigned = claim(h.sessions, 'agent-b', deviceB.id)!;
  assert.ok(reassigned, '撤销后另一台授权设备可接手');
});

test('E05-7 审核通过前不自动结束事项：回报成功只进审核态', (t) => {
  const h = setup(t);
  addAgent(h.handle, 'agent-a');
  addIssue(h.handle, 'issue-review', 'high');
  const device = addDevice(h.handle, 'dev-review');
  register(h.access, 'agent-a', device);
  const claimed = claim(h.sessions, 'agent-a', device.id)!;
  h.sessions.report({ agentId: 'agent-a', teamId: TEAM, deviceId: device.id, runId: claimed.task.runId,
    outcome: 'succeeded', summary: '等待人工审核' });

  const state = (h.handle.sqlite.prepare('SELECT state FROM issues WHERE id = ?').get('issue-review') as { state: string }).state;
  assert.equal(state, 'in_review', '成功回报只推进到团队审核态');
  assert.notEqual(state, 'done', '审核通过前不能自动结束事项');
  h.sessions.recover();
  assert.equal(
    (h.handle.sqlite.prepare('SELECT state FROM issues WHERE id = ?').get('issue-review') as { state: string }).state,
    'in_review', '恢复流程不得把审核态改成终态',
  );
  h.handle.sqlite.prepare("UPDATE issues SET state = 'done' WHERE id = ?").run('issue-review');
  h.sessions.recover();
  assert.equal(
    (h.handle.sqlite.prepare('SELECT state FROM issues WHERE id = ?').get('issue-review') as { state: string }).state,
    'done', '人工审批后的终态不再被自动改写',
  );
});
