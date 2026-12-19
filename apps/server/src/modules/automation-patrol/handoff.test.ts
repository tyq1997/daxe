import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { copyFileSync, cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import test, { after, describe } from 'node:test';
import Fastify from 'fastify';
import { closeDatabase, openDatabase } from '../../db/client.ts';
import { migrateDatabase } from '../../db/migrate.ts';
import { IssueService } from '../issues/service.ts';
import { Settings, type Task } from './contracts.ts';
import type { PatrolExecution } from './execution.ts';
import {
  buildHandoffRecord, createLease, evaluateHandoffPolicy, formatHandoffPromptSection,
  isLeaseExpired, isLeaseHeldBy, isSessionUnrecoverable, revokeLease,
} from './handoff.ts';
import { classifyFailure, consumesRepairBudget } from './recovery.ts';
import { registerPatrolRoutes } from './routes.ts';
import { PatrolService } from './service.ts';
import { fixtureMetrics } from './capacity-fixture.test-support.ts';

const git = (cwd: string, ...args: string[]) =>
  execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
const commit = (cwd: string, text: string) =>
  git(cwd, '-c', 'user.name=Test', '-c', 'user.email=test@example.test', 'commit', '-m', text);
const at = (now: Date, offsetMs = 0) => new Date(now.getTime() - offsetMs).toISOString();

type TurnBehavior = (input: Parameters<PatrolExecution['turn']>[0]) => ReturnType<PatrolExecution['turn']>;
type BusyBehavior = (sessionId: string) => Promise<boolean>;

type FixtureTemplate = {
  root: string;
  repo: string;
  remote: string;
  base: string;
  dbPath: string;
};

let fixtureTemplate: FixtureTemplate | undefined;

function getFixtureTemplate(): FixtureTemplate {
  if (fixtureTemplate) return fixtureTemplate;
  const root = mkdtempSync(join(tmpdir(), 'daxe-handoff-tpl-'));
  const repo = join(root, 'repo');
  const remote = join(root, 'remote.git');
  git(root, 'init', '--bare', remote);
  git(root, 'init', '--initial-branch=dev', repo);
  writeFileSync(join(repo, 'README.md'), 'handoff baseline\n');
  git(repo, 'add', 'README.md');
  commit(repo, 'base');
  git(repo, 'remote', 'add', 'origin', remote);
  git(repo, 'push', 'origin', 'dev');
  const base = git(repo, 'rev-parse', 'HEAD');

  const dbPath = join(root, 'template.db');
  const db = openDatabase(dbPath);
  migrateDatabase(db);
  db.sqlite.prepare("INSERT INTO teams (id,name,key) VALUES ('team','接力验收','HND')").run();
  db.sqlite.prepare("INSERT INTO projects (id,name,slug,team_id) VALUES ('project','接力','handoff','team')").run();
  for (const id of ['dispatcher', 'worker']) {
    db.sqlite.prepare("INSERT INTO agents (id,name,adapter_type,team_id,enabled) VALUES (?,?,'external','team',1)").run(id, id);
  }
  closeDatabase(db);

  fixtureTemplate = { root, repo, remote, base, dbPath };
  return fixtureTemplate;
}

after(() => {
  if (!fixtureTemplate) return;
  rmSync(fixtureTemplate.root, { recursive: true, force: true });
  fixtureTemplate = undefined;
});

async function createFixture(options: {
  sessionHandoff?: 'allow' | 'forbid';
  instructions?: string;
  reviewer?: 'dispatch' | null;
} = {}) {
  const tpl = getFixtureTemplate();
  const root = mkdtempSync(join(tmpdir(), 'daxe-handoff-'));
  const repo = join(root, 'repo');
  const remote = join(root, 'remote.git');
  cpSync(tpl.remote, remote, { recursive: true });
  cpSync(tpl.repo, repo, { recursive: true });
  git(repo, 'remote', 'set-url', 'origin', remote);
  const base = tpl.base;

  mkdirSync(join(root, 'data'), { recursive: true });
  const dbPath = join(root, 'data', 'test.db');
  copyFileSync(tpl.dbPath, dbPath);
  const db = openDatabase(dbPath);
  const issues = new IssueService(db);
  const issue = issues.create({ teamId: 'team', title: '安全接力回归', projectId: 'project', state: 'todo' });

  let now = new Date('2026-12-14T10:00:00.000Z');
  let busyImpl: BusyBehavior = async () => false;
  let turnImpl: TurnBehavior | undefined;
  let archiveImpl: (session: { id: string; agentId: string }) => Promise<void> = async () => undefined;
  let verifyImpl: (path: string, verifiedBase: string) => Promise<void> = async () => undefined;

  const turns: Array<{ mode: string; session?: string; directory: string; prompt: string }> = [];
  const archives: string[] = [];
  let workTurns = 0;
  let reviewTurns = 0;
  let verifications = 0;

  const execution: Pick<PatrolExecution, 'agent' | 'models' | 'list' | 'turn' | 'archive' | 'sessionBusy'> = {
    agent: (id) => ['dispatcher', 'worker'].includes(id) ? {
      id, name: id, adapterType: 'external', adapterConfig: '{}', command: null, args: '[]',
      cwd: null, deviceId: null, teamId: 'team', env: '{}', enabled: 1, modelRef: null,
    } : undefined,
    models: async () => ({ models: [{ id: 'flash', label: 'Flash', efforts: [] }] }),
    list: async () => [],
    sessionBusy: async (_agent, sessionId) => busyImpl(sessionId),
    archive: async (session) => {
      archives.push(session.id);
      await archiveImpl(session);
    },
    turn: async (input) => {
      turns.push({ mode: input.mode, session: input.session?.id, directory: input.directory, prompt: input.prompt });
      if (turnImpl) return turnImpl(input);
      if (input.mode === 'review') {
        reviewTurns += 1;
        const [, head, reviewBase] = /"head":"([a-f0-9]+)","base":"([a-f0-9]+)"/.exec(input.prompt)!;
        return {
          session: input.session ?? { id: 'review-' + reviewTurns, agentId: input.runner.agentId, directory: input.directory },
          runner: input.runner,
          output: JSON.stringify({ head, base: reviewBase, verdict: 'pass', summary: '接力交付复核通过' }),
        };
      }
      if (input.mode === 'work') {
        workTurns += 1;
        const session = input.session ?? { id: 'handoff-session-' + workTurns, agentId: input.runner.agentId, directory: input.directory };
        input.onSession(session, input.runner);
        input.onStarted(input.runner);
        writeFileSync(join(input.directory, 'handoff-work-' + workTurns + '.txt'), 'verified work ' + workTurns + '\n');
        git(input.directory, 'add', '-A');
        commit(input.directory, 'handoff work ' + workTurns);
        return { session, runner: input.runner, output: '已完成复核交付与测试并提交完整 SHA。' };
      }
      const session = input.session ?? { id: 'other-' + turns.length, agentId: input.runner.agentId, directory: input.directory };
      return { session, runner: input.runner, output: 'ok' };
    },
  };

  const makeService = () => new PatrolService({
    metrics: fixtureMetrics,
    db, env: {}, issues: () => issues, eligible: () => true, authorizeOwner: () => undefined,
    workspace: () => root, now: () => now, random: () => 0, execution,
    verifyMerge: async (path, verifiedBase) => {
      verifications += 1;
      await verifyImpl(path, verifiedBase);
    },
  });

  let service = makeService();
  const settings = Settings.parse({
    enabled: true,
    dispatch: { agentId: 'dispatcher' },
    executor: { agentId: 'worker', model: 'flash' },
    reviewer: options.reviewer === undefined ? 'dispatch' : options.reviewer,
    projects: ['project'],
    repositories: [{ projectId: 'project', address: repo }],
    syncLinear: false,
    ...(options.sessionHandoff ? { sessionHandoff: options.sessionHandoff } : {}),
    ...(options.instructions ? { instructions: options.instructions } : {}),
  });
  service.save('team', 'owner', settings);

  const waitIdle = async () => {
    const deadline = Date.now() + 90_000;
    while (service.isProcessing(issue.id) && Date.now() < deadline) await delay(20);
    assert.equal(service.isProcessing(issue.id), false, '等待轮巡回合结束超时');
  };
  const tick = async () => { await service.tick('team', true); await waitIdle(); };
  const advance = (ms: number) => { now = new Date(now.getTime() + ms); };
  const restart = async () => {
    await service.close();
    service = makeService();
  };
  const insertTask = (patch: Partial<Task>) => {
    const task: Task = {
      issueId: issue.id,
      identifier: issue.identifier,
      title: issue.title,
      projectId: 'project',
      projectName: '接力',
      phase: 'working',
      repairs: 0,
      repository: repo,
      base,
      session: { agentId: 'worker', id: 'original-session', directory: repo },
      runner: { agentId: 'worker', model: 'flash', permission: 'danger-full-access' },
      activity: {
        agentName: 'worker',
        runner: { agentId: 'worker', model: 'flash', permission: 'danger-full-access' },
        startedAt: at(now, 60_000),
        sessionId: 'original-session',
      },
      attemptedAt: at(now, 60_000),
      trace: { acceptedAt: at(now, 60_000), lastActivityAt: at(now, 60_000) },
      ...patch,
    };
    db.sqlite.prepare('INSERT OR REPLACE INTO automation_patrol_tasks(issue_id,team_id,project_id,phase,data) VALUES (?,?,?,?,?)')
      .run(issue.id, 'team', 'project', task.phase, JSON.stringify(task));
    return task;
  };
  const addWorktree = (name: string, fromRef = base) => {
    const dir = join(root, name);
    git(repo, 'worktree', 'add', '--detach', dir, fromRef);
    return dir;
  };
  const close = async () => {
    await service.close();
    closeDatabase(db);
    rmSync(root, { recursive: true, force: true });
  };

  return {
    root, repo, remote, base, db, issue, issues, settings,
    get service() { return service; },
    get now() { return now; },
    get turns() { return turns; },
    get archives() { return archives; },
    get workTurns() { return workTurns; },
    get reviewTurns() { return reviewTurns; },
    get verifications() { return verifications; },
    setBusy: (fn: BusyBehavior) => { busyImpl = fn; },
    setTurn: (fn: TurnBehavior | undefined) => { turnImpl = fn; },
    setArchive: (fn: (session: { id: string; agentId: string }) => Promise<void>) => { archiveImpl = fn; },
    setVerify: (fn: (path: string, verifiedBase: string) => Promise<void>) => { verifyImpl = fn; },
    bumpWorkTurns: () => { workTurns += 1; },
    bumpReviewTurns: () => { reviewTurns += 1; },
    insertTask, addWorktree, tick, waitIdle, advance, restart, close,
  };
}

// 这些用例会并发创建真实 Git 仓库并执行 git push/merge；在 verify 多进程运行时
// 3 路并发会撞上进程创建上限（spawnSync git UNKNOWN），串行执行避免把环境故障误判为功能失败。
describe('TAN-11167 安全接力与恢复前对账', { concurrency: process.platform === 'win32' ? 1 : 3 }, () => {
test('策略、错误分类、独占租约、最小交接记录脱敏与路由摘要（零凭据泄露）', async () => {
  // 策略默认禁止；显式 forbid 或指令禁止优先级高于 allow。
  assert.equal(evaluateHandoffPolicy({}).allowed, false);
  assert.equal(evaluateHandoffPolicy({ sessionHandoff: 'forbid' }).allowed, false);
  assert.equal(evaluateHandoffPolicy({ sessionHandoff: 'allow' }).allowed, true);
  assert.equal(evaluateHandoffPolicy({ sessionHandoff: 'allow', instructions: '本批任务禁止自动新建会话，仅允许原会话续跑。' }).allowed, false);
  assert.equal(evaluateHandoffPolicy({ sessionHandoff: 'allow', instructions: 'forbid_new_session for strict audit' }).allowed, false);

  // 错误分类：仅真实不可恢复会话命中，不误伤运行中/限流/网络/取消。
  assert.equal(isSessionUnrecoverable(new Error('session not found: original-session')), true);
  assert.equal(isSessionUnrecoverable(new Error('原会话已损坏，无法恢复')), true);
  assert.equal(isSessionUnrecoverable(new Error('原会话仍在运行')), false);
  assert.equal(isSessionUnrecoverable(new Error('429 Too Many Requests')), false);
  assert.equal(isSessionUnrecoverable(new Error('fetch failed: ECONNRESET')), false);
  assert.equal(classifyFailure(new Error('session not found')).code, 'session-unrecoverable');
  assert.equal(classifyFailure(new Error('session not found')).mode, 'manual');
  assert.equal(consumesRepairBudget('session-unrecoverable'), false);

  // 独占租约：纪元单调递增、令牌唯一、吊销与过期生效。
  const t0 = new Date('2026-12-14T10:00:00.000Z');
  const lease1 = createLease({ holderAgentId: 'worker', sessionId: 's1', kind: 'work', now: t0, durationMs: 60_000 });
  assert.equal(lease1.epoch, 1);
  assert.equal(isLeaseHeldBy(lease1, lease1.token), true);
  assert.equal(isLeaseExpired(lease1, new Date(t0.getTime() + 30_000)), false);
  assert.equal(isLeaseExpired(lease1, new Date(t0.getTime() + 61_000)), true);
  const revoked = revokeLease(lease1, new Date(t0.getTime() + 10_000), '原会话已停');
  assert.equal(isLeaseHeldBy(revoked, lease1.token), false);
  const lease2 = createLease({ previous: revoked, holderAgentId: 'worker', kind: 'handoff', now: t0, durationMs: 60_000 });
  assert.equal(lease2.epoch, 2);
  assert.notEqual(lease2.token, lease1.token);

  // 最小交接记录与提示词：字段齐全，且剥离 URL 凭据与 API Key/Bearer Token。
  const secretRepo = 'https://alice:ghp_1234567890abcdef1234567890abcdef@gitee.com/org/repo.git';
  const secretError = 'session not found with Authorization: Bearer sk-ant-secret-token-12345678901234567890';
  const task: Task = {
    issueId: 'iss-1', identifier: 'HND-1', title: '交接脱敏', projectId: 'proj-1', projectName: '项目A',
    phase: 'working', repairs: 0, base: 'a'.repeat(40), head: 'b'.repeat(40),
    session: { id: 'orig-1', agentId: 'worker', directory: 'C:/work/orig' },
    reviewed: { base: 'a'.repeat(40), head: 'b'.repeat(40), verdict: 'rework', summary: '带密钥 sk-1234567890abcdefghijklmnop 的测试日志' },
  };
  const handoff = buildHandoffRecord({
    task,
    issue: { id: 'iss-1', identifier: 'HND-1', title: '交接脱敏', projectId: 'proj-1', projectName: '项目A', description: null, priority: 'high', state: 'in_progress', assigneeType: null, assigneeId: null, version: 1 },
    repository: secretRepo,
    worktree: { exists: true, directory: 'C:/work/orig', branch: 'HEAD (detached)', head: 'c'.repeat(40), dirty: true, uncommittedFiles: [' M src/a.ts', '?? scratch.txt'] },
    reconciliation: {
      checkedAt: t0.toISOString(), action: 'handoff', reason: secretError, nextStep: 'reconcile-dirty',
      nextStepDetail: '保留原工作树并核对未提交改动', sessionRunning: false, sessionUnrecoverable: true,
      leaseActive: false, remoteHead: 'd'.repeat(40), remoteMoved: true, recordedHead: 'b'.repeat(40),
      actualHead: 'c'.repeat(40), effectiveHead: 'c'.repeat(40), recordedShaLagged: true,
      remoteContainsDelivery: false, verificationComplete: false, dirty: true,
      uncommittedFiles: [' M src/a.ts', '?? scratch.txt'],
    },
    leaseEpoch: 2,
    reason: secretError,
    now: t0,
  });
  const serialized = JSON.stringify(handoff) + '\n' + formatHandoffPromptSection(handoff);
  assert.ok(!serialized.includes('ghp_1234567890abcdef'), '不得泄露仓库 URL 中的凭据');
  assert.ok(!serialized.includes('sk-ant-secret-token'), '不得泄露 Bearer/API 密钥');
  assert.ok(!serialized.includes('sk-1234567890abcdefghijklmnop'), '不得泄露审核摘要中的密钥');
  assert.ok(handoff.repository.includes('https://gitee.com/org/repo.git'));
  assert.equal(handoff.originalSession.id, 'orig-1');
  assert.equal(handoff.committedSha, 'c'.repeat(40));
  assert.deepEqual(handoff.uncommittedFiles, [' M src/a.ts', '?? scratch.txt']);
  assert.equal(handoff.nextStep, 'reconcile-dirty');

  // HTTP 路由摘要不得泄露 lease.token。
  const db = openDatabase(':memory:');
  const app = Fastify();
  const issues = new IssueService(db);
  const service = new PatrolService({ metrics: fixtureMetrics, db, env: {}, issues: () => issues, eligible: () => true, authorizeOwner: () => undefined });
  try {
    migrateDatabase(db);
    db.sqlite.exec("INSERT INTO teams (id,name,key) VALUES ('team','团队','HND')");
    db.sqlite.exec("INSERT INTO projects (id,name,slug,team_id) VALUES ('proj','项目','p','team')");
    const created = issues.create({ teamId: 'team', projectId: 'proj', title: 'T', state: 'in_progress' });
    db.sqlite.prepare('INSERT INTO automation_patrol_tasks(issue_id,team_id,project_id,phase,data) VALUES (?,?,?,?,?)')
      .run(created.id, 'team', 'proj', 'working', JSON.stringify({ ...task, issueId: created.id, lease: lease2, handoff }));
    registerPatrolRoutes(app, { service: () => service, authorize: () => 'owner', desktop: () => true, dbPath: () => db.path });
    const res = await app.inject({ method: 'GET', url: '/api/automation/patrol/team' });
    assert.equal(res.statusCode, 200);
    const body = res.body;
    assert.ok(!body.includes(lease2.token), 'HTTP 接口绝不暴露 lease.token');
    const summaryTask = res.json().tasks[0];
    assert.equal(summaryTask.lease.epoch, 2);
    assert.equal(summaryTask.handoff.id, handoff.id);
  } finally {
    await app.close();
    await service.close();
    closeDatabase(db);
  }
});

test('原会话仍在运行时绝不交接或新建第二会话', { timeout: 120_000 }, async () => {
  const f = await createFixture({ sessionHandoff: 'allow' });
  try {
    const dir = f.addWorktree('still-running');
    writeFileSync(join(dir, 'wip.txt'), 'still editing');
    f.setBusy(async () => true);
    f.insertTask({ worktree: dir, session: { agentId: 'worker', id: 'original-session', directory: dir } });

    await f.tick();
    const task = f.service.task('team', f.issue.id)!;
    assert.equal(task.phase, 'working');
    assert.equal(task.session?.id, 'original-session');
    assert.equal(task.handoff, undefined);
    assert.equal(f.turns.length, 0, '原会话仍在运行时绝不开第二会话');
    assert.equal(readFileSync(join(dir, 'wip.txt'), 'utf8'), 'still editing', '原工作树保持原样');
  } finally { await f.close(); }
});

test('用户明确禁止新建（配置 forbid 与指令禁止）：只落交接记录、保留脏工作树、零新会话', { timeout: 120_000 }, async () => {
  // 1) 配置 sessionHandoff: 'forbid'
  const f1 = await createFixture({ sessionHandoff: 'forbid' });
  try {
    const dir = f1.addWorktree('forbid-config');
    writeFileSync(join(dir, 'dirty.txt'), 'do not discard me');
    f1.setBusy(async () => { throw new Error('session not found: original-session'); });
    f1.insertTask({ worktree: dir, session: { agentId: 'worker', id: 'original-session', directory: dir } });

    await f1.tick();
    const task = f1.service.task('team', f1.issue.id)!;
    assert.equal(task.phase, 'blocked');
    assert.equal(task.recovery?.mode, 'manual');
    assert.equal(task.recovery?.exhausted, true);
    assert.equal(f1.turns.length, 0, '策略 forbid 时绝不新建会话');
    assert.ok(task.handoff, '应生成最小交接记录');
    assert.equal(task.handoff.status, 'blocked');
    assert.equal(task.handoff.originalSession.id, 'original-session');
    assert.ok(task.handoff.uncommittedFiles.some((line) => line.includes('dirty.txt')));
    assert.equal(readFileSync(join(dir, 'dirty.txt'), 'utf8'), 'do not discard me', '脏改动不得被丢弃或提交');
    assert.equal(git(dir, 'status', '--porcelain').includes('dirty.txt'), true);
  } finally { await f1.close(); }

  // 2) 配置 sessionHandoff: 'allow' 但 instructions 明确禁止新建会话
  const f2 = await createFixture({ sessionHandoff: 'allow', instructions: '严格遵守：禁止自动新建会话，仅允许原会话续跑。' });
  try {
    const dir = f2.addWorktree('forbid-instructions');
    writeFileSync(join(dir, 'keep.txt'), 'untouched dirty file');
    f2.setBusy(async () => { throw new Error('原会话已删除，无法恢复'); });
    f2.insertTask({ worktree: dir, session: { agentId: 'worker', id: 'original-session', directory: dir } });

    await f2.tick();
    const task = f2.service.task('team', f2.issue.id)!;
    assert.equal(task.phase, 'blocked');
    assert.equal(task.recovery?.mode, 'manual');
    assert.equal(f2.turns.length, 0, '用户指令明确禁止时绝不新建会话');
    assert.match(task.blocker?.reason ?? '', /用户指令明确禁止新建会话/);
    assert.equal(readFileSync(join(dir, 'keep.txt'), 'utf8'), 'untouched dirty file');
  } finally { await f2.close(); }
});

test('存在未提交改动时安全接力：保留原工作树与脏改动、注入最小交接记录、新执行器复核交付并通过审核与合并验证', { timeout: 120_000 }, async () => {
  const f = await createFixture({ sessionHandoff: 'allow' });
  try {
    const dir = f.addWorktree('dirty-handoff');
    writeFileSync(join(dir, 'committed.txt'), 'first local commit\n');
    git(dir, 'add', 'committed.txt');
    commit(dir, 'partial work commit');
    const localCommit = git(dir, 'rev-parse', 'HEAD');
    // 保留修改的已跟踪文件 + 未跟踪文件
    writeFileSync(join(dir, 'committed.txt'), 'first local commit\nplus uncommitted edit\n');
    writeFileSync(join(dir, 'untracked-wip.txt'), 'untracked work in progress\n');

    // 原会话报 session not found，但新建的接力会话是健康的。
    f.setBusy(async (id) => {
      if (id === 'original-session') throw new Error('session not found: original-session');
      return false;
    });
    // 不可恢复的原会话归档时也会报 not found，收尾时应安全跳过而不卡死。
    f.setArchive(async (session) => {
      if (session.id === 'original-session') throw new Error('session not found: original-session');
    });

    let dirtyObservedInNewExecutor = false;
    let handoffPromptObserved = '';
    f.setTurn(async (input) => {
      if (input.mode === 'review') {
        f.bumpReviewTurns();
        const [, head, reviewBase] = /"head":"([a-f0-9]+)","base":"([a-f0-9]+)"/.exec(input.prompt)!;
        return {
          session: { id: 'review-1', agentId: input.runner.agentId, directory: input.directory },
          runner: input.runner,
          output: JSON.stringify({ head, base: reviewBase, verdict: 'pass', summary: '接力交付复核与测试通过' }),
        };
      }
      // 断言进入新执行器瞬间：仍在保留的原工作树、脏改动完全未被丢弃或自动提交！
      assert.equal(input.session, undefined, '安全接力应创建新会话而非继续已损坏的原会话');
      assert.equal(input.directory, dir, '必须在保留的原工作树中接力');
      assert.equal(readFileSync(join(dir, 'committed.txt'), 'utf8'), 'first local commit\nplus uncommitted edit\n');
      assert.equal(readFileSync(join(dir, 'untracked-wip.txt'), 'utf8'), 'untracked work in progress\n');
      assert.equal(git(dir, 'rev-parse', 'HEAD'), localCommit, 'Daxe 绝不自动提交或重置原工作树');
      dirtyObservedInNewExecutor = true;
      handoffPromptObserved = input.prompt;
      f.bumpWorkTurns();

      const newSession = { id: 'handoff-session-1', agentId: input.runner.agentId, directory: dir };
      input.onSession(newSession, input.runner);
      input.onStarted(input.runner);
      // 新执行器复核原工作树与未提交改动后干净提交。
      git(dir, 'add', 'committed.txt', 'untracked-wip.txt');
      commit(dir, 'handoff verified delivery');
      return { session: newSession, runner: input.runner, output: '已复核原工作树提交与未提交改动，测试通过并提交。' };
    });

    f.insertTask({
      worktree: dir,
      session: { agentId: 'worker', id: 'original-session', directory: dir },
      lease: createLease({ holderAgentId: 'worker', sessionId: 'original-session', kind: 'work', now: f.now }),
    });

    await f.tick();
    const task = f.service.task('team', f.issue.id)!;
    assert.equal(dirtyObservedInNewExecutor, true);
    assert.match(handoffPromptObserved, /<patrol-handoff>/);
    assert.match(handoffPromptObserved, /original-session/);
    assert.match(handoffPromptObserved, new RegExp(localCommit));
    assert.match(handoffPromptObserved, /committed\.txt/);
    assert.match(handoffPromptObserved, /untracked-wip\.txt/);
    assert.match(handoffPromptObserved, /复核交付完整性并做 Git 差异检查/);

    assert.equal(task.phase, 'done', task.blocker?.reason);
    assert.equal(task.session?.id, 'handoff-session-1');
    assert.ok((task.pastSessions ?? []).some((s) => s.id === 'original-session'));
    assert.equal(task.handoffCount, 1);
    assert.equal(task.handoff?.status, 'completed');
    assert.equal(task.handoff?.originalSession.id, 'original-session');
    assert.equal(task.handoff?.handoffSessionId, 'handoff-session-1');
    assert.ok((task.lease?.epoch ?? 0) >= 2, '接力应切换到递增的新独占租约纪元');
    assert.equal(f.workTurns, 1);
    assert.equal(f.reviewTurns, 1, '新执行器交付仍必须通过审核');
    assert.equal(f.verifications, 1, '新执行器交付仍必须通过完整合并验证');
    assert.ok(f.service.logs('team').some((log) => log.action === '安全接力已启动'));
    assert.ok(f.service.logs('team').some((log) => log.action === '跳过不可恢复原会话归档'));
  } finally { await f.close(); }
});

test('独占租约防止旧执行器迟到回写（迟到 onSession/onStarted/完成回执一律拒绝）', { timeout: 120_000 }, async () => {
  const f = await createFixture({ sessionHandoff: 'allow' });
  try {
    let releaseOldTurn!: () => void;
    let oldCallbacks!: Parameters<PatrolExecution['turn']>[0];
    let oldStarted!: () => void;
    const oldStartedPromise = new Promise<void>((resolve) => { oldStarted = resolve; });

    f.setTurn(async (input) => {
      if (input.mode === 'work' && !oldCallbacks) {
        oldCallbacks = input;
        const oldSession = { id: 'old-session-1', agentId: input.runner.agentId, directory: input.directory };
        input.onSession(oldSession, input.runner);
        input.onStarted(input.runner);
        oldStarted();
        // 模拟旧执行器卡住不返回，直到新执行器已接管租约后才迟到回写。
        await new Promise<void>((resolve) => { releaseOldTurn = resolve; });
        // 迟到触发旧回调与迟到完成回执！
        input.onSession({ id: 'old-session-late', agentId: input.runner.agentId, directory: input.directory }, input.runner);
        input.onStarted(input.runner);
        input.onActivity?.({ kind: 'response', textLength: 12 });
        return { session: oldSession, runner: input.runner, output: '迟到的旧执行器回执' };
      }
      throw new Error('unexpected turn');
    });

    // 启动旧执行器（获取租约纪元 1）
    const tickPromise = f.service.tick('team', true);
    await oldStartedPromise;
    await tickPromise;

    const beforeTakeover = f.service.task('team', f.issue.id)!;
    assert.equal(beforeTakeover.lease?.epoch, 1);
    const oldToken = beforeTakeover.lease!.token;
    assert.equal(f.service.hasActiveLease('team', f.issue.id, oldToken), true);

    // 模拟安全接力已接管独占租约（纪元 2 + 新会话）
    const newLease = createLease({
      previous: revokeLease(beforeTakeover.lease, f.now, '已由新执行器安全接力'),
      holderAgentId: 'worker',
      sessionId: 'new-handoff-session',
      kind: 'handoff',
      now: f.now,
    });
    const newTask: Task = {
      ...beforeTakeover,
      session: { id: 'new-handoff-session', agentId: 'worker', directory: beforeTakeover.worktree! },
      lease: newLease,
    };
    f.db.sqlite.prepare('UPDATE automation_patrol_tasks SET data=? WHERE issue_id=?')
      .run(JSON.stringify(newTask), f.issue.id);

    assert.equal(f.service.hasActiveLease('team', f.issue.id, oldToken), false);
    assert.equal(f.service.hasActiveLease('team', f.issue.id, newLease.token), true);

    // 放行迟到的旧执行器回执并等待其退出。
    releaseOldTurn();
    await f.waitIdle();

    const afterLate = f.service.task('team', f.issue.id)!;
    assert.equal(afterLate.lease?.epoch, 2, '旧执行器不得覆盖新租约');
    assert.equal(afterLate.lease?.token, newLease.token);
    assert.equal(afterLate.session?.id, 'new-handoff-session', '旧执行器迟到回执不得覆盖新会话');
    assert.equal(afterLate.phase, 'working', '旧执行器迟到回执不得篡改阶段');
    const rejections = f.service.logs('team').filter((log) => log.action === '拒绝旧执行器迟到回写');
    assert.ok(rejections.length >= 2, '应记录拒绝旧执行器迟到回写的可观测日志');
  } finally { await f.close(); }
});

test('重启后防止重复接力（运行中接力不重复、dispatching 崩溃不重复、上限后不循环接力）', { timeout: 120_000 }, async () => {
  // 子场景 A：接力会话已派发处于 active 且重启后仍在运行 -> 等待，不开第三会话；
  // 随后该接力会话也不可恢复 -> 命中自动接力上限，转人工阻塞，不开第三会话。
  const f1 = await createFixture({ sessionHandoff: 'allow' });
  try {
    const dir = f1.addWorktree('restart-active');
    f1.insertTask({
      worktree: dir,
      session: { agentId: 'worker', id: 'handoff-session-1', directory: dir },
      pastSessions: [{ agentId: 'worker', id: 'original-session', directory: dir }],
      handoffCount: 1,
      handoff: {
        id: 'handoff-existing', createdAt: at(f1.now, 60_000), status: 'active',
        issue: { id: f1.issue.id, identifier: f1.issue.identifier, title: f1.issue.title, projectId: 'project', projectName: '接力' },
        originalSession: { id: 'original-session', agentId: 'worker', directory: dir },
        repository: f1.repo, worktree: dir, branch: 'dev', base: f1.base,
        uncommittedFiles: [], verificationEvidence: { complete: false, summary: '无' },
        nextStep: 'continue', nextStepDetail: '继续实现', reason: '原会话不存在',
        leaseEpoch: 2, handoffSessionId: 'handoff-session-1', handoffAgentId: 'worker',
      },
      lease: createLease({ previous: { epoch: 1, token: 'old', holderAgentId: 'worker', kind: 'work', acquiredAt: at(f1.now, 120_000), renewedAt: at(f1.now, 120_000), expiresAt: at(f1.now, 60_000), revokedAt: at(f1.now, 60_000) },
        holderAgentId: 'worker', sessionId: 'handoff-session-1', kind: 'handoff', now: f1.now }),
    });
    await f1.restart();
    f1.setBusy(async () => true);
    await f1.tick();
    assert.equal(f1.turns.length, 0, '重启后接力会话仍在运行时绝不重复接力');
    assert.equal(f1.service.task('team', f1.issue.id)?.phase, 'working');

    // 即使接力会话自身随后也不可恢复，也不能无限循环再开第三会话。
    f1.setBusy(async () => { throw new Error('session not found: handoff-session-1'); });
    await f1.tick();
    const blocked = f1.service.task('team', f1.issue.id)!;
    assert.equal(f1.turns.length, 0, '达到自动接力上限后重启也不得重复接力');
    assert.equal(blocked.phase, 'blocked');
    assert.equal(blocked.recovery?.mode, 'manual');
    assert.match(blocked.blocker?.reason ?? '', /重复接力/);
  } finally { await f1.close(); }

  // 子场景 B：接力处于 dispatching（发出创建请求但收到新 sessionId 前进程重启）且无干净交付 -> 转人工防重复接力。
  const f2 = await createFixture({ sessionHandoff: 'allow' });
  try {
    const dir = f2.addWorktree('restart-dispatching');
    f2.insertTask({
      worktree: dir,
      session: undefined,
      pastSessions: [{ agentId: 'worker', id: 'original-session', directory: dir }],
      handoffCount: 1,
      handoff: {
        id: 'handoff-dispatching', createdAt: at(f2.now, 30_000), status: 'dispatching',
        issue: { id: f2.issue.id, identifier: f2.issue.identifier, title: f2.issue.title, projectId: 'project', projectName: '接力' },
        originalSession: { id: 'original-session', agentId: 'worker', directory: dir },
        repository: f2.repo, worktree: dir, branch: 'dev', base: f2.base,
        uncommittedFiles: [], verificationEvidence: { complete: false, summary: '无' },
        nextStep: 'continue', nextStepDetail: '继续实现', reason: '原会话不存在',
        leaseEpoch: 2, handoffAgentId: 'worker',
      },
      lease: createLease({ holderAgentId: 'worker', kind: 'handoff', now: f2.now }),
    });
    await f2.restart();
    await f2.tick();
    const task = f2.service.task('team', f2.issue.id)!;
    assert.equal(f2.turns.length, 0, 'dispatching 重启后未确认是否已创建会话，绝不重复派发');
    assert.equal(task.phase, 'blocked');
    assert.equal(task.recovery?.mode, 'manual');
    assert.match(task.blocker?.reason ?? '', /防止重复接力/);
  } finally { await f2.close(); }
});

test('恢复前对账：推送成功但回执丢失（证据齐全直接补记完成；证据不全先补验证再完成，绝不重复开发）', { timeout: 120_000 }, async () => {
  // 1) 远端已包含交付且审核+验证证据齐全 -> 直接补记完成（零开发、零重复审核/验证）
  const f1 = await createFixture({ sessionHandoff: 'allow' });
  try {
    const dir = f1.addWorktree('pushed-complete');
    writeFileSync(join(dir, 'feature.txt'), 'already pushed to dev\n');
    git(dir, 'add', 'feature.txt');
    commit(dir, 'feature already pushed');
    const deliveredHead = git(dir, 'rev-parse', 'HEAD');
    git(dir, 'push', 'origin', `${deliveredHead}:refs/heads/dev`);

    f1.setBusy(async () => false);
    f1.insertTask({
      phase: 'working',
      worktree: dir,
      head: undefined, // 回执丢失，task.head 甚至还没记下来，但工作树实际 HEAD 已推进并入远端！
      session: { agentId: 'worker', id: 'original-session', directory: dir },
      reviewed: { base: f1.base, head: deliveredHead, verdict: 'pass', summary: '已审核通过' },
      trace: {
        acceptedAt: at(f1.now, 120_000),
        lastActivityAt: at(f1.now, 10_000),
        verification: { status: 'passed', startedAt: at(f1.now, 30_000), finishedAt: at(f1.now, 10_000), detail: 'verify passed' },
      },
    });

    await f1.tick();
    const task = f1.service.task('team', f1.issue.id)!;
    assert.equal(task.phase, 'done', task.blocker?.reason);
    assert.equal(task.head, deliveredHead);
    assert.equal(task.mergedSha, deliveredHead);
    assert.equal(task.reconciliation?.action, 'complete');
    assert.equal(task.reconciliation?.verificationComplete, true);
    assert.equal(f1.workTurns, 0, '远端已包含且证据齐全不得重复开发');
    assert.equal(f1.reviewTurns, 0, '证据齐全不得重复审核');
    assert.equal(f1.verifications, 0, '证据齐全不得重复验证');
    assert.ok(f1.service.logs('team').some((log) => log.action === '恢复前对账补记完成'));
  } finally { await f1.close(); }

  // 2) 远端已包含交付，但验证证据不全（缺少 verification passed）-> 绝不直接补记完成，必须补齐验证后再完成！
  const f2 = await createFixture({ sessionHandoff: 'allow' });
  try {
    const dir = f2.addWorktree('pushed-unverified');
    writeFileSync(join(dir, 'feature2.txt'), 'pushed without verification receipt\n');
    git(dir, 'add', 'feature2.txt');
    commit(dir, 'feature pushed without verification');
    const deliveredHead = git(dir, 'rev-parse', 'HEAD');
    git(dir, 'push', 'origin', `${deliveredHead}:refs/heads/dev`);

    f2.setBusy(async () => false);
    f2.insertTask({
      phase: 'working',
      worktree: dir,
      head: deliveredHead,
      session: { agentId: 'worker', id: 'original-session', directory: dir },
      reviewed: { base: f2.base, head: deliveredHead, verdict: 'pass', summary: '审核通过但尚未合并验证' },
      trace: { acceptedAt: at(f2.now, 120_000), lastActivityAt: at(f2.now, 10_000) },
    });

    await f2.tick();
    const task = f2.service.task('team', f2.issue.id)!;
    assert.equal(task.phase, 'done', task.blocker?.reason);
    assert.equal(task.reconciliation?.action, 'verify');
    assert.equal(task.reconciliation?.verificationComplete, false);
    assert.equal(f2.workTurns, 0, '已有远端交付不得重复开发');
    assert.equal(f2.verifications, 1, '验证证据不全时必须先补跑完整验证才可补记完成');
    assert.ok(f2.service.logs('team').some((log) => log.action === '远端交付补验通过'));
  } finally { await f2.close(); }
});

test('恢复前对账：远端前移 + 记录 SHA 落后时核实最新交付，直接恢复到审核与合并验证，不重复开发', { timeout: 120_000 }, async () => {
  const f = await createFixture({ sessionHandoff: 'allow' });
  try {
    // 1) 原工作树先有旧提交 C1（task.head 落后指向 C1），再有新提交 C2（包含最新目标改动）
    const dir = f.addWorktree('lagged-sha');
    writeFileSync(join(dir, 'part1.txt'), 'step 1\n');
    git(dir, 'add', 'part1.txt');
    commit(dir, 'step 1 commit');
    const c1 = git(dir, 'rev-parse', 'HEAD');

    writeFileSync(join(dir, 'part2.txt'), 'step 2 target delivery\n');
    git(dir, 'add', 'part2.txt');
    commit(dir, 'step 2 complete delivery');
    const c2 = git(dir, 'rev-parse', 'HEAD');

    // 2) 同时远端 origin/dev 前移（其他无关改动合入 dev）
    const otherDir = f.addWorktree('other-dev-advance');
    writeFileSync(join(otherDir, 'other-team.txt'), 'remote advanced\n');
    git(otherDir, 'add', 'other-team.txt');
    commit(otherDir, 'remote dev moved forward');
    const advancedRemote = git(otherDir, 'rev-parse', 'HEAD');
    git(otherDir, 'push', 'origin', `${advancedRemote}:refs/heads/dev`);

    // 即使原会话已经不可恢复，只要工作树已有干净最新交付 C2，也应直接进入审核与合并，不重复开发、不新建接力开发会话！
    f.setBusy(async () => { throw new Error('session not found: original-session'); });
    f.setArchive(async (session) => {
      if (session.id === 'original-session') throw new Error('session not found: original-session');
    });
    f.insertTask({
      phase: 'working',
      worktree: dir,
      head: c1, // 记录的 SHA 落后于实际工作树 HEAD (c2)
      session: { agentId: 'worker', id: 'original-session', directory: dir },
    });

    await f.tick();
    const task = f.service.task('team', f.issue.id)!;
    assert.equal(task.phase, 'done', task.blocker?.reason);
    assert.equal(task.head, c2, '应核实并采用最新的工作树提交 C2');
    assert.equal(task.reconciliation?.recordedShaLagged, true);
    assert.equal(task.reconciliation?.remoteMoved, true);
    assert.equal(task.reconciliation?.action, 'review');
    assert.equal(f.workTurns, 0, '已有干净交付必须跳过重复开发');
    assert.equal(f.reviewTurns, 1, '应按前移后的远端基线审核最新交付 C2');
    assert.equal(f.verifications, 1, '应运行完整合并验证');
    const finalRemote = git(f.remote, 'rev-parse', 'refs/heads/dev');
    assert.equal(git(f.remote, 'merge-base', c2, finalRemote), c2, '最新交付 C2 已合入前移后的远端 dev');
    assert.equal(git(f.remote, 'merge-base', advancedRemote, finalRemote), advancedRemote, '远端前移提交被完整保留');
  } finally { await f.close(); }
});

test('恢复前对账：存在未提交改动且原会话可恢复时优先续跑原会话，绝不重置或丢失脏文件', { timeout: 120_000 }, async () => {
  const f = await createFixture({ sessionHandoff: 'allow' });
  try {
    const dir = f.addWorktree('dirty-resume-original');
    writeFileSync(join(dir, 'wip-feature.ts'), 'export const pending = true;\n');

    f.setBusy(async () => false);
    let resumedSessionId: string | undefined;
    f.setTurn(async (input) => {
      if (input.mode === 'review') {
        f.bumpReviewTurns();
        const [, head, reviewBase] = /"head":"([a-f0-9]+)","base":"([a-f0-9]+)"/.exec(input.prompt)!;
        return {
          session: { id: 'review-orig', agentId: input.runner.agentId, directory: input.directory },
          runner: input.runner,
          output: JSON.stringify({ head, base: reviewBase, verdict: 'pass', summary: '原会话续跑交付通过' }),
        };
      }
      resumedSessionId = input.session?.id;
      assert.equal(readFileSync(join(dir, 'wip-feature.ts'), 'utf8'), 'export const pending = true;\n', '续跑前未提交文件必须原样保留');
      f.bumpWorkTurns();
      input.onSession(input.session!, input.runner);
      input.onStarted(input.runner);
      git(dir, 'add', 'wip-feature.ts');
      commit(dir, 'finish wip in original session');
      return { session: input.session!, runner: input.runner, output: '原会话续跑完成并提交。' };
    });

    const firstFailure = {
      code: 'session-interrupted' as const, mode: 'auto' as const,
      summary: '上次操作中断', suggestion: '先对账再续跑', at: at(f.now, 60_000), attempt: 1,
    };
    f.insertTask({
      phase: 'blocked',
      worktree: dir,
      session: { agentId: 'worker', id: 'original-session', directory: dir },
      blocker: {
        reason: '上次操作中断，原会话状态待核实', suggestion: '核对工作树后恢复',
        resume: 'rework', at: at(f.now, 60_000), code: 'session-interrupted', mode: 'auto', attempts: 1,
        nextRetryAt: at(f.now, 0),
      },
      recovery: {
        code: 'session-interrupted', mode: 'auto', attempts: 1,
        first: firstFailure, last: firstFailure, nextRetryAt: at(f.now, 0),
      },
    });

    await f.tick();
    const task = f.service.task('team', f.issue.id)!;
    assert.equal(resumedSessionId, 'original-session', '原会话可恢复时必须优先原会话续跑，而非新建第二会话');
    assert.equal(task.reconciliation?.action, 'resume-original');
    assert.equal(task.reconciliation?.dirty, true);
    assert.equal(task.reconciliation?.nextStep, 'reconcile-dirty');
    assert.equal(task.handoffCount ?? 0, 0, '未触发接力');
    assert.equal(task.phase, 'done', task.blocker?.reason);
    assert.equal(f.reviewTurns, 1);
    assert.equal(f.verifications, 1);
  } finally { await f.close(); }
});

test('优先尝试续跑原会话；续跑瞬间报不可恢复时在原工作树安全接力并通过复核与合并验证', { timeout: 120_000 }, async () => {
  const f = await createFixture({ sessionHandoff: 'allow' });
  try {
    const dir = f.addWorktree('runtime-fallback');
    writeFileSync(join(dir, 'draft.ts'), 'export const draft = 1;\n');
    // 探测阶段原会话未报不可恢复，因此必须先尝试续跑原会话；真正续跑时才抛出不可恢复错误。
    f.setBusy(async () => false);
    f.setArchive(async (session) => {
      if (session.id === 'original-session') throw new Error('session not found: original-session');
    });

    const attemptedSessions: Array<string | undefined> = [];
    f.setTurn(async (input) => {
      if (input.mode === 'review') {
        f.bumpReviewTurns();
        const [, head, reviewBase] = /"head":"([a-f0-9]+)","base":"([a-f0-9]+)"/.exec(input.prompt)!;
        return {
          session: { id: 'review-rt', agentId: input.runner.agentId, directory: input.directory },
          runner: input.runner,
          output: JSON.stringify({ head, base: reviewBase, verdict: 'pass', summary: '运行时接力复核通过' }),
        };
      }
      attemptedSessions.push(input.session?.id);
      if (input.session?.id === 'original-session') {
        throw new Error('cannot resume session: original-session expired');
      }
      assert.equal(input.directory, dir, '接力必须保留原工作树');
      assert.equal(readFileSync(join(dir, 'draft.ts'), 'utf8'), 'export const draft = 1;\n', '未提交文件必须保留');
      assert.match(input.prompt, /<patrol-handoff>/);
      f.bumpWorkTurns();
      const next = { id: 'handoff-runtime-1', agentId: input.runner.agentId, directory: dir };
      input.onSession(next, input.runner);
      input.onStarted(input.runner);
      git(dir, 'add', 'draft.ts');
      commit(dir, 'runtime handoff delivery');
      return { session: next, runner: input.runner, output: '已完成复核交付与测试并提交完整 SHA。' };
    });

    const firstFailure = {
      code: 'session-interrupted' as const, mode: 'auto' as const,
      summary: '上次操作中断', suggestion: '重试', at: at(f.now, 60_000), attempt: 1,
    };
    f.insertTask({
      phase: 'blocked',
      worktree: dir,
      session: { agentId: 'worker', id: 'original-session', directory: dir },
      blocker: {
        reason: '上次操作中断，原会话状态待核实', suggestion: '核对后恢复',
        resume: 'rework', at: at(f.now, 60_000), code: 'session-interrupted', mode: 'auto', attempts: 1,
        nextRetryAt: at(f.now, 0),
      },
      recovery: {
        code: 'session-interrupted', mode: 'auto', attempts: 1,
        first: firstFailure, last: firstFailure, nextRetryAt: at(f.now, 0),
      },
    });

    await f.tick();
    const task = f.service.task('team', f.issue.id)!;
    assert.deepEqual(attemptedSessions, ['original-session', undefined], '应先尝试续跑原会话，失败后再安全新建接力会话');
    assert.equal(task.phase, 'done', task.blocker?.reason);
    assert.equal(task.session?.id, 'handoff-runtime-1');
    assert.equal(task.handoff?.status, 'completed');
    assert.equal(task.handoffCount, 1);
    assert.equal(f.workTurns, 1);
    assert.equal(f.reviewTurns, 1);
    assert.equal(f.verifications, 1);
  } finally { await f.close(); }
});
});
