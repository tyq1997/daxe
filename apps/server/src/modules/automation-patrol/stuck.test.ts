import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';
import { closeDatabase, openDatabase } from '../../db/client.ts';
import { migrateDatabase } from '../../db/migrate.ts';
import { IssueService } from '../issues/service.ts';
import { classifyFailure } from './recovery.ts';
import { Settings, type Task } from './contracts.ts';
import { DEFAULT_EXECUTION_LIMITS, PatrolCancelled, PatrolStalled, evaluateExecution,
  recordExecutionActivity } from './activity.ts';
import type { PatrolExecution } from './execution.ts';
import { PatrolService } from './service.ts';
import { patrolStorageIssue } from './storage.ts';
import { fixtureMetrics } from './capacity-fixture.test-support.ts';

const git = (cwd: string, ...args: string[]) =>
  execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
const commit = (cwd: string, text: string) => git(cwd, '-c', 'user.name=Test', '-c', 'user.email=test@example.test',
  'commit', '-m', text);
const at = (now: Date, offsetMs = 0) => new Date(now.getTime() - offsetMs).toISOString();
const minutes = (value: number) => value * 60_000;

test('活动证据：长编译/验证子进程不误报，无响应与仅心跳会卡死，硬超时不可续期', () => {
  const now = new Date('2026-12-12T12:00:00.000Z');
  const base = { acceptedAt: at(now, minutes(28)), firstResponseAt: at(now, minutes(27)),
    lastProgressAt: at(now, minutes(20)), lastActivityAt: at(now, minutes(1)) };

  // 长编译：已有首个响应并持续有工具进展，不能被心跳之外的静默误判。
  const compiling = evaluateExecution({ ...base, heartbeatAt: at(now, 0) }, now);
  assert.equal(compiling.stalled, false);
  assert.equal(compiling.heartbeatOnly, true);
  assert.match(compiling.evidence, /有效进展/);

  // 验证子进程仍在跑：视为有效进展，但同样受硬超时约束。
  const verifying = evaluateExecution({ ...base, heartbeatAt: at(now, 0),
    verification: { status: 'running', startedAt: at(now, minutes(25)) } }, now);
  assert.equal(verifying.stalled, false);
  assert.match(verifying.evidence, /验证子进程运行中/);
  const longTask = evaluateExecution({ ...base, acceptedAt: at(now, minutes(45)), lastProgressAt: at(now, 0) },
    now, { ...DEFAULT_EXECUTION_LIMITS, hardTimeoutMs: minutes(180) });
  assert.equal(longTask.stalled, false);
  const overHard = evaluateExecution({ acceptedAt: at(now, DEFAULT_EXECUTION_LIMITS.hardTimeoutMs + 1), lastProgressAt: at(now, 0),
    verification: { status: 'running', startedAt: at(now, minutes(29)) } }, now);
  assert.equal(overHard.stalled, true);
  assert.equal(overHard.kind, 'hard-timeout');

  // 接收后无任何响应，即使心跳新鲜也判卡死。
  const silent = evaluateExecution({ acceptedAt: at(now, DEFAULT_EXECUTION_LIMITS.firstResponseMs + 1_000),
    heartbeatAt: at(now, 0) }, now);
  assert.equal(silent.stalled, true);
  assert.equal(silent.kind, 'no-first-response');
  assert.match(silent.evidence, /仅收到心跳/);

  // 有首个响应但长时间没有工具/提交进展，心跳不能无限续期。
  const heartbeatOnly = evaluateExecution({ acceptedAt: at(now, minutes(27)), firstResponseAt: at(now, minutes(27)),
    lastProgressAt: at(now, minutes(27)), heartbeatAt: at(now, 0) }, now);
  assert.equal(heartbeatOnly.stalled, true);
  assert.equal(heartbeatOnly.kind, 'no-progress');

  // 心跳只更新最后活动，不更新有效进展。
  const heartbeatTrace = recordExecutionActivity({ acceptedAt: at(now, minutes(10)) }, { kind: 'heartbeat' }, at(now, 0));
  assert.equal(heartbeatTrace.lastProgressAt, undefined);
  assert.ok(heartbeatTrace.heartbeatAt);
  const responseTrace = recordExecutionActivity(heartbeatTrace, { kind: 'response' }, at(now, 0));
  assert.equal(responseTrace.firstResponseAt, at(now, 0));
  assert.equal(responseTrace.lastProgressAt, at(now, 0));

  assert.equal(classifyFailure(new PatrolCancelled()).code, 'user-cancelled');
  for (const error of [
    'Internal error: turn failed: ENOSPC: no space left on device, write',
    Object.assign(new Error('database or disk is full'), { code: 'SQLITE_FULL' }),
  ]) {
    const failure = classifyFailure(error);
    assert.equal(failure.code, 'storage-full');
    assert.equal(failure.mode, 'manual');
  }
  assert.equal(classifyFailure(new PatrolStalled('no-progress', '仅心跳')).code, 'execution-stalled');
});

