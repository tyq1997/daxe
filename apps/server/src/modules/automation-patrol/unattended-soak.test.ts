import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';
import { acpActivity, TURN_IDLE_MS } from '@daex/adapters';
import { closeDatabase, openDatabase } from '../../db/client.ts';
import { migrateDatabase } from '../../db/migrate.ts';
import { assertAssignee, AssigneeError } from '../issues/assignee.ts';
import { IssueService } from '../issues/service.ts';
import { AgentStatusService } from '../agents/status.ts';
import { DEFAULT_EXECUTION_LIMITS, evaluateExecution, executionLimitsFor } from './activity.ts';
import { Settings, type Task } from './contracts.ts';
import type { PatrolExecution } from './execution.ts';
import { extractQuotaResetAt, LineHealthRegistry, type LineKey } from './line-health.ts';
import { classifyFailure } from './recovery.ts';
import { PatrolService } from './service.ts';
import { taskSummary } from './task-view.ts';
import { fixtureMetrics } from './capacity-fixture.test-support.ts';

/**
 * TAN-11193：8 小时无人值守故障注入回归。
 *
 * 覆盖初始化超时、子进程卡死、网络中断、额度耗尽、服务重启五类故障；
 * 每类都断言轮巡能自行恢复或落到明确的人工状态，且并发租约不泄漏。
 */

const git = (cwd: string, ...args: string[]) =>
  execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
const commit = (cwd: string, text: string) => git(cwd, '-c', 'user.name=Test', '-c', 'user.email=test@example.test',
  'commit', '-m', text);
const at = (now: Date, offsetMs = 0) => new Date(now.getTime() - offsetMs).toISOString();
const minutes = (value: number) => value * 60_000;

type TurnInput = Parameters<PatrolExecution['turn']>[0];
type TurnResult = Awaited<ReturnType<PatrolExecution['turn']>>;
type WorkOutcome = { fail?: unknown; sessionId?: string; output?: string; commit?: boolean };
type WorkBehavior = (input: TurnInput, call: number) => WorkOutcome | Promise<WorkOutcome>;

const line = (overrides: Partial<LineKey> = {}): LineKey => ({
  teamId: 'team', agentId: 'worker', provider: 'deepseek-official', account: 'acct-1',
  model: 'deepseek-v4-1-flash', ...overrides,
});

test('统一进展探针：正文/新工具才续期；长编译窗口有界放宽，心跳与重复回执不算进展', () => {
  let clock = 1_000;
  const activity = acpActivity(30 * 60_000, () => clock);
  assert.equal(activity.observe({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '开始' } }), 'text');
  assert.equal(activity.observe({ sessionUpdate: 'tool_call', toolCallId: 'tool-1', status: 'in_progress' }), 'tool');
  clock += 20 * 60_000;
  assert.equal(activity.stale(), false);
  // 同一 toolCallId 的重复回执不续期。
  assert.equal(activity.observe({ sessionUpdate: 'tool_call_update', toolCallId: 'tool-1', status: 'in_progress' }), undefined);
  clock += 10 * 60_000;
  assert.equal(activity.stale(), true);
  assert.equal(activity.observe({ sessionUpdate: 'tool_call', toolCallId: 'tool-2' }), 'tool');
  assert.equal(activity.stale(), false);

  const now = new Date('2026-12-17T12:00:00.000Z');
  const trace = {
    acceptedAt: at(now, 60 * 60_000),
    firstResponseAt: at(now, 59 * 60_000),
    lastProgressAt: at(now, 30 * 60_000),
  };
  assert.equal(evaluateExecution(trace, now, DEFAULT_EXECUTION_LIMITS).stalled, true, '普通事项 25 分钟静默应判卡死');
  const buildLimits = executionLimitsFor(DEFAULT_EXECUTION_LIMITS, 'TAN-1 构建产物并跑全量测试');
  assert.equal(buildLimits.progressSilenceMs, 45 * 60_000);
  assert.equal(evaluateExecution(trace, now, buildLimits).stalled, false, '真实长编译不能被普通静默窗口误杀');
  const tooLong = { ...trace, lastProgressAt: at(now, 50 * 60_000) };
  assert.equal(evaluateExecution(tooLong, now, buildLimits).stalled, true, '长编译窗口仍然有界');
  const hard = { acceptedAt: at(now, 181 * 60_000), lastProgressAt: at(now, 1_000) };
  assert.equal(evaluateExecution(hard, now, buildLimits).kind, 'hard-timeout');

  // ACP 适配器的空闲看门狗失败要归因到执行卡死，不能退化成 unknown 白耗返修次数。
  assert.equal(classifyFailure(new Error('WorkBuddy 连续 90 分钟未收到有效输出或工具进展，请核实原会话')).code, 'execution-stalled');
  assert.equal(classifyFailure(new Error('Antigravity 连续 90 分钟未收到有效输出或工具进展，请核实原会话')).code, 'execution-stalled');
  assert.equal(TURN_IDLE_MS, 90 * 60_000);
});

