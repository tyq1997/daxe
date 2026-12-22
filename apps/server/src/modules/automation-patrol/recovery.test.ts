import { taskSummary } from './task-view.ts';
import { retryTransport } from './repository.ts';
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
import { Settings } from './contracts.ts';
import type { PatrolExecution } from './execution.ts';
import {
  backoffDelay, classifyFailure, consumesRepairBudget, maxRecoveryAttempts, nextRecoveryAt, recoveryBackoffMs,
} from './recovery.ts';
import { PatrolService } from './service.ts';
import { fixtureMetrics } from './capacity-fixture.test-support.ts';

const git = (cwd: string, ...args: string[]) =>
  execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();

test('失败原因码稳定：瞬断/限流/仓库锁/依赖/权限/凭据/用户输入分别归类', () => {
  const cases: Array<[string, string, string]> = [
    ['fetch failed: ECONNRESET', 'network-transient', 'auto'],
    // Gitee 在 Windows schannel 下的 TLS 握手失败属瞬时网络故障，不能按 unknown 消耗返修次数。
    [`Git 操作失败（fetch）：fatal: unable to access 'https://gitee.com/Tanyongquan/daex.git/': schannel: failed to receive handshake, SSL/TLS connection failed`, 'network-transient', 'auto'],
    // Antigravity 模型探测要联网拉取，实测 12-48 秒，超时后报 Command failed，应可重试而不是消耗返修次数。
    [`Command failed: C:\\Users\\x\\AppData\\Local\\agy\\bin\\agy.exe models`, 'network-transient', 'auto'],
    ['429 Too Many Requests', 'rate-limited', 'auto'],
    ["fatal: Unable to create '.git/index.lock': File exists", 'repository-locked', 'waiting'],
    ['blocked by dependency TAN-11159', 'dependency-waiting', 'waiting'],
    ['403 permission denied', 'permission-denied', 'manual'],
    ['缺少 API key，请先登录', 'credentials-missing', 'manual'],
    ['input-required: 需要用户确认验收范围', 'user-input-required', 'manual'],
    ['项目介绍中找到多个仓库地址', 'repository-protected', 'manual'],
    ['自动合并返修连续失败 2 次：冲突', 'merge-repair-exhausted', 'manual'],
  ];
  for (const [message, code, mode] of cases) {
    const result = classifyFailure(new Error(message));
    assert.equal(result.code, code, message);
    assert.equal(result.mode, mode, message);
    assert.ok(result.suggestion.length > 0);
  }
  assert.equal(classifyFailure(new Error('完全未知的执行失败')).code, 'unknown');
});

test('限流遵循服务端等待时间，消息与响应头都能解析', () => {
  const fromHeader = classifyFailure(Object.assign(new Error('HTTP 429'), { retryAfterMs: 90_000 }));
  assert.equal(fromHeader.code, 'rate-limited');
  assert.equal(fromHeader.retryAfterMs, 90_000);
  const fromMessage = classifyFailure(new Error('429 Too Many Requests; Retry-After: 2 minutes'));
  assert.equal(fromMessage.retryAfterMs, 120_000);
  const fromChinese = classifyFailure(new Error('服务端限流，请等待 15 秒后再试'));
  assert.equal(fromChinese.retryAfterMs, 15_000);
  const fromHeaders = classifyFailure(Object.assign(new Error('rate limited'), {
    headers: { 'retry-after': '7' },
  }));
  assert.equal(fromHeaders.retryAfterMs, 7_000);
});