type Fixture = Awaited<ReturnType<typeof fixture>>;

async function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'daxe-stuck-'));
  const repo = join(root, 'repo');
  const remote = join(root, 'remote.git');
  git(root, 'init', '--bare', remote);
  git(root, 'init', '--initial-branch=dev', repo);
  writeFileSync(join(repo, 'README.md'), 'stuck baseline');
  git(repo, 'add', 'README.md');
  commit(repo, 'base');
  git(repo, 'remote', 'add', 'origin', remote);
  git(repo, 'push', 'origin', 'dev');
  const base = git(repo, 'rev-parse', 'HEAD');
  mkdirSync(join(root, 'data'), { recursive: true });
  const db = openDatabase(join(root, 'data', 'test.db'));
  migrateDatabase(db);
  db.sqlite.prepare("INSERT INTO teams (id,name,key) VALUES ('team','卡死验收','STK')").run();
  db.sqlite.prepare("INSERT INTO projects (id,name,slug,team_id) VALUES ('project','卡死','stuck','team')").run();
  for (const id of ['dispatcher', 'worker']) {
    db.sqlite.prepare("INSERT INTO agents (id,name,adapter_type,team_id,enabled) VALUES (?,?,'external','team',1)").run(id, id);
  }
  const issues = new IssueService(db);
  const issue = issues.create({ teamId: 'team', title: '卡死识别', projectId: 'project', state: 'todo' });
  let now = new Date('2026-12-12T12:00:00.000Z');
  let busy: boolean | undefined = true;
  let lastMessageAt: string | undefined;
  let lastMessageKey: string | undefined;
  let storageWarning: string | undefined;
  let holdWork = false;
  let workTurns = 0;
  let reviewTurns = 0;
  let verifications = 0;
  let lastWorkPrompt = '';
  const turns: Array<{ mode: string; session: string | undefined }> = [];
  const execution: Pick<PatrolExecution, 'agent' | 'models' | 'list' | 'turn' | 'archive' | 'sessionBusy' | 'sessionActivity'> = {
    agent: (id) => ['dispatcher', 'worker'].includes(id) ? {
      id, name: id, adapterType: 'external', adapterConfig: '{}', command: null, args: '[]',
      cwd: null, deviceId: null, teamId: 'team', env: '{}', enabled: 1, modelRef: null,
    } : undefined,
    models: async () => ({ models: [{ id: 'flash', label: 'Flash', efforts: [] }] }),
    list: async () => [],
    sessionBusy: async () => busy,
    sessionActivity: async () => busy === undefined ? undefined : {
      busy, ...(lastMessageAt ? { lastMessageAt } : {}), ...(lastMessageKey ? { lastMessageKey } : {}),
    },
    archive: async () => undefined,
    turn: async (input) => {
      turns.push({ mode: input.mode, session: input.session?.id });
      if (input.mode === 'review') {
        reviewTurns += 1;
        const [, head, reviewBase] = /"head":"([a-f0-9]+)","base":"([a-f0-9]+)"/.exec(input.prompt)!;
        return { session: input.session ?? { id: 'review-session', agentId: input.runner.agentId, directory: input.directory },
          runner: input.runner, output: JSON.stringify({ head, base: reviewBase, verdict: 'pass', summary: '卡死恢复复审通过' }) };
      }
      if (input.mode === 'work') {
        workTurns += 1;
        lastWorkPrompt = input.prompt;
        if (holdWork) {
          input.onStarted(input.runner);
          input.onSession({ id: 'held-session', agentId: input.runner.agentId, directory: input.directory }, input.runner);
          input.onActivity?.({ kind: 'accepted' });
          return await new Promise<never>((_resolve, reject) => {
            if (input.signal.aborted) reject(input.signal.reason);
            else input.signal.addEventListener('abort', () => reject(input.signal.reason), { once: true });
          });
        }
        writeFileSync(join(input.directory, 'recovery.txt'), String(workTurns));
        git(input.directory, 'add', 'recovery.txt');
        commit(input.directory, 'stall recovery ' + workTurns);
      }
      const session = input.session ?? { id: 'session-' + turns.length, agentId: input.runner.agentId, directory: input.directory };
      return { session, runner: input.runner, output: '已提交完整 SHA 和测试结果。' };
    },
  };
  const service = new PatrolService({ metrics: fixtureMetrics,
    db, env: {}, issues: () => issues, eligible: () => true, authorizeOwner: () => undefined,
    workspace: () => root, now: () => now, random: () => 0, execution, storageIssue: () => storageWarning,
    verifyMerge: async () => { verifications += 1; },
  });
  const settings = Settings.parse({
    enabled: true, dispatch: { agentId: 'dispatcher' }, executor: { agentId: 'worker', model: 'flash' },
    reviewer: 'dispatch', projects: ['project'], repositories: [{ projectId: 'project', address: repo }],
    syncLinear: false,
  });
  service.save('team', 'owner', settings);
  const waitIdle = async () => {
    const deadline = Date.now() + 30_000;
    while (service.isProcessing(issue.id) && Date.now() < deadline) await delay(20);
    assert.equal(service.isProcessing(issue.id), false, '等待轮巡回合结束超时');
  };
  const tick = async () => { await service.tick('team', true); await waitIdle(); };
  const advance = (ms: number) => { now = new Date(now.getTime() + ms); };
  const close = async () => {
    await service.close();
    closeDatabase(db);
    rmSync(root, { recursive: true, force: true });
  };
  return { root, repo, remote, base, db, issue, issues, service, settings, tick, advance, close,
    get now() { return now; }, get busy() { return busy; }, setBusy: (value: boolean | undefined) => { busy = value; },
    setLastMessage: (value: string, key?: string) => { lastMessageAt = value; lastMessageKey = key; },
    setStorageWarning: (value: string | undefined) => { storageWarning = value; },
    holdWork: () => { holdWork = true; },
    get workTurns() { return workTurns; }, get reviewTurns() { return reviewTurns; },
    get verifications() { return verifications; }, get turns() { return turns; },
    get lastWorkPrompt() { return lastWorkPrompt; } };
}

