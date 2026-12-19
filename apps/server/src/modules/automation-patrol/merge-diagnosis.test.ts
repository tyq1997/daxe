import { diagnosisKey as scopedKey } from './merge-diagnosis.ts';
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
import { Settings, type BaselineDiagnosis } from './contracts.ts';
import type { PatrolExecution } from './execution.ts';
import { baselineIssueGroups, compareMergeFailure, diagnoseMergeFailure, normalizeFailureText, parseFailureEvidence } from './merge-diagnosis.ts';
import { contains, installFailureDetail, PatrolMergeTestFailure, verificationScope, verifyMergedProject } from './repository.ts';
import { PatrolService } from './service.ts';
import { taskSummary } from './task-view.ts';
import { fixtureMetrics } from './capacity-fixture.test-support.ts';

const git = (cwd: string, ...args: string[]) =>
  execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();

const tapFailure = (name: string, detail: string, location = '/tmp/a/check.ts:4:3') => `not ok 1 - ${name}
  ---
  duration_ms: 3
  location: '${location}'
  error: |-
    ${detail}
  ...
`;

const baselineOf = (evidence: ReturnType<typeof parseFailureEvidence>,
  outcome: BaselineDiagnosis['outcome'] = 'red'): BaselineDiagnosis => ({
  key: 'diagnosis-key', repositoryKey: 'example/repo', base: 'a'.repeat(40), environment: 'env',
  outcome, evidence, cached: false, at: '2026-12-12T00:00:00.000Z',
});

function makeRepository(root: string, name: string, value: number) {
  const repo = join(root, name), remote = join(root, name + '.git');
  git(root, 'init', '--bare', remote);
  git(root, 'init', '--initial-branch=dev', repo);
  git(repo, 'config', 'user.name', 'Test');
  git(repo, 'config', 'user.email', 'test@example.test');
  writeFileSync(join(repo, 'package.json'), JSON.stringify({
    name, version: '1.0.0', packageManager: 'pnpm@10.34.9', scripts: { test: 'node check.cjs' },
  }));
  writeFileSync(join(repo, 'pnpm-lock.yaml'),
    "lockfileVersion: '9.0'\n\nsettings:\n  autoInstallPeers: true\n  excludeLinksFromLockfile: false\n\nimporters:\n\n  .: {}\n");
  writeFileSync(join(repo, 'check.cjs'),
    "const assert=require('node:assert/strict')\nassert.equal(require('./value.cjs'),1,'baseline value must be 1')\n");
  writeFileSync(join(repo, 'value.cjs'), `module.exports = ${value}\n`);
  git(repo, 'add', '.');
  git(repo, 'commit', '-m', 'baseline');
  git(repo, 'remote', 'add', 'origin', remote);
  git(repo, 'push', 'origin', 'dev');
  return { repo, remote, base: git(repo, 'rev-parse', 'HEAD') };
}