test('TAN-11214：403 风控/401 登录过期/额度耗尽/限流严格区分，并解析 resetAt', () => {
  const now = new Date('2026-12-20T00:00:00.000Z');
  const quota = classifyFailure(
    new Error(
      'HTTP 429 {"error":{"type":"insufficient_quota","message":"quota exceeded; reset_at: 2026-12-20T08:00:00Z"}}',
    ),
    now,
  );
  assert.equal(quota.code, 'quota-exhausted');
  assert.equal(quota.mode, 'manual');
  assert.equal(quota.faultCode, 'quota-exhausted');
  assert.equal(quota.resetAt, '2026-12-20T08:00:00.000Z');

  const rate = classifyFailure(new Error('HTTP 429 Too Many Requests; Retry-After: 90'), now);
  assert.equal(rate.code, 'rate-limited');
  assert.equal(rate.mode, 'auto');
  assert.equal(rate.faultCode, 'rate-limited');
  assert.equal(rate.retryAfterMs, 90_000);
  assert.equal(rate.resetAt, '2026-12-20T00:01:30.000Z');

  const weekly = classifyFailure(
    new Error("You've reached your weekly limit. Resets in 2d 3h."),
    now,
  );
  assert.equal(weekly.code, 'quota-exhausted');
  assert.equal(weekly.resetAt, '2026-12-22T03:00:00.000Z');

  const expired = classifyFailure(new Error('HTTP 401 Unauthorized: login expired'), now);
  assert.equal(expired.code, 'credentials-missing');
  assert.equal(expired.mode, 'manual');
  assert.equal(expired.faultCode, 'credentials-missing');
  assert.equal(expired.resetAt, undefined);

  // 即使同一个 403 回执里夹带 rate limit / Retry-After，也必须按风控熔断处理。
  const forbidden = classifyFailure(
    new Error(
      'HTTP 403 Forbidden: account disabled due to Terms of Service violation; rate limit exceeded; Retry-After: 60',
    ),
    now,
  );
  assert.equal(forbidden.code, 'permission-denied');
  assert.equal(forbidden.mode, 'manual');
  assert.equal(forbidden.faultCode, 'permission-denied');
  assert.equal(forbidden.resetAt, undefined);

  assert.equal(
    classifyFailure(new Error('Country, region, or territory not supported'), now).code,
    'permission-denied',
  );
  // 适配器已经给出结构化故障码时，以结构化信号为准。
  const structured = classifyFailure(
    Object.assign(new Error('opaque upstream failure'), {
      faultCode: 'rate-limited',
      resetAt: '2026-12-20T01:00:00Z',
    }),
    now,
  );
  assert.equal(structured.code, 'rate-limited');
  assert.equal(structured.resetAt, '2026-12-20T01:00:00.000Z');
});

test('虚拟时钟下按 30 秒、2 分钟、5 分钟加抖动退避，第 4 次失败后耗尽', () => {
  const now = new Date('2026-12-12T00:00:00.000Z');
  const random = () => 0.5;
  assert.equal(backoffDelay(1, random), 33_000);
  assert.equal(backoffDelay(2, random), 132_000);
  assert.equal(backoffDelay(3, random), 330_000);
  assert.equal(nextRecoveryAt(1, now, { random }), now.getTime() + 33_000);
  assert.equal(nextRecoveryAt(2, now, { random }), now.getTime() + 132_000);
  assert.equal(nextRecoveryAt(3, now, { random }), now.getTime() + 330_000);
  assert.equal(nextRecoveryAt(maxRecoveryAttempts, now, { random }), undefined);
  for (const attempt of [1, 2, 3]) {
    const base = recoveryBackoffMs[attempt - 1]!;
    for (const value of [0, 0.25, 0.99]) {
      const delay = backoffDelay(attempt, () => value);
      assert.ok(delay >= base && delay < base * 1.2, `第 ${attempt} 次退避应在 [base, base*1.2) 内`);
    }
  }
  assert.equal(nextRecoveryAt(1, now, { random, retryAfterMs: 120_000 }), now.getTime() + 120_000);
  assert.equal(consumesRepairBudget('network-transient'), false);
  assert.equal(consumesRepairBudget('repository-locked'), false);
  assert.equal(consumesRepairBudget('user-input-required'), false);
  assert.equal(consumesRepairBudget('unknown'), true);
});

type Fixture = Awaited<ReturnType<typeof fixture>>;