function insertTask(f: Fixture, patch: Partial<Task>) {
  const task: Task = {
    issueId: f.issue.id, identifier: f.issue.identifier, title: f.issue.title,
    projectId: 'project', projectName: '卡死', phase: 'working', repairs: 0,
    repository: f.repo, base: f.base, session: { agentId: 'worker', id: 'original-session', directory: f.repo },
    runner: { agentId: 'worker', model: 'flash', permission: 'danger-full-access' },
    activity: { agentName: 'worker', runner: { agentId: 'worker', model: 'flash', permission: 'danger-full-access' }, startedAt: at(f.now, minutes(5)), sessionId: 'original-session' },
    attemptedAt: at(f.now, minutes(5)), trace: { acceptedAt: at(f.now, minutes(5)), lastActivityAt: at(f.now, minutes(5)) },
    ...patch,
  };
  f.db.sqlite.prepare('INSERT OR REPLACE INTO automation_patrol_tasks(issue_id,team_id,project_id,phase,data) VALUES (?,?,?,?,?)')
    .run(f.issue.id, 'team', 'project', task.phase, JSON.stringify(task));
}

test('正常活动不误报；只有心跳不能无限续期，确认停止前不开第二会话', { timeout: 60_000 }, async () => {
  const f = await fixture();
  try {
    insertTask(f, { trace: { acceptedAt: at(f.now, minutes(20)), firstResponseAt: at(f.now, minutes(19)),
      lastProgressAt: at(f.now, minutes(18)), heartbeatAt: at(f.now, 0), lastActivityAt: at(f.now, 0) } });
    await f.tick();
    let task = f.service.task('team', f.issue.id)!;
    assert.equal(task.phase, 'working');
    assert.equal(task.trace?.stopRequestedAt, undefined);
    assert.equal(f.turns.length, 0, '正常活动不得误报或重开会话');

    f.advance(minutes(8));
    insertTask(f, { trace: { acceptedAt: at(f.now, minutes(28)), firstResponseAt: at(f.now, minutes(27)),
      lastProgressAt: at(f.now, minutes(26)), heartbeatAt: at(f.now, 0), lastActivityAt: at(f.now, 0) } });
    await f.tick();
    task = f.service.task('team', f.issue.id)!;
    assert.equal(task.phase, 'working');
    assert.equal(task.trace?.stall?.kind, 'no-progress');
    assert.ok(task.trace?.stopRequestedAt);
    assert.equal(f.turns.length, 0, '仅心跳不得续期，也不得在停止确认前开第二会话');

    f.setBusy(false);
    await f.tick();
    task = f.service.task('team', f.issue.id)!;
    assert.equal(task.phase, 'blocked');
    assert.ok(task.trace?.stopConfirmedAt);
    assert.equal(task.recovery?.code, 'execution-stalled');
    assert.equal(f.turns.length, 0, '原会话停止后先进入阻塞，不直接重开');
    assert.ok(f.service.logs('team').some(({ action }) => action === '原会话已确认停止'));
  } finally { await f.close(); }
});