test('规范化错误与测试名：路径、耗时不同仍视为同一基线失败', () => {
  const baseline = parseFailureEvidence(tapFailure('fails on dev', 'Expected values to be strictly equal:\n0 !== 1',
    'C:\\work\\a\\check.ts:4:3'));
  const same = parseFailureEvidence(tapFailure('fails on dev', 'Expected values to be strictly equal:\n0 !== 1',
    'D:\\work\\b\\check.ts:19:7'));
  const different = parseFailureEvidence(tapFailure('fails on dev', 'Expected values to be strictly equal:\n1 !== 2'));
  const extra = parseFailureEvidence(tapFailure('fails on dev', '0 !== 1') +
    tapFailure('new regression', '1 !== 2'));
  assert.deepEqual(baseline.testNames, ['fails on dev']);
  assert.match(baseline.errors[0]?.signature ?? '', /0 !== 1$/);
  assert.deepEqual(compareMergeFailure(same, baselineOf(baseline)), {
    verdict: 'baseline', matchedTests: ['fails on dev'], candidateOnlyTests: [], matchedErrors: 1, baselineOnlyErrors: 0,
  });
  assert.equal(compareMergeFailure(different, baselineOf(baseline)).verdict, 'candidate');
  assert.equal(compareMergeFailure(parseFailureEvidence('not ok 1 - fails on dev\n'), baselineOf(baseline)).verdict,
    'candidate', '候选缺错误正文时不得只凭同名归因基线');
  const both = compareMergeFailure(extra, baselineOf(baseline));
  assert.equal(both.verdict, 'candidate', '两边各有不同错误时必须按候选回归处理');
  assert.deepEqual(both.candidateOnlyTests, ['new regression']);
  assert.equal(compareMergeFailure(same, baselineOf(baseline, 'green')).verdict, 'candidate');
  assert.equal(compareMergeFailure(same, baselineOf(baseline, 'environment')).verdict, 'environment');
  assert.equal(normalizeFailureText('at C:\\a\\x.ts:1:2 (3ms)'), normalizeFailureText('at D:\\b\\y.ts:9:8 (4ms)'));
  const vitest = (detail: string, root = 'C:/work/a') =>
    ` FAIL  ${root}/test/check.test.ts > group > fails on dev\nAssertionError: ${detail}\n`;
  const vitestBaseline = parseFailureEvidence(vitest('expected 1 to be 2', 'C:/work/a'));
  const vitestSame = parseFailureEvidence(vitest('expected 1 to be 2', 'D:/work/b'));
  const vitestCandidate = parseFailureEvidence(vitest('expected 1 to be 3'));
  assert.equal(compareMergeFailure(vitestSame, baselineOf(vitestBaseline)).verdict, 'baseline');
  assert.equal(compareMergeFailure(vitestCandidate, baselineOf(vitestBaseline)).verdict, 'candidate',
    '同一用例断言值不同仍是候选回归');
  const typecheck = (file: string, detail: string) => `${file}(1,2): error TS2345: ${detail}\n`;
  const typeBaseline = parseFailureEvidence(typecheck('C:\\a\\x.ts', 'Type X is not assignable'));
  const typeSame = parseFailureEvidence(typecheck('D:\\b\\y.ts', 'Type X is not assignable'));
  assert.equal(compareMergeFailure(typeSame, baselineOf(typeBaseline)).verdict, 'baseline');
});

test('只有 pnpm 安装横幅时不归因基线或交付，保留退出原因并跳过无意义的基线重跑', async (t) => {
  const stdout = 'Scope: all 10 workspace projects\nLockfile is up to date, resolution step is skipped';
  const prefix = '依赖安装失败（pnpm install）：';
  const legacy = parseFailureEvidence(prefix + stdout);
  const detail = installFailureDetail({ stdout, code: 1, signal: 'SIGTERM', message: '子进程被终止' });
  assert.match(detail, /子进程被终止\n进程退出（code=1, signal=SIGTERM）/);
  const current = parseFailureEvidence(prefix + detail);
  assert.equal(compareMergeFailure(legacy, baselineOf(legacy)).verdict, 'environment');
  assert.equal(compareMergeFailure(current, baselineOf(legacy, 'green')).verdict, 'environment');
  assert.deepEqual(baselineIssueGroups(legacy), []);
  const repo = mkdtempSync(join(tmpdir(), 'daxe-install-diagnosis-'));
  t.after(() => rmSync(repo, { recursive: true, force: true, maxRetries: 5 }));
  git(repo, 'init');
  git(repo, 'remote', 'add', 'origin', repo);
  const diagnosis = await diagnoseMergeFailure({
    repo, root: repo, base: 'a'.repeat(40), candidate: new PatrolMergeTestFailure('a'.repeat(40), prefix + detail),
    restore: () => assert.fail('不能复用旧的假基线失败'),
    verify: async () => assert.fail('缺少可比的安装证据时不创建第二次验证'),
  });
  assert.equal(diagnosis.verdict, 'environment');
  assert.deepEqual(diagnosis.baselineIssues, []);
});

test('锁文件错误仍可对照，不能拿另一个阶段的同名错误解释安装失败', () => {
  const line = 'ERR_PNPM_OUTDATED_LOCKFILE Cannot install with frozen-lockfile';
  const manifest = parseFailureEvidence('依赖安装失败（pnpm install）：' + line);
  assert.equal(compareMergeFailure(manifest, baselineOf(manifest)).verdict, 'baseline');
  assert.equal(compareMergeFailure(manifest, baselineOf(manifest, 'green')).verdict, 'candidate');
  assert.equal(compareMergeFailure(manifest, baselineOf(parseFailureEvidence(line))).verdict, 'candidate');
});

test('同类基线错误聚合成一条修复记录，并保留受影响用例', () => {
  const evidence = parseFailureEvidence(tapFailure('first', 'boom') + tapFailure('second', 'boom'));
  assert.deepEqual(baselineIssueGroups(evidence).map(({ tests }) => tests), [['first', 'second']]);
});