async function fixture(options: { dbName?: string; diagnosis?: string } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'daxe-recovery-'));
  const repo = join(root, 'repo');
  const remote = join(root, 'remote.git');
  git(root, 'init', '--bare', remote);
  git(root, 'init', '--initial-branch=dev', repo);
  writeFileSync(join(repo, 'README.md'), 'recovery baseline');
  git(repo, 'add', 'README.md');
  git(repo, '-c', 'user.name=Test', '-c', 'user.email=test@example.test', 'commit', '-m', 'base');
  git(repo, 'remote', 'add', 'origin', remote);
  git(repo, 'push', 'origin', 'dev');
  mkdirSync(join(root, 'data'), { recursive: true });
  const db = openDatabase(join(root, 'data', options.dbName ?? 'test.db'));
  migrateDatabase(db);
  db.sqlite.prepare("INSERT INTO teams (id,name,key) VALUES ('team','恢复验收','REC')").run();
  db.sqlite.prepare("INSERT INTO projects (id,name,slug,team_id) VALUES ('project','恢复','recovery','team')").run();
  for (const id of ['dispatcher', 'worker']) {
    db.sqlite.prepare("INSERT INTO agents (id,name,adapter_type,team_id,enabled) VALUES (?,?,'external','team',1)").run(id, id);
  }
  const issues = new IssueService(db);
  const issue = issues.create({ teamId: 'team', title: '恢复退避验收', projectId: 'project', state: 'todo' });
  let failure: unknown = new Error('fetch failed: ECONNRESET');
  let workTurns = 0;
  const diagnoses: string[] = [];
  const execution: Pick<PatrolExecution, 'agent' | 'models' | 'list' | 'turn' | 'archive' | 'sessionBusy'> = {
    agent: (id) => ['dispatcher', 'worker'].includes(id) ? {
      id, name: id, adapterType: 'external', adapterConfig: '{}', command: null, args: '[]',
      cwd: null, deviceId: null, teamId: 'team', env: '{}', enabled: 1, modelRef: null,
    } : undefined,
    models: async () => ({ models: [{ id: 'flash', label: 'Flash', efforts: [] }] }),
    list: async () => [],
    sessionBusy: async () => false,
    archive: async () => undefined,
    turn: async (input) => {
      if (input.mode === 'resolve' && input.prompt.includes('只读分析轮巡 Git')) {
        diagnoses.push(input.runner.permission + '|' + input.directory);
        return { runner: input.runner, session: { id: 'diagnosis', agentId: 'dispatcher', directory: input.directory },
          output: options.diagnosis ?? 'RECHECK 缺少 origin' };
      }
      assert.equal(input.mode, 'work', '确定性环境故障不应再请求调度智能体');
      workTurns += 1;
      throw failure;
    },
  };
  let now = new Date('2026-12-12T00:00:00.000Z');
  const makeService = () => new PatrolService({ metrics: fixtureMetrics,
    db, env: {}, issues: () => issues, eligible: () => true,
    authorizeOwner: () => undefined, workspace: () => root, now: () => now, random: () => 0,
    execution,
  });
  let service = makeService();
  const settings = Settings.parse({ enabled: true, dispatch: { agentId: 'dispatcher' },
    executor: { agentId: 'worker', model: 'flash' }, reviewer: null, escalation: null,
    projects: ['project'], repositories: [{ projectId: 'project', address: repo }], syncLinear: false });
  service.save('team', 'owner', settings);
  const waitIdle = async () => {
    const deadline = Date.now() + 20_000;
    while (service.isProcessing(issue.id) && Date.now() < deadline) await delay(20);
    assert.equal(service.isProcessing(issue.id), false, '等待轮巡回合结束超时');
  };
  const tick = async () => { await service.tick('team', true); await waitIdle(); };
  const advance = (ms: number) => { now = new Date(now.getTime() + ms); };
  const restart = async () => {
    await service.close();
    service = makeService();
  };
  const close = async () => {
    await service.close();
    closeDatabase(db);
    rmSync(root, { recursive: true, force: true });
  };
  return { root, repo, remote, db, issue, issues, settings, diagnoses,
    get service() { return service; }, get now() { return now; }, get workTurns() { return workTurns; },
    setFailure: (value: unknown) => { failure = value; }, tick, advance, restart, close, waitIdle };
}

test('Git 失联先由调度只读诊断，fetch 复查通过才恢复原阶段，权限失败转人工', { timeout: 90_000 }, async () => {
  const f = await fixture();
  try {
    f.setFailure(new Error("Git 操作失败（fetch）：fatal: 'origin' does not appear to be a git repository"));
    await f.tick();
    const current = () => taskSummary(f.service.task('team', f.issue.id)!);
    assert.equal(current().recovery?.code, 'repository-invalid');
    assert.equal(current().automaticRecovery, true);
    assert.equal(current().blocker?.category, 'git_repository');
    await f.restart();
    f.advance(31_000);
    f.setFailure(new Error('permission denied'));
    await f.tick();
    assert.equal(f.diagnoses.length, 1);
    assert.match(f.diagnoses[0]!, /^read-only\|.*git-diagnosis/);
    assert.equal(f.workTurns, 2);
    assert.equal(current().recovery?.code, 'permission-denied');
    assert.equal(current().automaticRecovery, false);
  } finally { await f.close(); }
});