test('无法读取原会话时，到达首响应宽限期转人工阻塞，不重派', async (t) => {
  const f = await fixture();
  t.after(f.close);
  f.setBusy(undefined);
  insertTask(f, { trace: { acceptedAt: at(f.now, minutes(16)) } });
  await f.tick();
  assert.equal(f.service.task('team', f.issue.id)?.phase, 'working');
  const first = f.service.task('team', f.issue.id)?.trace?.stall?.detectedAt;
  assert.ok(first);
  f.advance(minutes(59));
  await f.tick();
  const blocked = f.service.task('team', f.issue.id);
  assert.equal(blocked?.trace?.stall?.detectedAt, first);
  assert.equal(blocked?.phase, 'blocked');
  assert.equal(blocked?.blocker?.code, 'session-status-unavailable');
  assert.equal(blocked?.recovery?.nextRetryAt, undefined);
  assert.equal(blocked?.session?.id, 'original-session');
  await f.tick();
  assert.equal(f.turns.length, 0);
});

test('会话快照用原始响应时间，只采纳同一条进展一次', async (t) => {
  const f = await fixture();
  t.after(f.close);
  const response = at(f.now, minutes(1));
  f.setLastMessage(response);
  insertTask(f, { trace: { acceptedAt: at(f.now, minutes(3)) } });
  await f.tick();
  assert.equal(f.service.task('team', f.issue.id)?.trace?.lastProgressAt, response);
  f.advance(minutes(5));
  await f.tick();
  assert.equal(f.service.task('team', f.issue.id)?.trace?.lastProgressAt, response);
  assert.equal(f.service.logs('team').filter(({ detail }) => detail === '原会话出现新响应。').length, 1);
});

test('活跃会话不会因同一条旧响应一直被视为有进展', { timeout: 90_000 }, async (t) => {
  const f = await fixture();
  t.after(f.close);
  f.holdWork();
  await f.service.tick('team', true);
  const deadline = Date.now() + 30_000;
  while (!f.service.task('team', f.issue.id)?.trace?.acceptedAt && Date.now() < deadline) await delay(20);
  assert.ok(f.service.task('team', f.issue.id)?.trace?.acceptedAt);

  f.advance(minutes(2));
  const response = at(f.now, minutes(1));
  f.setLastMessage(response, 'same-response');
  await f.service.tick('team', true);
  assert.equal(f.service.task('team', f.issue.id)?.trace?.lastProgressAt, response);

  f.advance(minutes(26));
  f.setLastMessage(at(f.now), 'same-response');
  await f.tick();
  const blocked = f.service.task('team', f.issue.id);
  assert.equal(blocked?.phase, 'blocked');
  assert.equal(blocked?.trace?.lastProgressAt, response);
  assert.equal(blocked?.blocker?.code, 'execution-stalled');
  assert.equal(f.workTurns, 1);
});

test('磁盘检查分别核对数据库、工作树、验证缓存所在卷', () => {
  const mib = 1024n * 1024n;
  const checked: string[] = [];
  const readSpace = (path: string) => {
    checked.push(path);
    return path === 'cache' ? 200n * mib : 1000n * mib;
  };
  assert.match(patrolStorageIssue(['database', 'worktrees', 'cache'], readSpace) ?? '', /cache.*200 MiB/);
  assert.deepEqual(checked, ['database', 'worktrees', 'cache']);
  assert.equal(patrolStorageIssue(['database', 'worktrees', 'cache'], () => 512n * mib), undefined);
});