test('额度线路：已知重置时间或次日兜底后可再探测，网络抖动只做短冷却', () => {
  let now = new Date('2026-12-17T22:00:00.000Z');
  const registry = new LineHealthRegistry({ now: () => now });
  const target = line();
  const resetAt = new Date(now.getTime() + 2 * 60 * 60_000).toISOString();
  const health = registry.recordFailure(target, new Error(`insufficient_quota：免费额度已用尽，重置时间：${resetAt}`))!;
  assert.equal(health.fault, 'quota-exhausted');
  assert.equal(health.state, 'cooling');
  assert.equal(health.resetAt, resetAt);
  assert.equal(health.until, resetAt, '有明确重置时间时冷却窗口应对齐重置时间');
  assert.equal(registry.availability(target).available, false);
  assert.equal(registry.availability(target).manual, undefined, '重置时间未到不转人工');
  now = new Date(now.getTime() + 60 * 60_000);
  assert.equal(registry.availability(target).available, false);
  now = new Date(now.getTime() + 60 * 60_000 + 1);
  assert.equal(registry.availability(target).available, true, '重置时间到点后应允许真实恢复探测');
  assert.equal(registry.list().length, 0, '恢复后不保留旧额度记录');

  // 上游只给相对时长时也能换算，避免“次日恢复”永远等不到。
  const relative = extractQuotaResetAt(new Error('免费额度已用尽，额度将在 3 小时后重置'), now);
  assert.equal(Date.parse(relative!) - now.getTime(), 3 * 60 * 60_000);

  // 普通网络抖动：15 秒短冷却，不写 resetAt，不触发换线路口径。
  const network = line({ model: 'network-model' });
  const jitter = registry.recordFailure(network, new Error('fetch failed: ECONNRESET'))!;
  assert.equal(jitter.fault, 'network-transient');
  assert.equal(jitter.resetAt, undefined);
  assert.equal(jitter.retryAfterMs, 15_000);
  assert.equal(classifyFailure(new Error('fetch failed: ECONNRESET')).code, 'network-transient');
  now = new Date(now.getTime() + 15_000);
  assert.equal(registry.availability(network).available, true);
});