test('调度判断需要人工时保留证据、停止重试，面板允许修复后再试', { timeout: 90_000 }, async () => {
  const f = await fixture({ diagnosis: 'MANUAL 需要确认远端归属' });
  try {
    f.setFailure(new Error("Git 操作失败（fetch）：fatal: 'origin' does not appear to be a git repository"));
    await f.tick();
    f.advance(31_000);
    await f.tick();
    const task = taskSummary(f.service.task('team', f.issue.id)!);
    assert.equal(task.recovery?.code, 'repository-protected');
    assert.equal(task.recovery?.first.code, 'repository-invalid');
    assert.equal(task.automaticRecovery, false);
    assert.equal(task.blocker?.suggestedActions?.[0]?.id, 'retry');
    f.advance(600_000);
    await f.tick();
    assert.equal(f.diagnoses.length, 1);
    assert.equal(f.workTurns, 1);
  } finally { await f.close(); }
});

async function cleanup(f: Fixture) {
  await f.close();
}

test('虚拟时钟验证退避、重启、耗尽；环境故障不扣返修次数', { timeout: 90_000 }, async () => {
  const f = await fixture();
  try {
    const firstAt = f.now.toISOString();
    await f.tick();
    let task = f.service.task('team', f.issue.id)!;
    assert.equal(task.phase, 'blocked');
    assert.equal(task.recovery?.code, 'network-transient');
    assert.equal(task.recovery?.mode, 'auto');
    assert.equal(task.recovery?.attempts, 1);
    assert.equal(task.recovery?.first.at, firstAt);
    assert.equal(task.recovery?.last.at, firstAt);
    assert.equal(task.recovery?.nextRetryAt, new Date(Date.parse(firstAt) + 30_000).toISOString());
    assert.equal(task.repairs, 0);
    assert.equal(f.workTurns, 1);

    // 重启后仍按持久化的下一次恢复时间等待，不提前重试。
    f.advance(29_000);
    await f.restart();
    await f.tick();
    assert.equal(f.workTurns, 1, '重启后未到下次恢复时间不得重试');
    assert.equal(f.service.task('team', f.issue.id)?.recovery?.attempts, 1);

    const failedReview = { ...task, resolution: { text: '重试', images: [], names: [] },
      resolutionReceipt: { status: 'failed', failure: '原会话仍在运行', queuedAt: firstAt } };
    f.db.sqlite.prepare('UPDATE automation_patrol_tasks SET data=? WHERE issue_id=?')
      .run(JSON.stringify(failedReview), f.issue.id);

    f.advance(1_000);
    await f.tick();
    task = f.service.task('team', f.issue.id)!;
    assert.equal(f.workTurns, 2);
    assert.equal(task.resolution, undefined, '退避到期后不得重放失败的复核');
    assert.equal(task.resolutionReceipt?.failure, '原会话仍在运行');
    assert.equal(task.recovery?.attempts, 2);
    assert.equal(task.recovery?.first.at, firstAt, '原始失败必须保留');
    assert.notEqual(task.recovery?.last.at, firstAt, '最近一次失败必须更新');
    assert.equal(task.recovery?.nextRetryAt, new Date(Date.parse(firstAt) + 30_000 + 120_000).toISOString());

    f.advance(120_000);
    await f.tick();
    task = f.service.task('team', f.issue.id)!;
    assert.equal(f.workTurns, 3);
    assert.equal(task.recovery?.attempts, 3);
    assert.equal(task.recovery?.nextRetryAt, new Date(Date.parse(firstAt) + 30_000 + 120_000 + 300_000).toISOString());

    f.advance(300_000);
    await f.tick();
    task = f.service.task('team', f.issue.id)!;
    assert.equal(f.workTurns, 4);
    assert.equal(task.recovery?.attempts, maxRecoveryAttempts);
    assert.equal(task.recovery?.exhausted, true);
    assert.equal(task.recovery?.nextRetryAt, undefined);
    assert.equal(task.repairs, 0, '环境故障不得消耗代码返修次数');

    f.advance(60 * 60_000);
    await f.tick();
    assert.equal(f.workTurns, 4, '重试耗尽后不得继续自动恢复');
    assert.equal(f.service.signals('team')[f.issue.id], undefined, '耗尽后应转为人工处理信号');

    const logs = f.service.logs('team');
    assert.ok(logs.some(({ action, detail }) => action === '遇到阻塞' && detail.includes('network-transient')));
    assert.ok(logs.some(({ action, detail }) => action === '遇到阻塞' && detail.includes('下次自动恢复')));
    assert.ok(logs.some(({ action, detail }) => action === '按退避自动恢复' && detail.includes('第 2/')));
  } finally { await cleanup(f); }
});