test('磁盘不足暂停新派单并停止已有 ENOSPC 的自动重试', async (t) => {
  const f = await fixture();
  t.after(f.close);
  f.setStorageWarning('磁盘空间不足');
  await f.tick();
  assert.equal(f.turns.length, 0);
  assert.equal(f.service.task('team', f.issue.id), undefined);
  assert.ok(f.service.logs('team').some(({ action }) => action === '磁盘空间不足，暂停新派单'));

  const diskError = 'Internal error: turn failed: ENOSPC: no space left on device, write';
  const failure = { code: 'unknown' as const, mode: 'auto' as const, summary: diskError, suggestion: '', at: at(f.now), attempt: 1 };
  insertTask(f, { phase: 'blocked', blocker: { reason: diskError, suggestion: '', at: at(f.now), resume: 'rework' },
    recovery: { code: 'unknown', mode: 'auto', attempts: 1, nextRetryAt: at(f.now), first: failure, last: failure } });
  await f.tick();
  const task = f.service.task('team', f.issue.id);
  assert.equal(task?.recovery?.code, 'storage-full');
  assert.equal(task?.recovery?.nextRetryAt, undefined);
  assert.equal(task?.session?.id, 'original-session');
  assert.equal(f.turns.length, 0);
  f.setStorageWarning(undefined);
  await f.tick();
  assert.ok(f.service.logs('team').some(({ action }) => action === '磁盘空间已恢复'));
});

test('轮巡事件清理写盘失败不会抛出定时回调', async (t) => {
  const f = await fixture();
  t.after(f.close);
  const warn = t.mock.method(console, 'warn', () => {});
  f.db.sqlite.exec(`
    INSERT INTO automation_patrol_events (id, team_id, kind, created_at)
      VALUES (1, 'team', 'issue.changed', '2026-01-01'), (5001, 'team', 'issue.changed', '2026-01-01');
    CREATE TRIGGER simulate_full_disk BEFORE DELETE ON automation_patrol_events
      BEGIN SELECT RAISE(ABORT, 'database or disk is full'); END;
  `);
  assert.doesNotThrow(() => f.service.drainWakeEvents());
  assert.equal(warn.mock.callCount(), 1);
  assert.match(String(warn.mock.calls[0]?.arguments[0]), /磁盘/);
  assert.ok(f.db.sqlite.prepare('SELECT 1 FROM automation_patrol_events WHERE id=1').get());
});

test('已提交但丢回执：停止后从工作树补收交付，仍走审核与合并验证', { timeout: 60_000 }, async () => {
  const f = await fixture();
  try {
    const sessionDir = join(f.root, 'session');
    git(f.repo, 'worktree', 'add', '--detach', sessionDir, f.base);
    writeFileSync(join(sessionDir, 'delivery.txt'), 'delivery without receipt');
    git(sessionDir, 'add', 'delivery.txt');
    commit(sessionDir, 'deliver without receipt');
    const head = git(sessionDir, 'rev-parse', 'HEAD');
    f.setBusy(false);
    insertTask(f, { worktree: sessionDir, head: undefined,
      session: { agentId: 'worker', id: 'original-session', directory: sessionDir },
      trace: { acceptedAt: at(f.now, minutes(6)), firstResponseAt: at(f.now, minutes(5)),
        lastProgressAt: at(f.now, minutes(4)), lastActivityAt: at(f.now, minutes(4)) } });

    await f.tick();
    const task = f.service.task('team', f.issue.id)!;
    assert.equal(task.phase, 'done');
    assert.equal(task.head, head);
    assert.equal(f.reviewTurns, 1);
    assert.equal(f.verifications, 1);
    const merged = git(f.remote, 'rev-parse', 'refs/heads/dev');
    assert.notEqual(merged, f.base);
    assert.equal(git(f.remote, 'merge-base', head, merged), head, '审核和验证通过后才允许合入 dev');
    assert.ok(f.service.logs('team').some(({ action }) => action === '会话停止后补收交付'));
    assert.ok(f.service.logs('team').some(({ action }) => action === '审核通过'));
    assert.ok(f.service.logs('team').some(({ action }) => action === '已合并到 dev'));
    assert.ok(f.service.logs('team').some(({ action }) => action === '开始验证子进程'));
  } finally { await f.close(); }
});