test('基线已红且候选失败可被基线解释时共用一个诊断、不发回原会话；基线修复后自动重验', { timeout: 170_000 }, async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'daxe-merge-diagnosis-'));
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
  const a = makeRepository(root, 'repo-a', 0);
  const b = makeRepository(root, 'repo-b', 1);
  const dbDir = join(root, 'data');
  mkdirSync(dbDir);
  const db = openDatabase(join(dbDir, 'test.db'));
  migrateDatabase(db);
  db.sqlite.prepare("INSERT INTO teams (id,name,key) VALUES ('team','验收','MRG')").run();
  for (const project of ['project-a', 'project-b']) {
    db.sqlite.prepare("INSERT INTO projects (id,name,slug,team_id) VALUES (?,?,?,'team')").run(project, project, project);
  }
  db.sqlite.prepare("INSERT INTO agents (id,name,adapter_type,team_id,enabled) VALUES ('worker','worker','external','team',1)").run();
  const issues = new IssueService(db);
  const issueA = issues.create({ teamId: 'team', title: '基线已红 A1', projectId: 'project-a', state: 'todo' });
  const issueB = issues.create({ teamId: 'team', title: '基线已红 A2', projectId: 'project-a', state: 'todo' });
  const issueC = issues.create({ teamId: 'team', title: '另一个仓库继续', projectId: 'project-b', state: 'todo' });
  const turns: Array<{ mode: string; session?: string; issue: string; baselineRepair: boolean }> = [];
  let validations = 0;
  const execution: Pick<PatrolExecution, 'agent' | 'models' | 'list' | 'turn' | 'archive'> = {
    agent: (id) => id === 'worker' ? { id, name: id, adapterType: 'external', adapterConfig: '{}', command: null,
      args: '[]', cwd: null, deviceId: null, teamId: 'team', env: '{}', enabled: 1, modelRef: null } : undefined,
    models: async () => ({ models: [{ id: 'flash', label: 'Flash', efforts: [] }] }),
    list: async () => [],
    archive: async () => undefined,
    turn: async (turn) => {
      const baselineRepair = turn.prompt.includes('自身验证未通过');
      turns.push({ mode: turn.mode, session: turn.session?.id, issue: turn.issue.id, baselineRepair });
      const session = turn.session ?? { id: 'session-' + turns.length, directory: turn.directory, agentId: turn.runner.agentId };
      const runner = { ...turn.runner, model: turn.runner.model ?? 'flash' };
      turn.onSession(session, runner);
      turn.onStarted(runner);
      if (turn.mode === 'work') {
        writeFileSync(join(turn.directory, 'delivery-' + turn.issue.id + '.txt'), 'delivered');
        git(turn.directory, 'add', '.');
        git(turn.directory, '-c', 'user.name=Test', '-c', 'user.email=test@example.test',
          'commit', '-m', 'deliver ' + turn.issue.identifier);
      }
      return { session, runner, output: '已提交完整 SHA 和测试结果。' };
    },
  };
  const service = new PatrolService({ metrics: fixtureMetrics, db, env: {}, issues: () => issues, eligible: () => true,
    authorizeOwner: () => undefined, workspace: () => root, execution,
    verifyMerge: async (path, base, signal) => { validations++; await verifyMergedProject(path, base, signal); } });
  const ids = [issueA.id, issueB.id, issueC.id];
  const waitIdle = async () => {
    const deadline = Date.now() + 120_000;
    while (ids.some((id) => service.isProcessing(id)) && Date.now() < deadline) await delay(40);
    assert.equal(ids.some((id) => service.isProcessing(id)), false);
  };
  try {
    service.save('team', 'owner', Settings.parse({ enabled: true, dispatch: { agentId: 'worker' }, reviewer: null,
      projects: ['project-a', 'project-b'], syncLinear: false,
      capacity: { automatic: false, teamLimit: 2 },
      repositories: [{ projectId: 'project-a', address: a.repo }, { projectId: 'project-b', address: b.repo }] }));
    await service.tick('team', true);
    await waitIdle();

    const taskA = service.task('team', issueA.id)!;
    const taskB = service.task('team', issueB.id)!;
    assert.equal(taskA.phase, 'approved', taskA.blocker?.reason);
    assert.equal(taskB.phase, 'approved', taskB.blocker?.reason);
    assert.equal(taskA.mergeDiagnosis?.verdict, 'baseline');
    assert.equal(taskB.mergeDiagnosis?.verdict, 'baseline');
    assert.deepEqual(taskA.mergeDiagnosis?.candidateOnlyTests, []);
    const taskC = service.task('team', issueC.id);
    assert.equal(taskC?.phase, 'done', taskC?.blocker?.reason ?? '另一个仓库不被基线失败串行阻塞');
    assert.equal(git(a.remote, 'rev-parse', 'refs/heads/dev'), a.base, '完整验证未通过绝不推送');
    assert.notEqual(git(b.remote, 'rev-parse', 'refs/heads/dev'), b.base);
    const issueTurns = turns.filter((item) => !item.baselineRepair);
    const baselineRepairTurns = turns.filter((item) => item.baselineRepair);
    assert.equal(issueTurns.length, 3, '两个基线失败事项都不得发回原会话');
    assert.ok(baselineRepairTurns.length <= 1, '同基线最多触发一次自动基线修复');
    assert.deepEqual(issueTurns.map(({ mode }) => mode), ['work', 'work', 'work']);
    assert.ok(validations >= 4, '至少包含三次候选验证 + 一次共享基线诊断');
    const rows = db.sqlite.prepare('SELECT id,status,test_names,affected FROM automation_patrol_baseline_issues')
      .all() as Array<{ id: string; status: string; test_names: string; affected: string }>;
    assert.equal(rows.length, 1, '同类基线错误只保留一条修复记录');
    assert.equal(rows[0]?.status, 'open');
    assert.deepEqual(JSON.parse(rows[0]!.affected).map(({ issueId }: { issueId: string }) => issueId).sort(),
      [issueA.id, issueB.id].sort());
    assert.ok(service.logs('team').some(({ action }) => action === '合并验证命中既有基线失败，未发回原会话'));
    assert.ok(!service.logs('team').some(({ action }) => action === '合并需要返修'));

    // 修复 dev 基线后，不重新创建执行会话，下一轮按新 dev 自动重验两条受影响事项。
    writeFileSync(join(a.repo, 'value.cjs'), 'module.exports = 1\n');
    git(a.repo, 'add', 'value.cjs');
    git(a.repo, '-c', 'user.name=Test', '-c', 'user.email=test@example.test', 'commit', '-m', 'fix dev baseline');
    git(a.repo, 'push', 'origin', 'dev');
    const fixed = git(a.repo, 'rev-parse', 'HEAD');
    await service.tick('team', true);
    await waitIdle();
    assert.equal(service.task('team', issueA.id)?.phase, 'done');
    assert.equal(service.task('team', issueB.id)?.phase, 'done');
    assert.equal(turns.filter((item) => !item.baselineRepair).length, 3, '基线修复后应复用原交付重新排队验证，而不是重新执行事项');
    const merged = git(a.remote, 'rev-parse', 'refs/heads/dev');
    assert.notEqual(merged, fixed);
    assert.equal(await contains(a.repo, fixed, merged), true);
    const resolved = db.sqlite.prepare('SELECT status,resolved_sha FROM automation_patrol_baseline_issues').get() as
      { status: string; resolved_sha: string };
    assert.equal(resolved.status, 'resolved');
    assert.ok(resolved.resolved_sha);
    assert.ok(service.logs('team').some(({ action }) => action === 'dev 基线已更新，自动排队重验'));
  } finally {
    await service.close();
    closeDatabase(db);
  }
});