test('取消自动恢复后不再退避，原始失败与最近一次失败仍可读', { timeout: 60_000 }, async () => {
  const f = await fixture();
  try {
    await f.tick();
    const before = f.service.task('team', f.issue.id)!;
    assert.equal(before.phase, 'blocked');
    f.service.cancelRecovery('team', f.issue.id);
    const canceled = f.service.task('team', f.issue.id)!;
    assert.equal(canceled.recovery?.exhausted, true);
    assert.equal(canceled.recovery?.nextRetryAt, undefined);
    assert.equal(canceled.recovery?.first.at, before.recovery?.first.at);
    f.advance(60 * 60_000);
    await f.tick();
    assert.equal(f.workTurns, 1, '用户取消后不得自动重试');
    assert.equal(f.service.task('team', f.issue.id)?.blocker?.reason, before.blocker?.reason);
    assert.ok(f.service.logs('team').some(({ action }) => action === '已取消自动恢复'));
  } finally { await cleanup(f); }
});

test('权限/缺凭据直接提示人工，不排自动恢复；日志脱敏', { timeout: 60_000 }, async () => {
  const f = await fixture();
  try {
    f.setFailure(new Error('403 permission denied for token=sk-abcdefgh12345678'));
    await f.tick();
    const task = f.service.task('team', f.issue.id)!;
    assert.equal(task.phase, 'blocked');
    assert.equal(task.recovery?.mode, 'manual');
    assert.equal(task.recovery?.code, 'permission-denied');
    assert.equal(task.recovery?.nextRetryAt, undefined);
    assert.equal(task.blocker?.nextRetryAt, undefined);
    assert.doesNotMatch(task.blocker!.reason, /sk-abcdefgh/);
    assert.doesNotMatch(JSON.stringify(f.service.logs('team')), /sk-abcdefgh/);
    f.advance(24 * 60 * 60_000);
    await f.tick();
    assert.equal(f.workTurns, 1, '人工处理类失败不得自动重试');
    assert.equal(f.service.signals('team')[f.issue.id], undefined);
  } finally { await cleanup(f); }
});

test('事项被取消时停止自动恢复，不重复派单', { timeout: 60_000 }, async () => {
  const f = await fixture();
  try {
    await f.tick();
    const issue = f.issues.get(f.issue.id);
    f.issues.update(f.issue.id, { version: issue.version, state: 'canceled' }, { type: 'user', id: 'owner' });
    f.advance(60 * 60_000);
    await f.tick();
    const task = f.service.task('team', f.issue.id)!;
    assert.equal(f.workTurns, 1, '事项取消后不得继续自动恢复');
    assert.equal(task.recovery?.exhausted, true);
    assert.equal(task.recovery?.nextRetryAt, undefined);
    assert.ok(f.service.logs('team').some(({ action }) => action === '已停止自动恢复'));
  } finally { await cleanup(f); }
});

test('限流按下一次服务端等待时间排期', { timeout: 60_000 }, async () => {
  const f = await fixture();
  try {
    f.setFailure(new Error('429 Too Many Requests; Retry-After: 90'));
    const started = f.now.toISOString();
    await f.tick();
    const task = f.service.task('team', f.issue.id)!;
    assert.equal(task.recovery?.code, 'rate-limited');
    assert.equal(task.recovery?.last.retryAfterMs, 90_000);
    assert.equal(task.recovery?.nextRetryAt, new Date(Date.parse(started) + 90_000).toISOString());
  } finally { await cleanup(f); }
});