test('停止确认后才恢复原会话，恢复仍经过审核与合并验证', { timeout: 60_000 }, async () => {
  const f = await fixture();
  try {
    const sessionDir = join(f.root, 'recovery');
    git(f.repo, 'worktree', 'add', '--detach', sessionDir, f.base);
    const stall = { kind: 'no-progress' as const, detectedAt: at(f.now, minutes(2)),
      evidence: '最后有效进展在 26 分 0 秒前，期间仅收到心跳。' };
    const first = { code: 'execution-stalled' as const, mode: 'auto' as const, summary: stall.evidence,
      suggestion: '先确认停止。', at: at(f.now, minutes(2)), attempt: 1 };
    insertTask(f, { phase: 'blocked', worktree: sessionDir,
      session: { agentId: 'worker', id: 'original-session', directory: sessionDir },
      attemptedAt: at(f.now, minutes(30)),
      trace: { acceptedAt: at(f.now, minutes(30)), firstResponseAt: at(f.now, minutes(29)),
        lastProgressAt: at(f.now, minutes(28)), heartbeatAt: at(f.now, minutes(1)),
        lastActivityAt: at(f.now, minutes(1)), stall, stopRequestedAt: at(f.now, minutes(2)), stopRequestedBy: 'daxe' },
      blocker: { reason: '疑似卡死：' + stall.evidence, suggestion: '先确认停止。', resume: 'rework',
        at: at(f.now, minutes(2)), code: 'execution-stalled', mode: 'auto', attempts: 1,
        nextRetryAt: at(f.now, 0) },
      recovery: { code: 'execution-stalled', mode: 'auto', attempts: 1, first, last: { ...first, at: at(f.now, 0) },
        nextRetryAt: at(f.now, 0) } });

    await f.tick();
    assert.equal(f.service.task('team', f.issue.id)?.phase, 'blocked');
    assert.equal(f.turns.length, 0, '原会话仍忙时不得恢复或开第二会话');

    f.setBusy(false);
    await f.tick();
    const task = f.service.task('team', f.issue.id)!;
    assert.equal(task.phase, 'done');
    assert.equal(f.workTurns, 1);
    assert.equal(f.reviewTurns, 1);
    assert.equal(f.verifications, 1);
    assert.equal(f.turns.find(({ mode }) => mode === 'work')?.session, 'original-session',
      '恢复应续接原会话，而不是新建第二个会话');
    assert.ok(task.trace?.stopConfirmedAt);
    assert.ok(f.service.logs('team').some(({ action }) => action === '原会话已确认停止'));
  } finally { await f.close(); }
});

test('用户显式取消：不等同于超时或交付，不自动恢复也不开第二会话', { timeout: 60_000 }, async () => {
  const f = await fixture();
  try {
    insertTask(f, { trace: { acceptedAt: at(f.now, minutes(3)), firstResponseAt: at(f.now, minutes(2)),
      lastProgressAt: at(f.now, minutes(2)), lastActivityAt: at(f.now, minutes(2)) } });
    f.service.cancelExecution('team', f.issue.id);
    let task = f.service.task('team', f.issue.id)!;
    assert.equal(task.trace?.stopRequestedBy, 'user');
    assert.ok(task.trace?.cancelRequestedAt);
    assert.equal(task.phase, 'working');

    await f.tick();
    assert.equal(f.turns.length, 0, '取消后仍需先确认原会话停止');
    assert.equal(f.service.task('team', f.issue.id)?.phase, 'working');

    f.setBusy(false);
    await f.tick();
    task = f.service.task('team', f.issue.id)!;
    assert.equal(task.phase, 'blocked');
    assert.equal(task.recovery?.code, 'user-cancelled');
    assert.equal(task.recovery?.mode, 'manual');
    assert.equal(task.recovery?.exhausted, true);
    assert.match(task.blocker?.reason ?? '', /用户已取消/);
    assert.ok(task.trace?.stopConfirmedAt);

    f.advance(24 * 60 * 60_000);
    await f.tick();
    assert.equal(f.turns.length, 0, '用户取消不得自动重派');
    assert.ok(f.service.logs('team').some(({ action }) => action === '用户取消执行'));
  } finally { await f.close(); }
});