test('验证范围忽略普通文档，失败文件参与诊断缓存键，根配置和未知变更仍需全量', () => {
  assert.equal(verificationScope(['docs/plan.md', 'CHANGELOG.md']), 'docs-only');
  assert.equal(verificationScope(['docs/plan.md', 'apps/server/src/app.ts']), 'apps/server');
  assert.equal(verificationScope(['scripts/verify.mjs', 'apps/web/src/main.ts']), undefined);
  assert.equal(verificationScope(['packages/core/src/index.ts']), undefined);
  assert.equal(verificationScope([]), undefined);
  const key = (file: string) => scopedKey('demo', 'base', 'verify', [file]).key;
  assert.notEqual(key('first.test.ts'), key('second.test.ts'));
  assert.notEqual(key('first.test.ts'), scopedKey('demo', 'base', 'verify').key);
});

test('合并验证失败后连续持有验证名额先完成基线诊断，不被排队中的下一项抢占', { timeout: 60_000 }, async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'daex-merge-hold-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const repoFixture = makeRepository(root, 'hold-a', 0);
  const db = openDatabase(join(root, 'app.db'));
  migrateDatabase(db);
  db.sqlite.prepare("INSERT INTO teams (id,name,key) VALUES ('team','Team','TEA')").run();
  db.sqlite.prepare("INSERT INTO projects (id,name,slug,team_id) VALUES ('project-a','project-a','project-a','team')").run();
  db.sqlite.prepare("INSERT INTO agents (id,name,adapter_type,team_id,enabled) VALUES ('worker','worker','external','team',1)").run();
  const issues = new IssueService(db);
  const issueA = issues.create({ teamId: 'team', title: '排队合并 A', projectId: 'project-a', state: 'todo' });
  const issueB = issues.create({ teamId: 'team', title: '排队合并 B', projectId: 'project-a', state: 'todo' });

  const makeDelivery = (name: string) => {
    const dir = join(root, 'wt-' + name);
    git(repoFixture.repo, 'worktree', 'add', '--detach', dir, repoFixture.base);
    writeFileSync(join(dir, name + '.txt'), name);
    git(dir, 'add', '.');
    git(dir, '-c', 'user.name=Test', '-c', 'user.email=test@example.test', 'commit', '-m', 'deliver ' + name);
    return { dir, head: git(dir, 'rev-parse', 'HEAD') };
  };
  const delA = makeDelivery('delivery-a');
  const delB = makeDelivery('delivery-b');

  const events: string[] = [];
  const execution: Pick<PatrolExecution, 'agent' | 'models' | 'list' | 'turn' | 'archive'> = {
    agent: (id) => id === 'worker' ? { id, name: id, adapterType: 'external', adapterConfig: '{}', command: null,
      args: '[]', cwd: null, deviceId: null, teamId: 'team', env: '{}', enabled: 1, modelRef: null } : undefined,
    models: async () => ({ models: [{ id: 'flash', label: 'Flash', efforts: [] }] }),
    list: async () => [],
    archive: async () => undefined,
    turn: async (turn) => ({
      session: turn.session ?? { id: 's-1', directory: turn.directory, agentId: turn.runner.agentId },
      runner: { ...turn.runner, model: 'flash' },
      output: 'ok',
    }),
  };
  const service = new PatrolService({
    metrics: fixtureMetrics, db, env: {}, issues: () => issues, eligible: () => true,
    authorizeOwner: () => undefined, workspace: () => root, execution,
    verifyMerge: async (path, base) => {
      const head = git(path, 'rev-parse', 'HEAD');
      if (head === base) {
        events.push('diagnose');
        await delay(80);
        throw new PatrolMergeTestFailure(base, tapFailure('baseline check', 'expected 1 got 2'), { command: 'npm run test' });
      }
      const files = git(path, 'diff', '--name-only', base, head);
      events.push(files.includes('delivery-a.txt') ? 'verify:A' : 'verify:B');
      await delay(80);
      throw new PatrolMergeTestFailure(base, tapFailure('baseline check', 'expected 1 got 2'), { command: 'npm run test' });
    },
  });
  try {
    service.save('team', 'owner', Settings.parse({
      enabled: true, dispatch: { agentId: 'worker' }, reviewer: null,
      projects: ['project-a'], syncLinear: false,
      capacity: { automatic: false, teamLimit: 2 },
      repositories: [{ projectId: 'project-a', address: repoFixture.repo }],
    }));
    const insertApproved = (issue: typeof issueA, del: { dir: string; head: string }) => {
      const task = {
        issueId: issue.id, identifier: issue.identifier, title: issue.title,
        projectId: 'project-a', projectName: 'project-a', phase: 'approved',
        repairs: 0, base: repoFixture.base, head: del.head, worktree: del.dir,
        reviewed: { base: repoFixture.base, head: del.head, verdict: 'pass', summary: 'ok' },
      };
      db.sqlite.prepare('INSERT INTO automation_patrol_tasks (issue_id,team_id,project_id,phase,data) VALUES (?,?,?,?,?)')
        .run(issue.id, 'team', 'project-a', 'approved', JSON.stringify(task));
    };
    insertApproved(issueA, delA);
    insertApproved(issueB, delB);

    await service.tick('team', true);
    const deadline = Date.now() + 30_000;
    while ((service.isProcessing(issueA.id) || service.isProcessing(issueB.id)) && Date.now() < deadline) await delay(30);
    assert.equal(service.isProcessing(issueA.id), false);
    assert.equal(service.isProcessing(issueB.id), false);
    assert.ok(events.length >= 2, `期望至少有一次候选验证与一次基线诊断，实际：${JSON.stringify(events)}`);
    assert.match(events[0]!, /^verify:[AB]$/);
    assert.equal(events[1], 'diagnose', `首项验证失败后必须先完成基线诊断，再轮到下一项验证；实际顺序：${JSON.stringify(events)}`);
  } finally {
    await service.close();
    closeDatabase(db);
  }
});