test('旧任务没有 recovery 字段时可按原阻塞原因补算且仍可读', { timeout: 60_000 }, async () => {
  const f = await fixture();
  try {
    f.setFailure(new Error('需要用户补充验收范围'));
    await f.tick();
    const legacy = { ...f.service.task('team', f.issue.id)! };
    delete legacy.recovery;
    legacy.blocker = { reason: '需要用户补充验收范围', suggestion: '请补充信息后提交说明。',
      resume: 'ready', at: f.now.toISOString() };
    f.db.sqlite.prepare('UPDATE automation_patrol_tasks SET data=? WHERE issue_id=?')
      .run(JSON.stringify(legacy), f.issue.id);
    assert.equal(f.service.task('team', f.issue.id)?.recovery, undefined);
    await f.tick();
    const restored = f.service.task('team', f.issue.id)!;
    assert.equal(restored.recovery?.code, 'user-input-required');
    assert.equal(restored.recovery?.mode, 'manual');
    assert.equal(restored.recovery?.attempts, 1);
    assert.equal(restored.blocker?.reason, '需要用户补充验收范围');
    assert.equal(f.workTurns, 1, '旧记录补算后也不得自动重试人工阻塞');
  } finally { await cleanup(f); }
});

test('合并返修遇到环境故障回滚预占次数，不消耗两次真实返修上限', { timeout: 60_000 }, async () => {
  const root = mkdtempSync(join(tmpdir(), 'daxe-repair-env-'));
  const repo = join(root, 'repo'), remote = join(root, 'remote.git');
  git(root, 'init', '--bare', remote);
  git(root, 'init', '--initial-branch=dev', repo);
  writeFileSync(join(repo, 'README.md'), 'repair baseline');
  git(repo, 'add', 'README.md');
  git(repo, '-c', 'user.name=Test', '-c', 'user.email=test@example.test', 'commit', '-m', 'base');
  git(repo, 'remote', 'add', 'origin', remote);
  git(repo, 'push', 'origin', 'dev');
  const base = git(repo, 'rev-parse', 'HEAD');
  const sessionDir = join(root, 'session');
  git(repo, 'worktree', 'add', '--detach', sessionDir, base);
  writeFileSync(join(sessionDir, 'delivery.txt'), 'delivery');
  git(sessionDir, 'add', 'delivery.txt');
  git(sessionDir, '-c', 'user.name=Test', '-c', 'user.email=test@example.test', 'commit', '-m', 'delivery');
  const head = git(sessionDir, 'rev-parse', 'HEAD');
  const db = openDatabase(join(root, 'test.db'));
  migrateDatabase(db);
  db.sqlite.prepare("INSERT INTO teams (id,name,key) VALUES ('team','返修','RPR')").run();
  db.sqlite.prepare("INSERT INTO projects (id,name,slug,team_id) VALUES ('project','返修','repair','team')").run();
  for (const id of ['dispatcher', 'worker']) {
    db.sqlite.prepare("INSERT INTO agents (id,name,adapter_type,team_id,enabled) VALUES (?,?,'external','team',1)").run(id, id);
  }
  const issues = new IssueService(db);
  const issue = issues.create({ teamId: 'team', title: '合并返修环境故障', projectId: 'project', state: 'todo' });
  let now = new Date('2026-12-12T00:00:00.000Z');
  let turns = 0;
  const execution: Pick<PatrolExecution, 'agent' | 'models' | 'list' | 'turn' | 'archive' | 'sessionBusy'> = {
    agent: (id) => ['dispatcher', 'worker'].includes(id) ? {
      id, name: id, adapterType: 'external', adapterConfig: '{}', command: null, args: '[]',
      cwd: null, deviceId: null, teamId: 'team', env: '{}', enabled: 1, modelRef: null,
    } : undefined,
    models: async () => ({ models: [{ id: 'flash', label: 'Flash', efforts: [] }] }),
    list: async () => [],
    sessionBusy: async () => false,
    archive: async () => undefined,
    turn: async (input) => { assert.equal(input.mode, 'work'); turns += 1; throw new Error('fetch failed: ECONNRESET'); },
  };
  const service = new PatrolService({ metrics: fixtureMetrics, db, env: {}, issues: () => issues, eligible: () => true,
    authorizeOwner: () => undefined, workspace: () => root, now: () => now, random: () => 0, execution });
  const task = {
    issueId: issue.id, identifier: issue.identifier, title: issue.title, projectId: 'project', projectName: '返修',
    phase: 'approved', repairs: 0, repository: repo, worktree: sessionDir, base, head,
    session: { agentId: 'worker', id: 'original-session', directory: sessionDir },
    runner: { agentId: 'worker', model: 'flash', permission: 'danger-full-access' },
    mergeRepair: { head, base, files: [], reason: '集成断言失败', attempts: 0, pending: true },
    reviewed: { base, head, verdict: 'pass', summary: '已有审核回执' },
  };
  db.sqlite.prepare('INSERT INTO automation_patrol_tasks(issue_id,team_id,project_id,phase,data) VALUES (?,?,?,?,?)')
    .run(issue.id, 'team', 'project', 'approved', JSON.stringify(task));
  try {
    service.save('team', 'owner', Settings.parse({ enabled: true, dispatch: { agentId: 'dispatcher' },
      executor: { agentId: 'worker', model: 'flash' }, reviewer: null, projects: ['project'],
      repositories: [{ projectId: 'project', address: repo }], syncLinear: false }));
    const tick = async () => {
      await service.tick('team', true);
      const deadline = Date.now() + 20_000;
      while (service.isProcessing(issue.id) && Date.now() < deadline) await delay(20);
      assert.equal(service.isProcessing(issue.id), false);
    };
    await tick();
    let current = service.task('team', issue.id)!;
    assert.equal(current.phase, 'blocked');
    assert.equal(current.mergeRepair?.attempts, 0, '环境故障不得占用第一次真实返修');
    assert.equal(current.recovery?.code, 'network-transient');
    assert.equal(current.recovery?.attempts, 1);
    assert.match(current.mergeRepair?.lastFailure ?? '', /ECONNRESET/);

    now = new Date(now.getTime() + 30_000);
    await tick();
    current = service.task('team', issue.id)!;
    assert.equal(current.mergeRepair?.attempts, 0, '第二次环境故障仍不得占用真实返修次数');
    assert.equal(current.recovery?.attempts, 2);
    assert.equal(turns, 2);
  } finally {
    await service.close();
    closeDatabase(db);
    rmSync(root, { recursive: true, force: true });
  }
});