test('状态与可指派同口径：设备离线双方都拒绝，运行会话可越过瞬时离线回写负责人', async () => {
  const root = mkdtempSync(join(tmpdir(), 'daxe-soak-status-'));
  const db = openDatabase(join(root, 'status.db'));
  try {
    migrateDatabase(db);
    db.sqlite.prepare("INSERT INTO teams (id,name,key) VALUES ('team','离线口径','OFF')").run();
    db.sqlite.prepare(`INSERT INTO devices (id,name,public_key,fingerprint,token_hash,status,owner_id,team_id,paired_at,created_at)
      VALUES ('dev-1','设备','pk','fp','th','offline','owner','team',?,?)`).run(new Date().toISOString(), new Date().toISOString());
    db.sqlite.prepare(`INSERT INTO agents (id,name,adapter_type,team_id,enabled,device_id,status,health,last_heartbeat_at)
      VALUES ('agent-dev','设备智能体','codex','team',1,'dev-1','online','connected',?)`).run(new Date().toISOString());
    db.sqlite.prepare(`INSERT INTO agents (id,name,adapter_type,team_id,enabled,scope,status,health,command,last_heartbeat_at)
      VALUES ('agent-local','本机 DSH','dsh','team',1,'local','offline','connected',?,?)`)
      .run(join(root, 'missing-dsh'), new Date().toISOString());

    // 设备没有有效租约：状态接口显示离线，指派同样拒绝。
    assert.equal(new AgentStatusService(db).get('agent-dev').status, 'offline');
    assert.throws(
      () => assertAssignee(db, { assigneeType: 'agent', assigneeId: 'agent-dev' }),
      (error: unknown) => error instanceof AssigneeError && error.reason === 'offline',
    );
    // 轮巡已确认会话接收时允许写回负责人，存在性/启用校验仍然生效。
    assert.doesNotThrow(() => assertAssignee(db, { assigneeType: 'agent', assigneeId: 'agent-dev' }, undefined,
      { allowOffline: true }));

    // 租约过期仍算离线；续上有效租约后状态与指派同时恢复。
    db.sqlite.prepare(`INSERT INTO device_leases (device_id,connection_id,state,expires_at,created_at,updated_at)
      VALUES ('dev-1','conn-1','connected',?,?,?)`).run(new Date(Date.now() - 1_000).toISOString(),
      new Date().toISOString(), new Date().toISOString());
    assert.equal(new AgentStatusService(db).get('agent-dev').status, 'offline');
    db.sqlite.prepare('UPDATE device_leases SET expires_at=? WHERE device_id=?')
      .run(new Date(Date.now() + 60_000).toISOString(), 'dev-1');
    assert.equal(new AgentStatusService(db).get('agent-dev').status, 'idle');
    assert.doesNotThrow(() => assertAssignee(db, { assigneeType: 'agent', assigneeId: 'agent-dev' }));

    // 本机 CLI 缺失：普通指派拒绝；会话已运行的内部回写可越过离线探测。
    assert.throws(
      () => assertAssignee(db, { assigneeType: 'agent', assigneeId: 'agent-local' }, new AgentStatusService(db, { checkLocalCli: true })),
      (error: unknown) => error instanceof AssigneeError && error.reason === 'offline',
    );
    assert.doesNotThrow(() => assertAssignee(db, { assigneeType: 'agent', assigneeId: 'agent-local' },
      new AgentStatusService(db, { checkLocalCli: true }), { allowOffline: true }));
  } finally {
    closeDatabase(db);
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

type Fixture = Awaited<ReturnType<typeof fixture>>;

async function fixture(options: {
  titles?: string[];
  models?: string[];
  locked?: boolean;
  deviceLimit?: number;
} = {}) {
  const root = mkdtempSync(join(tmpdir(), 'daxe-soak-'));
  const repo = join(root, 'repo');
  const remote = join(root, 'remote.git');
  git(root, 'init', '--bare', remote);
  git(root, 'init', '--initial-branch=dev', repo);
  writeFileSync(join(repo, 'README.md'), 'soak baseline');
  git(repo, 'add', 'README.md');
  commit(repo, 'base');
  git(repo, 'remote', 'add', 'origin', remote);
  git(repo, 'push', 'origin', 'dev');
  const base = git(repo, 'rev-parse', 'HEAD');
  const db = openDatabase(join(root, 'data', 'soak.db'));
  migrateDatabase(db);
  db.sqlite.prepare("INSERT INTO teams (id,name,key) VALUES ('team','无人值守','SOAK')").run();
  db.sqlite.prepare("INSERT INTO projects (id,name,slug,team_id) VALUES ('project','无人值守','soak','team')").run();
  for (const id of ['dispatcher', 'worker']) {
    db.sqlite.prepare("INSERT INTO agents (id,name,adapter_type,team_id,enabled) VALUES (?,?,'external','team',1)").run(id, id);
  }
  const issues = new IssueService(db);
  const created = (options.titles?.length ? options.titles : ['长跑事项']).map((title, index) =>
    issues.create({ teamId: 'team', title: `${title}${options.titles && options.titles.length > 1 ? ` ${index + 1}` : ''}`,
      projectId: 'project', state: 'todo' }));

  let now = new Date('2026-12-17T12:00:00.000Z');
  let busy = false;
  let behavior: WorkBehavior = async () => ({});
  let workCalls = 0;
  let reviewCalls = 0;
  let verifications = 0;
  let activeTurns = 0;
  let maxActiveTurns = 0;
  const turns: Array<{ mode: string; issue: string; session?: string; model?: string }> = [];
  const execution: Pick<PatrolExecution, 'agent' | 'models' | 'list' | 'turn' | 'archive' | 'sessionBusy'> = {
    agent: (id) => ['dispatcher', 'worker'].includes(id) ? {
      id, name: id, adapterType: 'external', adapterConfig: '{}', command: null, args: '[]',
      cwd: null, deviceId: null, teamId: 'team', env: '{}', enabled: 1, modelRef: null,
    } : undefined,
    models: async () => ({ models: (options.models ?? ['flash']).map((id) => ({ id, label: id, efforts: [] })) }),
    list: async () => [],
    sessionBusy: async () => busy,
    archive: async () => undefined,
    turn: async (input): Promise<TurnResult> => {
      turns.push({ mode: input.mode, issue: input.issue.id, ...(input.session?.id ? { session: input.session.id } : {}),
        ...(input.runner.model ? { model: input.runner.model } : {}) });
      const sessionFor = (id: string) => ({ id, agentId: input.runner.agentId, directory: input.directory });
      if (input.mode === 'review') {
        reviewCalls += 1;
        const match = /"head":"([a-f0-9]+)","base":"([a-f0-9]+)"/.exec(input.prompt)!;
        return {
          session: input.session ?? sessionFor('review-' + reviewCalls), runner: input.runner,
          output: JSON.stringify({ head: match[1], base: match[2], verdict: 'pass', summary: '无人值守恢复复审通过' }),
        };
      }
      if (input.mode === 'plan') {
        return { session: input.session ?? sessionFor('plan-1'), runner: input.runner,
          output: JSON.stringify({ model: (options.models ?? ['flash'])[0], effort: null }) };
      }
      if (input.mode !== 'work' && input.mode !== 'escalate') {
        return { session: input.session ?? sessionFor('session-resolve'), runner: input.runner, output: '已处理。' };
      }
      const call = ++workCalls;
      activeTurns += 1;
      maxActiveTurns = Math.max(maxActiveTurns, activeTurns);
      try {
        const outcome = await behavior(input, call);
        const session = input.session ?? sessionFor(outcome.sessionId ?? `session-${call}`);
        if (!input.session) input.onSession(session, input.runner);
        if (outcome.fail) throw outcome.fail;
        input.onStarted(input.runner);
        if (outcome.commit !== false) {
          writeFileSync(join(input.directory, `soak-${call}.txt`), `delivery ${call}`);
          git(input.directory, 'add', '.');
          commit(input.directory, `soak delivery ${call}`);
        }
        return { session, runner: input.runner, output: outcome.output ?? `已完成第 ${call} 轮` };
      } finally {
        activeTurns -= 1;
      }
    },
  };

  const makeService = () => new PatrolService({
    metrics: fixtureMetrics, db, env: {}, issues: () => issues, eligible: () => true,
    authorizeOwner: () => undefined, workspace: () => root, now: () => now, random: () => 0,
    execution, verifyMerge: async () => { verifications += 1; },
  });
  let service = makeService();
  const models = options.models ?? ['flash'];
  const settings = Settings.parse({
    enabled: true, dispatch: { agentId: 'dispatcher' },
    executor: options.locked
      ? { agentId: 'worker', model: models[0] }
      : { agents: [{ agentId: 'worker', models, permission: 'danger-full-access' }] },
    reviewer: null, escalation: null, projects: ['project'],
    repositories: [{ projectId: 'project', address: repo }], syncLinear: false,
    ...(options.deviceLimit === undefined ? {} : { capacity: { automatic: false, devices: { local: options.deviceLimit } } }),
  });
  service.save('team', 'owner', settings);

  const waitIdle = async (ids = created.map((issue) => issue.id)) => {
    const deadline = Date.now() + 45_000;
    while (ids.some((id) => service.isProcessing(id)) && Date.now() < deadline) await delay(20);
    assert.equal(ids.some((id) => service.isProcessing(id)), false, '等待轮巡回合结束超时');
  };
  const tick = async () => { await service.tick('team', true); await waitIdle(); };
  const advance = (ms: number) => { now = new Date(now.getTime() + ms); };
  const leases = () => db.sqlite.prepare('SELECT COUNT(*) AS count FROM patrol_capacity_leases').get() as { count: number };
  const close = async () => {
    await service.close();
    closeDatabase(db);
    rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  };
  const restart = async () => {
    await service.close();
    service = makeService();
    return service;
  };
  return {
    root, repo, remote, base, db, issues, created, settings,
    get service() { return service; },
    get now() { return now; },
    get workCalls() { return workCalls; },
    get reviewCalls() { return reviewCalls; },
    get verifications() { return verifications; },
    get maxActiveTurns() { return maxActiveTurns; },
    get turns() { return turns; },
    get busy() { return busy; },
    setBusy: (value: boolean) => { busy = value; },
    setBehavior: (next: WorkBehavior) => { behavior = next; },
    tick, advance, leases, restart, close,
  };
}

function insertTask(f: Fixture, issueId: string, patch: Partial<Task>) {
  const issue = f.issues.get(issueId);
  const task: Task = {
    issueId, identifier: issue.identifier, title: issue.title,
    projectId: 'project', projectName: '无人值守', phase: 'working', repairs: 0,
    repository: f.repo, base: f.base,
    session: { agentId: 'worker', id: 'original-session', directory: f.repo },
    runner: { agentId: 'worker', model: 'flash', permission: 'danger-full-access' },
    activity: { agentName: 'worker', runner: { agentId: 'worker', model: 'flash', permission: 'danger-full-access' },
      startedAt: at(f.now, minutes(5)), sessionId: 'original-session' },
    attemptedAt: at(f.now, minutes(5)),
    trace: { acceptedAt: at(f.now, minutes(5)), firstResponseAt: at(f.now, minutes(4)),
      lastProgressAt: at(f.now, minutes(3)), lastActivityAt: at(f.now, minutes(1)) },
    ...patch,
  };
  f.db.sqlite.prepare('INSERT OR REPLACE INTO automation_patrol_tasks(issue_id,team_id,project_id,phase,data) VALUES (?,?,?,?,?)')
    .run(issueId, 'team', 'project', task.phase, JSON.stringify(task));
}

test('故障注入 1：初始化超时按网络瞬断退避，原会话续跑且释放并发租约', { timeout: 90_000 }, async () => {
  const f = await fixture({ locked: true });
  try {
    f.setBehavior(async (_input, call) => call === 1
      ? { fail: new Error('DSH 会话初始化超时（initialize，等待 90 秒）') }
      : {});
    await f.tick();
    let task = f.service.task('team', f.created[0]!.id)!;
    assert.equal(task.phase, 'blocked');
    assert.equal(task.recovery?.code, 'network-transient');
    assert.ok(task.recovery?.nextRetryAt, '初始化超时应进入自动退避而不是人工阻塞');
    assert.equal(f.workCalls, 1);
    assert.equal(f.leases().count, 0, '失败回合不能留下并发租约');

    f.advance(minutes(2));
    await f.tick();
    task = f.service.task('team', f.created[0]!.id)!;
    assert.equal(task.phase, 'done', JSON.stringify({ blocker: task.blocker, recovery: task.recovery,
      turns: f.turns, logs: f.service.logs('team').slice(-12) }));
    assert.equal(f.workCalls, 2);
    assert.equal(f.turns.find(({ mode }) => mode === 'work')?.session, undefined);
    assert.equal(f.turns.filter(({ mode }) => mode === 'work')[1]?.session, 'session-1',
      '恢复应续接超时前已建立的会话，而不是新开第二条');
    assert.equal(f.verifications, 1);
    assert.equal(f.leases().count, 0);
  } finally { await f.close(); }
});

test('故障注入 2：只有心跳的子进程判卡死，确认停止后按退避续跑原会话', { timeout: 90_000 }, async () => {
  const f = await fixture();
  try {
    const issueId = f.created[0]!.id;
    f.setBusy(true);
    insertTask(f, issueId, { trace: {
      acceptedAt: at(f.now, minutes(40)), firstResponseAt: at(f.now, minutes(39)),
      lastProgressAt: at(f.now, minutes(35)), heartbeatAt: at(f.now, 0), lastActivityAt: at(f.now, 0),
    } });
    await f.tick();
    let task = f.service.task('team', issueId)!;
    assert.equal(task.phase, 'working');
    assert.equal(task.trace?.stall?.kind, 'no-progress');
    assert.ok(task.trace?.stopRequestedAt);
    assert.equal(f.workCalls, 0, '确认停止前不能开第二会话');

    f.setBusy(false);
    await f.tick();
    task = f.service.task('team', issueId)!;
    assert.equal(task.phase, 'blocked');
    assert.equal(task.recovery?.code, 'execution-stalled');
    assert.ok(task.trace?.stopConfirmedAt);
    assert.equal(f.leases().count, 0);

    f.advance(minutes(1));
    await f.tick();
    task = f.service.task('team', issueId)!;
    assert.equal(task.phase, 'done');
    assert.equal(f.workCalls, 1);
    assert.equal(f.turns.find(({ mode }) => mode === 'work')?.session, 'original-session');
    assert.ok(f.service.logs('team').some(({ action }) => action === '疑似执行卡死'));
    assert.ok(f.service.logs('team').some(({ action }) => action === '原会话已确认停止'));
    assert.equal(f.leases().count, 0);
  } finally { await f.close(); }
});

test('故障注入 3：网络中断走自动退避，不误切备用线路、不泄漏租约', { timeout: 90_000 }, async () => {
  const f = await fixture({ models: ['model-a', 'model-b'] });
  try {
    f.setBehavior(async (_input, call) => call === 1
      ? { fail: new Error('fetch failed: ECONNRESET remote end hung up') }
      : {});
    await f.tick();
    let task = f.service.task('team', f.created[0]!.id)!;
    assert.equal(task.phase, 'blocked', JSON.stringify({ blocker: task.blocker, logs: f.service.logs('team').slice(-8) }));
    assert.equal(task.recovery?.code, 'network-transient',
      JSON.stringify({ blocker: task.blocker, logs: f.service.logs('team').slice(-8) }));
    assert.ok(task.recovery?.nextRetryAt);
    assert.equal(f.workCalls, 1);
    assert.ok(!f.service.logs('team').some(({ action }) => action === '切换授权线路'),
      '普通网络抖动不是线路故障，不能触发换线路');
    assert.equal(f.leases().count, 0);

    f.advance(minutes(1));
    await f.tick();
    task = f.service.task('team', f.created[0]!.id)!;
    assert.equal(task.phase, 'done');
    assert.equal(f.workCalls, 2);
    const workTurns = f.turns.filter(({ mode }) => mode === 'work');
    assert.equal(workTurns[1]?.model, workTurns[0]?.model, '网络恢复后仍走原线路');
    assert.equal(workTurns[1]?.session, 'session-1');
    assert.equal(f.leases().count, 0);
  } finally { await f.close(); }
});

test('故障注入 4：额度耗尽先阻塞，重置时间到点后自动恢复而无需人工点重试', { timeout: 90_000 }, async () => {
  const f = await fixture({ locked: true });
  try {
    const resetAt = new Date(f.now.getTime() + 2 * 60 * 60_000).toISOString();
    f.setBehavior(async (_input, call) => call === 1
      ? { fail: new Error(`insufficient_quota：免费额度已用尽，重置时间：${resetAt}`) }
      : {});
    await f.tick();
    let task = f.service.task('team', f.created[0]!.id)!;
    assert.equal(task.phase, 'blocked');
    assert.equal(task.recovery?.code, 'quota-exhausted');
    assert.equal(task.recovery?.mode, 'manual');
    assert.equal(task.recovery?.nextRetryAt, resetAt, '额度阻塞必须记录重置时间，供次日自动恢复');
    assert.equal(taskSummary(task, false).automaticRecovery, true,
      '看板必须把已排期的额度恢复显示为自动恢复，而不是“纯人工阻塞”');
    assert.equal(f.workCalls, 1);
    assert.equal(task.session?.id, 'session-1', '首次失败前建立的会话必须保留，供恢复续接');
    assert.ok((task.pastSessions ?? []).every(({ id }) => id !== 'session-1'));
    assert.ok(f.service.lineHealth('team').some(({ fault, resetAt: value }) =>
      fault === 'quota-exhausted' && value === resetAt));
    assert.equal(f.leases().count, 0);

    f.advance(minutes(60));
    await f.tick();
    assert.equal(f.workCalls, 1, '冷却期内不得反复探测额度');
    assert.equal(f.service.task('team', f.created[0]!.id)?.phase, 'blocked');

    f.advance(minutes(61));
    await f.tick();
    task = f.service.task('team', f.created[0]!.id)!;
    assert.equal(task.phase, 'done');
    assert.equal(f.workCalls, 2);
    assert.equal(f.turns.filter(({ mode }) => mode === 'work')[1]?.session, 'session-1',
      JSON.stringify({ turns: f.turns, taskSession: task.session, logs: f.service.logs('team').slice(-12) }));
    assert.equal(f.leases().count, 0);
  } finally { await f.close(); }
});

test('故障注入 5：进程重启后对账在途会话、补收交付并只清理无主租约', { timeout: 120_000 }, async () => {
  const f = await fixture();
  try {
    const issueId = f.created[0]!.id;
    const sessionDir = join(f.root, 'restart-session');
    git(f.repo, 'worktree', 'add', '--detach', sessionDir, f.base);
    writeFileSync(join(sessionDir, 'restart.txt'), 'delivery before restart');
    git(sessionDir, 'add', 'restart.txt');
    commit(sessionDir, 'delivery before restart');
    const head = git(sessionDir, 'rev-parse', 'HEAD');
    insertTask(f, issueId, {
      worktree: sessionDir, head: undefined,
      session: { agentId: 'worker', id: 'restart-session', directory: sessionDir },
      trace: { acceptedAt: at(f.now, minutes(8)), firstResponseAt: at(f.now, minutes(7)),
        lastProgressAt: at(f.now, minutes(6)), lastActivityAt: at(f.now, minutes(6)) },
    });
    f.setBusy(false);
    // patrol_capacity_leases.expires 是 INTEGER 毫秒；不要塞 ISO 字符串，否则 SQLite 类型排序会失真。
    const expired = f.now.getTime() - 1_000;
    const insertLease = f.db.sqlite.prepare(`INSERT INTO patrol_capacity_leases
      (issue,token,team,agent,account,device,role,workload,expires) VALUES (?,?,?,?,?,?,?,?,?)`);
    // 在途会话的过期租约：重启后必须保留到原会话对账完成。
    insertLease.run(issueId, 'live-token', 'team', 'worker', 'acct', 'local', 'execute', 'code', expired);
    // 没有任务/会话绑定的孤立租约：重启时直接清理，不能长期占名额。
    insertLease.run('ghost-issue', 'dead-token', 'team', 'worker', 'acct', 'local', 'execute', 'code', expired);
    await f.restart();
    assert.equal(f.service.recoverRestartLeases(), 1, '只应清理没有在途会话的过期租约');
    const tokens = (f.db.sqlite.prepare('SELECT token FROM patrol_capacity_leases ORDER BY token').all() as Array<{ token: string }>)
      .map(({ token }) => token);
    assert.deepEqual(tokens, ['live-token'], '重启只清理无在途会话的过期租约');
    const cleaned = f.service.logs('team').find(({ action }) => action === '清理重启残留租约');
    assert.ok(cleaned, '清理动作要留审计日志');

    await f.tick();
    const task = f.service.task('team', issueId)!;
    assert.equal(task.phase, 'done');
    assert.equal(task.head, head);
    assert.equal(f.workCalls, 0, '重启对账补收交付时不得重新派单');
    assert.equal(f.verifications, 1);
    const active = f.db.sqlite.prepare('SELECT COUNT(*) AS count FROM patrol_capacity_leases WHERE expires>?')
      .get(f.now.getTime()) as { count: number };
    assert.equal(active.count, 0, '恢复完成后不能留下有效租约');
    const merged = git(f.remote, 'rev-parse', 'refs/heads/dev');
    assert.equal(git(f.remote, 'merge-base', head, merged), head);
  } finally { await f.close(); }
});

test('并发与长编译：手动上限 1 路严格串行，构建事项不被普通静默窗口误杀', { timeout: 180_000 }, async () => {
  const f = await fixture({ titles: ['普通长跑事项', '构建全量产物'], deviceLimit: 1 });
  try {
    const [normalId, buildId] = [f.created[0]!.id, f.created[1]!.id];
    // 两个事项都只有 30 分钟前的有效进展：普通事项应判卡死，构建事项仍在合法窗口内。
    f.setBusy(true);
    const staleTrace = {
      acceptedAt: at(f.now, minutes(50)), firstResponseAt: at(f.now, minutes(49)),
      lastProgressAt: at(f.now, minutes(30)), heartbeatAt: at(f.now, 0), lastActivityAt: at(f.now, 0),
    };
    insertTask(f, normalId, { trace: staleTrace });
    insertTask(f, buildId, { trace: staleTrace });
    await f.tick();
    assert.ok(f.service.task('team', normalId)?.trace?.stopRequestedAt, '普通事项 30 分钟无进展应判定卡死');
    assert.equal(f.service.task('team', buildId)?.trace?.stopRequestedAt, undefined, '构建窗口内不误杀');
    assert.equal(f.workCalls, 0);
  } finally { await f.close(); }

  const g = await fixture({ titles: ['串行 A', '串行 B'], deviceLimit: 1 });
  // 生产环境由 start() 启动扫描与名额释放唤醒；这里也走同一入口，验证串行队列会自动续跑。
  g.service.start();
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  try {
    g.setBehavior(async (_input, call) => {
      if (call === 1) await gate;
      return {};
    });
    void g.service.tick('team', true);
    const deadline = Date.now() + 20_000;
    while (g.workCalls < 1 && Date.now() < deadline) await delay(20);
    assert.equal(g.workCalls, 1);
    const findWaiting = () => g.created.map((issue) => g.service.task('team', issue.id))
      .find((task) => task && task.phase !== 'done' && task.capacityWait);
    let waiting = findWaiting();
    const waitDeadline = Date.now() + 20_000;
    while (!waiting?.capacityWait && Date.now() < waitDeadline) {
      await delay(20);
      waiting = findWaiting();
    }
    assert.ok(waiting?.capacityWait, '手动上限 1 路时第二个事项必须排队而不是并发');
    assert.equal(g.workCalls, 1, '名额未释放前不得启动第二个会话');
    release();
    const till = Date.now() + 90_000;
    const allDone = () => g.created.every((issue) => g.service.task('team', issue.id)?.phase === 'done');
    let lastTick = Date.now();
    while (!allDone() && Date.now() < till) {
      await delay(250);
      // 兜底主动扫描（低频），避免只依赖定时器导致测试挂在大等待上。
      if (Date.now() - lastTick >= 2_000) {
        lastTick = Date.now();
        await g.service.tick('team', true).catch(() => false);
      }
    }
    assert.equal(g.created.every((issue) => g.service.task('team', issue.id)?.phase === 'done'), true,
      JSON.stringify({ tasks: g.created.map((issue) => g.service.task('team', issue.id)),
        logs: g.service.logs('team').slice(0, 16), workCalls: g.workCalls }));
    assert.equal(g.maxActiveTurns, 1, '任何时刻并发执行都不得超过手动上限');
    assert.equal(g.workCalls, 2);
    assert.equal(g.leases().count, 0, '串行执行结束后并发租约必须归零');
  } finally { release(); await g.close(); }
});