test('进程重启清理残留 :build 租约与 running 验证状态，并保留已审交付不被误报验证中', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'daex-restart-verify-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const db = openDatabase(join(root, 'app.db'));
  migrateDatabase(db);
  db.sqlite.prepare("INSERT INTO teams (id,name,key) VALUES ('team','Team','TEA')").run();
  db.sqlite.prepare("INSERT INTO projects (id,name,slug,team_id) VALUES ('project-a','project-a','project-a','team')").run();
  db.sqlite.prepare("INSERT INTO agents (id,name,adapter_type,team_id,enabled) VALUES ('worker','worker','external','team',1)").run();
  const issues = new IssueService(db);
  const issue = issues.create({ teamId: 'team', title: '重启残留验证状态', projectId: 'project-a', state: 'todo' });
  const now = new Date('2026-12-18T10:00:00.000Z');
  const service = new PatrolService({
    metrics: fixtureMetrics, db, env: {}, issues: () => issues, eligible: () => true,
    authorizeOwner: () => undefined, workspace: () => root, now: () => now,
  });
  try {
    const saved = service.save('team', 'owner', Settings.parse({
      enabled: true, dispatch: { agentId: 'worker' }, reviewer: null,
      projects: ['project-a'], syncLinear: false,
    }));
    const head = 'b'.repeat(40);
    const base = 'a'.repeat(40);
    const staleTask = {
      issueId: issue.id, identifier: issue.identifier, title: issue.title,
      patrolId: saved.id, projectId: 'project-a', projectName: 'project-a',
      phase: 'approved', repairs: 0, base, head,
      reviewed: { base, head, verdict: 'pass', summary: 'looks good' },
      trace: {
        lastActivityAt: '2026-12-18T09:50:00.000Z',
        verification: { status: 'running', startedAt: '2026-12-18T09:50:00.000Z', detail: '合并结果 ' + base.slice(0, 12) },
      },
    };
    db.sqlite.prepare('INSERT INTO automation_patrol_tasks (issue_id,team_id,project_id,phase,data) VALUES (?,?,?,?,?)')
      .run(issue.id, 'team', 'project-a', 'approved', JSON.stringify(staleTask));
    // 未过期的 :build 租约：进程重启后验证子进程已不存在，必须立即清理。
    db.sqlite.prepare(`INSERT INTO patrol_capacity_leases
      (issue,token,team,agent,account,device,role,workload,expires) VALUES (?,?,?,?,?,?,?,?,?)`)
      .run(issue.id, 'build-token', 'team', ':build', '', 'local', 'execute', 'build', now.getTime() + 90_000);

    // 即使在清理前，非真实验证中的任务也不得被误报为 verifying / running。
    const beforeTask = service.task('team', issue.id)!;
    assert.equal(service.isVerifying(issue.id), false);
    assert.notEqual(service.signals('team')[issue.id]?.stage, 'verifying');
    assert.notEqual(taskSummary(beforeTask, true, service.isVerifying(issue.id)).trace?.verification?.status, 'running');

    assert.equal(service.recoverRestartLeases(), 1, '未过期的 :build 租约重启后应立即清理');
    const remainingLeases = db.sqlite.prepare("SELECT COUNT(*) AS count FROM patrol_capacity_leases WHERE agent=':build'").get() as { count: number };
    assert.equal(remainingLeases.count, 0);

    assert.equal(service.reconcileRestartVerifications(), 1, '应清理 1 条残留 running 验证记录');
    const afterTask = service.task('team', issue.id)!;
    assert.equal(afterTask.phase, 'approved', '应保留 approved 阶段');
    assert.equal(afterTask.head, head, '应保留已提交 head');
    assert.equal(afterTask.reviewed?.head, head, '应保留已审结果');
    assert.equal(afterTask.trace?.verification?.status, 'failed');
    assert.match(afterTask.trace?.verification?.detail ?? '', /进程重启/);
    assert.ok(service.logs('team').some(({ action }) => action === '清理重启残留验证状态'));
  } finally {
    closeDatabase(db);
  }
});