test('依赖等待使用 waiting 模式，且不占用人工处理名额', () => {
  const result = classifyFailure(new Error('blocked by dependency TAN-11159'));
  assert.equal(result.code, 'dependency-waiting');
  assert.equal(result.mode, 'waiting');
  const now = new Date('2026-12-12T00:00:00.000Z');
  assert.equal(nextRecoveryAt(1, now, { random: () => 0 }), now.getTime() + 30_000);
});

test('transport retries stay in the operation, are bounded, and respect cancellation', async () => {
  const waits: number[] = [];
  const pause = async (ms: number) => { waits.push(ms); };
  let calls = 0;
  const value = await retryTransport(async () => {
    if (++calls < 3) throw new Error('fatal: the remote end hung up unexpectedly');
    return 'ok';
  }, undefined, pause);
  assert.equal(value, 'ok');
  assert.deepEqual(waits, [1500, 4500]);
  assert.equal(classifyFailure('依赖下载网络中断：ERR_PNPM_FETCH_503').code, 'network-transient');
  for (const message of ['403 forbidden', 'permission denied', 'pnpm install 验证环境异常 ENOSPC']) {
    calls = 0;
    await assert.rejects(retryTransport(async () => { calls++; throw new Error(message); }, undefined, pause));
    assert.equal(calls, 1);
  }
  calls = 0;
  await assert.rejects(retryTransport(async () => { calls++; throw new Error('ECONNRESET'); }, undefined, pause));
  assert.equal(calls, 3);
  const abort = new AbortController();
  calls = 0;
  await assert.rejects(retryTransport(async () => { calls++; throw new Error('early EOF'); },
    abort.signal, async () => { abort.abort(); }), { name: 'AbortError' });
  assert.equal(calls, 1);
});
