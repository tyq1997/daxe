import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import test, { type TestContext } from 'node:test';
import { closeDatabase, openDatabase, type DbHandle } from '../../db/client.ts';
import { migrateDatabase } from '../../db/migrate.ts';
import { IssueService } from '../issues/service.ts';
import { Settings, type Task } from './contracts.ts';
import type { PatrolExecution } from './execution.ts';
import { PatrolService } from './service.ts';
import { fixtureMetrics } from './capacity-fixture.test-support.ts';

const NOW = new Date('2026-12-20T10:00:00.000Z');
const git = (cwd: string, ...args: string[]) =>
  execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
const commit = (cwd: string, text: string) =>
  git(cwd, '-c', 'user.name=Test', '-c', 'user.email=test@example.test', 'commit', '-m', text);

type Fixture = Awaited<ReturnType<typeof setup>>;

function setup(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), 'daex-patrol-account-relay-'));
  const repo = join(root, 'repo');
  const remote = join(root, 'remote.git');
  git(root, 'init', '--bare', remote);
  git(root, 'init', '--initial-branch=dev', repo);
  writeFileSync(join(repo, 'README.md'), 'relay patrol baseline\n');
  git(repo, 'add', 'README.md');
  commit(repo, 'base');
  git(repo, 'remote', 'add', 'origin', remote);
  git(repo, 'push', 'origin', 'dev');
  const base = git(repo, 'rev-parse', 'HEAD');

  mkdirSync(join(root, 'data'), { recursive: true });
  const db = openDatabase(join(root, 'data', 'test.db'));
  migrateDatabase(db);
  db.sqlite.prepare("INSERT INTO teams (id,name,key) VALUES ('team','Relay Team','RLY')").run();
  db.sqlite.prepare("INSERT INTO projects (id,name,slug,team_id) VALUES ('project','Relay','relay','team')").run();
  for (const [id, adapter] of [
    ['dispatcher', 'external'],
    ['codex-worker', 'codex'],
    ['agy-worker', 'antigravity'],
  ] as const) {
    db.sqlite
      .prepare("INSERT INTO agents (id,name,adapter_type,team_id,enabled) VALUES (?,?,?,'team',1)")
      .run(id, id, adapter);
  }
  const issues = new IssueService(db);
  const issue = issues.create({ teamId: 'team', title: '巡轮账号接力验收', projectId: 'project', state: 'todo' });
  const insertProfile = db.sqlite.prepare(
    `INSERT INTO agent_account_profiles
       (id,team_id,agent_id,provider,label,profile_dir,session_share_mode,billing_type,priority,enabled,state)
     VALUES (?,?,?,?,?,?,'shared','subscription',?,1,'healthy')`,
  );
  insertProfile.run('codex-a', 'team', 'codex-worker', 'codex', 'Codex-A', 'codex-a', 1);
  insertProfile.run('codex-b', 'team', 'codex-worker', 'codex', 'Codex-B', 'codex-b', 5);
  insertProfile.run('agy-a', 'team', 'agy-worker', 'antigravity', 'Antigravity-A', 'agy-a', 9);
  t.after(async () => {
    try {
      closeDatabase(db);
      rmSync(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 50 });
    } catch {
      // Windows 清理失败不影响断言。
    }
  });
  return { root, repo, remote, base, db, issues, issue };
}

function configureRelay(db: DbHandle, candidates: string[], maxRelays = 3) {
  db.sqlite
    .prepare(
      `INSERT OR REPLACE INTO relay_policies
         (id,team_id,ordering_strategy,candidates_json,max_concurrent_per_vendor,allowed_error_codes_json,max_relays_per_task,enabled)
       VALUES ('policy-1','team','cross-tool-first',?,1,'["quota-exhausted","rate-limited"]',?,1)`,
    )
    .run(JSON.stringify(candidates), maxRelays);
}

function makeService(
  fixture: Fixture,
  execution: Pick<PatrolExecution, 'agent' | 'models' | 'list' | 'turn' | 'archive' | 'sessionBusy'>,
) {
  const service = new PatrolService({
    metrics: fixtureMetrics,
    db: fixture.db,
    env: {},
    issues: () => fixture.issues,
    eligible: () => true,
    authorizeOwner: () => undefined,
    workspace: () => fixture.root,
    now: () => NOW,
    random: () => 0,
    execution,
  });
  const settings = Settings.parse({
    enabled: true,
    dispatch: { agentId: 'dispatcher' },
    executor: { agentId: 'codex-worker', model: 'flash' },
    reviewer: null,
    projects: ['project'],
    repositories: [{ projectId: 'project', address: fixture.repo }],
    syncLinear: false,
  });
  service.save('team', 'owner', settings);
  return service;
}

const fakeAgent = (id: string) => {
  const adapterType = id === 'agy-worker' ? 'antigravity' : id === 'codex-worker' ? 'codex' : 'external';
  return ['dispatcher', 'codex-worker', 'agy-worker'].includes(id)
    ? {
        id,
        name: id,
        adapterType,
        adapterConfig: '{}',
        command: null,
        args: '[]',
        cwd: null,
        deviceId: null,
        teamId: 'team',
        env: '{}',
        enabled: 1,
        modelRef: null,
      }
    : undefined;
};

async function waitIdle(service: PatrolService, issueId: string) {
  const deadline = Date.now() + 60_000;
  while (service.isProcessing(issueId) && Date.now() < deadline) await delay(20);
  assert.equal(service.isProcessing(issueId), false, '等待轮巡回合结束超时');
}

function taskRow(fixture: Fixture): Task {
  const row = fixture.db.sqlite
    .prepare("SELECT data FROM automation_patrol_tasks WHERE issue_id = ? AND team_id = 'team'")
    .get(fixture.issue.id) as { data: string } | undefined;
  assert.ok(row);
  return JSON.parse(row.data) as Task;
}

test('TAN-11216 Patrol 跨工具接力：Codex 额度耗尽 → Antigravity handoff，保留脏工作树并拒绝旧纪元回写', { timeout: 90_000 }, async (t) => {
  const fixture = setup(t);
  configureRelay(fixture.db, ['codex-a', 'agy-a']);
  let workTurns = 0;
  let staleSessionWriteLogSeen = false;
  let sawDirtyFile = false;
  const seen: Array<{ profile?: string; agent: string; session?: string; prompt: string }> = [];
  let oldOnSession: Parameters<PatrolExecution['turn']>[0]['onSession'] | undefined;
  let oldRunner: Parameters<PatrolExecution['turn']>[0]['runner'] | undefined;

  const execution: Pick<PatrolExecution, 'agent' | 'models' | 'list' | 'turn' | 'archive' | 'sessionBusy'> = {
    agent: fakeAgent,
    models: async () => ({ models: [{ id: 'flash', label: 'Flash', efforts: [] }] }),
    list: async () => [],
    sessionBusy: async () => false,
    archive: async () => undefined,
    turn: async (input) => {
      if (input.mode !== 'work') {
        const session = input.session ?? { id: 'other-' + seen.length, agentId: input.runner.agentId, directory: input.directory };
        return { session, runner: input.runner, output: 'ok' };
      }
      workTurns += 1;
      seen.push({
        profile: input.runner.accountProfileId,
        agent: input.runner.agentId,
        session: input.session?.id,
        prompt: input.prompt,
      });
      if (workTurns === 1) {
        assert.equal(input.runner.accountProfileId, 'codex-a');
        const session = { id: 'codex-native-session', agentId: input.runner.agentId, directory: input.directory };
        input.onSession(session, input.runner);
        oldOnSession = input.onSession;
        oldRunner = input.runner;
        writeFileSync(join(input.directory, 'draft.txt'), '未提交改动必须保留\n', 'utf8');
        const error = Object.assign(new Error('quota exhausted: Codex-A 今日额度已用尽'), {
          resetAt: '2026-12-20T12:00:00.000Z',
        });
        throw error;
      }
      assert.equal(workTurns, 2, '跨工具接力只应再执行一次');
      assert.equal(input.runner.accountProfileId, 'agy-a');
      assert.equal(input.runner.agentId, 'agy-worker');
      assert.equal(input.session, undefined, '跨工具必须新会话');
      assert.match(input.prompt, /<patrol-handoff>/);
      assert.match(input.prompt, /draft\.txt/);
      const dirty = readFileSync(join(input.directory, 'draft.txt'), 'utf8');
      sawDirtyFile = dirty === '未提交改动必须保留\n';

      // 旧执行器在新纪元派发后迟到回写：旧 lease.token / 旧 session 必须被拒绝。
      assert.ok(oldOnSession && oldRunner);
      oldOnSession(
        { id: 'stale-old-session', agentId: oldRunner.agentId, directory: input.directory },
        oldRunner,
      );
      const afterStale = fixture.db.sqlite
        .prepare("SELECT COUNT(*) AS n FROM automation_patrol_log WHERE action = '拒绝旧执行器迟到回写'")
        .get() as { n: number };
      staleSessionWriteLogSeen = afterStale.n > 0;

      const session = { id: 'agy-session-1', agentId: 'agy-worker', directory: input.directory };
      input.onSession(session, input.runner);
      input.onStarted(input.runner);
      writeFileSync(join(input.directory, 'work.txt'), 'handoff done\n', 'utf8');
      git(input.directory, 'add', '-A');
      commit(input.directory, 'account relay handoff');
      return { session, runner: input.runner, output: '已保留原工作树并提交完整交付。' };
    },
  };

  const service = makeService(fixture, execution);
  try {
    await service.tick('team', true);
    await waitIdle(service, fixture.issue.id);
    assert.equal(workTurns, 2);
    assert.equal(sawDirtyFile, true, '接力后未提交改动必须仍在工作树');
    assert.equal(staleSessionWriteLogSeen, true, '旧 epoch 迟到回写必须被拒绝');
    assert.equal(seen[0]?.profile, 'codex-a');
    assert.equal(seen[1]?.profile, 'agy-a');
    assert.equal(seen[1]?.session, undefined);
    const task = taskRow(fixture);
    assert.equal(task.phase, 'done', task.blocker?.reason ?? task.recovery?.last?.summary ?? '');
    assert.equal(task.accountRelayCount, 1);
    assert.equal(task.accountProfileId, 'agy-a');
    assert.equal(task.handoff?.status, 'completed');
    assert.equal(task.handoff?.handoffSessionId, 'agy-session-1');
    assert.equal(task.session?.id, 'agy-session-1', '旧执行器回写不得覆盖新会话');
    const relayLogs = fixture.db.sqlite
      .prepare("SELECT action, detail FROM automation_patrol_log WHERE issue_id = ? AND action LIKE '账号接力%'")
      .all(fixture.issue.id) as Array<{ action: string; detail: string }>;
    const parsed = relayLogs.map((row) => JSON.parse(row.detail) as Record<string, unknown>);
    const relayEvent = parsed.find((event) => event['targetProfileId'] === 'agy-a');
    assert.ok(relayEvent);
    assert.equal(relayEvent['sourceProfileId'], 'codex-a');
    assert.equal(relayEvent['sourceProfileLabel'], 'Codex-A');
    assert.equal(relayEvent['targetProfileLabel'], 'Antigravity-A');
    assert.equal(relayEvent['faultCode'], 'quota-exhausted');
    assert.equal(relayEvent['mode'], 'cross-tool-handoff');
    assert.equal(relayEvent['result'], 'succeeded');
    assert.equal(relayEvent['sourceCooldownUntil'], '2026-12-20T12:00:00.000Z');
    assert.ok(parsed.some((event) => event['sessionRef'] === 'agy-session-1'));
    const comments = fixture.db.sqlite
      .prepare('SELECT body FROM comments WHERE issue_id = ? ORDER BY rowid')
      .all(fixture.issue.id) as Array<{ body: string }>;
    assert.ok(comments.some((row) => row.body.includes('账号接力') && row.body.includes('Antigravity-A')));
  } finally {
    await service.close();
  }
});

test('TAN-11216 Patrol 全部 Profile 耗尽：进入等待阻塞并记录 earliestResetAt', { timeout: 60_000 }, async (t) => {
  const fixture = setup(t);
  configureRelay(fixture.db, ['codex-a', 'agy-a']);
  let workTurns = 0;
  const execution: Pick<PatrolExecution, 'agent' | 'models' | 'list' | 'turn' | 'archive' | 'sessionBusy'> = {
    agent: fakeAgent,
    models: async () => ({ models: [{ id: 'flash', label: 'Flash', efforts: [] }] }),
    list: async () => [],
    sessionBusy: async () => false,
    archive: async () => undefined,
    turn: async (input) => {
      if (input.mode === 'work') {
        workTurns += 1;
        throw Object.assign(new Error('quota exhausted'), {
          resetAt:
            input.runner.accountProfileId === 'codex-a'
              ? '2026-12-20T12:00:00.000Z'
              : '2026-12-20T11:00:00.000Z',
        });
      }
      const session = input.session ?? { id: 'other-' + workTurns, agentId: input.runner.agentId, directory: input.directory };
      return { session, runner: input.runner, output: 'ok' };
    },
  };
  const service = makeService(fixture, execution);
  try {
    await service.tick('team', true);
    await waitIdle(service, fixture.issue.id);
    assert.equal(workTurns, 2);
    const task = taskRow(fixture);
    assert.equal(task.phase, 'blocked');
    assert.equal(task.blocker?.code, 'quota-exhausted');
    assert.match(task.blocker?.reason ?? '', /2026-12-20T11:00:00\.000Z/);
    assert.equal(task.accountRelay?.earliestResetAt, '2026-12-20T11:00:00.000Z');
    assert.equal(task.recovery?.mode, 'manual');
    // quota 已知重置时间时，轮巡会按该时间排期自动恢复（下一次真实探测）。
    assert.equal(task.recovery?.nextRetryAt, '2026-12-20T11:00:00.000Z');
    const rows = fixture.db.sqlite
      .prepare('SELECT id, state, cooldown_until AS cooldownUntil FROM agent_account_profiles ORDER BY id')
      .all() as Array<{ id: string; state: string; cooldownUntil: string }>;
    assert.deepEqual(rows, [
      { id: 'agy-a', state: 'cooling', cooldownUntil: '2026-12-20T11:00:00.000Z' },
      { id: 'codex-a', state: 'cooling', cooldownUntil: '2026-12-20T12:00:00.000Z' },
      { id: 'codex-b', state: 'healthy', cooldownUntil: null },
    ]);
    const logs = fixture.db.sqlite
      .prepare("SELECT action, detail FROM automation_patrol_log WHERE issue_id = ? AND action LIKE '账号接力%'")
      .all(fixture.issue.id) as Array<{ action: string; detail: string }>;
    const exhausted = logs
      .map((row) => JSON.parse(row.detail) as Record<string, unknown>)
      .find((event) => event['result'] === 'exhausted');
    assert.ok(exhausted);
    assert.equal(exhausted['earliestResetAt'], '2026-12-20T11:00:00.000Z');
    assert.equal(exhausted['sourceProfileId'], 'agy-a');
    assert.equal(exhausted['faultCode'], 'quota-exhausted');
  } finally {
    await service.close();
  }
});

test('TAN-11216 Patrol 同工具原生 resume：Codex A → Codex B，resume 失败自动降级上下文 Handoff', { timeout: 90_000 }, async (t) => {
  const fixture = setup(t);
  configureRelay(fixture.db, ['codex-a', 'codex-b']);
  let workTurns = 0;
  let sawDirtyFile = false;
  const seen: Array<{ profile?: string; session?: string; prompt: string }> = [];
  const execution: Pick<PatrolExecution, 'agent' | 'models' | 'list' | 'turn' | 'archive' | 'sessionBusy'> = {
    agent: fakeAgent,
    models: async () => ({ models: [{ id: 'flash', label: 'Flash', efforts: [] }] }),
    list: async () => [],
    sessionBusy: async () => false,
    archive: async () => undefined,
    turn: async (input) => {
      if (input.mode !== 'work') {
        const session = input.session ?? { id: 'other-' + seen.length, agentId: input.runner.agentId, directory: input.directory };
        return { session, runner: input.runner, output: 'ok' };
      }
      workTurns += 1;
      seen.push({
        profile: input.runner.accountProfileId,
        session: input.session?.id,
        prompt: input.prompt,
      });
      if (workTurns === 1) {
        assert.equal(input.runner.accountProfileId, 'codex-a');
        input.onSession(
          { id: 'codex-native-session', agentId: input.runner.agentId, directory: input.directory },
          input.runner,
        );
        writeFileSync(join(input.directory, 'native-draft.txt'), '原生续接前的未提交改动\n', 'utf8');
        throw Object.assign(new Error('quota exhausted'), {
          resetAt: '2026-12-20T12:00:00.000Z',
        });
      }
      if (workTurns === 2) {
        assert.equal(input.runner.accountProfileId, 'codex-b');
        assert.equal(input.runner.agentId, 'codex-worker');
        assert.equal(input.session?.id, 'codex-native-session');
        assert.doesNotMatch(input.prompt, /<patrol-handoff>/);
        throw new Error('模型不兼容：thread 中使用的模型不受目标账号支持');
      }
      assert.equal(workTurns, 3);
      assert.equal(input.runner.accountProfileId, 'codex-b');
      assert.equal(input.runner.agentId, 'codex-worker');
      assert.equal(input.session, undefined);
      assert.match(input.prompt, /<patrol-handoff>/);
      assert.match(input.prompt, /native-draft\.txt/);
      sawDirtyFile = readFileSync(join(input.directory, 'native-draft.txt'), 'utf8') === '原生续接前的未提交改动\n';
      const session = { id: 'codex-b-handoff-session', agentId: 'codex-worker', directory: input.directory };
      input.onSession(session, input.runner);
      input.onStarted(input.runner);
      writeFileSync(join(input.directory, 'work.txt'), 'native resume fallback handoff\n', 'utf8');
      git(input.directory, 'add', '-A');
      commit(input.directory, 'native resume fallback');
      return { session, runner: input.runner, output: '原生 resume 失败后由 Handoff 完成。' };
    },
  };
  const service = makeService(fixture, execution);
  try {
    await service.tick('team', true);
    await waitIdle(service, fixture.issue.id);
    assert.equal(workTurns, 3);
    assert.equal(sawDirtyFile, true);
    assert.equal(seen[0]?.profile, 'codex-a');
    assert.equal(seen[1]?.profile, 'codex-b');
    assert.equal(seen[1]?.session, 'codex-native-session');
    assert.equal(seen[2]?.profile, 'codex-b');
    assert.equal(seen[2]?.session, undefined);
    const task = taskRow(fixture);
    assert.equal(task.phase, 'done', task.blocker?.reason ?? task.recovery?.last?.summary ?? '');
    assert.equal(task.handoff?.status, 'completed');
    assert.equal(task.handoff?.handoffSessionId, 'codex-b-handoff-session');
    assert.equal(task.session?.id, 'codex-b-handoff-session');
    assert.equal(task.accountRelayCount, 1);
    assert.equal(task.accountRelay?.lastMode, 'cross-tool-handoff');
    const relayLogs = fixture.db.sqlite
      .prepare("SELECT action, detail FROM automation_patrol_log WHERE issue_id = ? AND action LIKE '账号接力%'")
      .all(fixture.issue.id) as Array<{ action: string; detail: string }>;
    const events = relayLogs.map((row) => JSON.parse(row.detail) as Record<string, unknown>);
    const native = events.find((event) => event['mode'] === 'native-resume');
    assert.ok(native);
    assert.equal(native['targetProfileId'], 'codex-b');
    assert.equal(native['sessionRef'], 'codex-native-session');
    assert.equal(native['leaseEpoch'], 2);
    const fallback = events.find((event) => event['fallbackFrom'] === 'native-resume');
    assert.ok(fallback);
    assert.equal(fallback['mode'], 'cross-tool-handoff');
    assert.equal(fallback['targetProfileId'], 'codex-b');
    assert.equal(fallback['leaseEpoch'], 3);
    assert.ok(events.some((event) => event['sessionRef'] === 'codex-b-handoff-session'));
    assert.equal(
      (fixture.db.sqlite.prepare("SELECT state FROM agent_account_profiles WHERE id='codex-a'").get() as { state: string }).state,
      'cooling',
    );
    assert.equal(
      (fixture.db.sqlite.prepare("SELECT state FROM agent_account_profiles WHERE id='codex-b'").get() as { state: string }).state,
      'healthy',
    );
  } finally {
    await service.close();
  }
});

test('删号或停用已熔断账号后，立即清除设备级风控熔断锁与任务悬空 accountProfileId，且不被无关策略劫持', { timeout: 90_000 }, async (t) => {
  const fixture = setup(t);
  // 团队存在仅含 Codex 的接力策略；而本轮巡明确指向 agy-worker。
  configureRelay(fixture.db, ['codex-a']);
  let workTurns = 0;
  const seen: Array<{ agent: string; profile?: string }> = [];
  const execution: Pick<PatrolExecution, 'agent' | 'models' | 'list' | 'turn' | 'archive' | 'sessionBusy'> = {
    agent: fakeAgent,
    models: async () => ({ models: [{ id: 'gemini-4-neon-high', label: 'Gemini Neon (High)', efforts: [] }] }),
    list: async () => [],
    sessionBusy: async () => false,
    archive: async () => undefined,
    turn: async (input) => {
      if (input.mode !== 'work') {
        return {
          session: input.session ?? { id: 'other-' + seen.length, agentId: input.runner.agentId, directory: input.directory },
          runner: input.runner,
          output: 'ok',
        };
      }
      workTurns += 1;
      seen.push({ agent: input.runner.agentId, profile: input.runner.accountProfileId });
      if (workTurns === 1) {
        // 首次使用 agy-a（隔离账号未登录），触发 credentials-missing + 401 熔断。
        throw new Error('Error: Please sign in to view available models. Launch the CLI without arguments to sign in.');
      }
      // 删号后第二次执行：必须走 agy-worker 默认已登录态（无悬空 accountProfileId），且不被 codex-a 策略劫持。
      assert.equal(input.runner.agentId, 'agy-worker');
      assert.equal(input.runner.accountProfileId, undefined);
      const session = { id: 'agy-default-session', agentId: 'agy-worker', directory: input.directory };
      input.onSession(session, input.runner);
      input.onStarted(input.runner);
      writeFileSync(join(input.directory, 'studio-core.txt'), 'clean default account\n', 'utf8');
      git(input.directory, 'add', '-A');
      commit(input.directory, 'fix default account execution');
      return { session, runner: input.runner, output: 'done' };
    },
  };

  const service = new PatrolService({
    metrics: fixtureMetrics,
    db: fixture.db,
    env: {},
    issues: () => fixture.issues,
    eligible: () => true,
    authorizeOwner: () => undefined,
    workspace: () => fixture.root,
    now: () => NOW,
    random: () => 0,
    execution,
  });
  service.save('team', 'owner', Settings.parse({
    enabled: true,
    dispatch: { agentId: 'dispatcher' },
    executor: { agentId: 'agy-worker', model: 'gemini-4-neon-high' },
    reviewer: null,
    projects: ['project'],
    repositories: [{ projectId: 'project', address: fixture.repo }],
    syncLinear: false,
  }));
  // 先给 agy-a 加进策略，让首次命中 agy-a 并触发 401 熔断与 device:local 锁。
  configureRelay(fixture.db, ['agy-a', 'codex-a']);
  try {
    await service.tick('team', true);
    await waitIdle(service, fixture.issue.id);
    assert.equal(workTurns, 1);
    const blocked = taskRow(fixture);
    assert.equal(blocked.phase, 'blocked');
    assert.equal(blocked.accountProfileId, 'agy-a');

    // 模拟用户在「账号管理」删除失效的 agy-a（策略中仅剩无关的 codex-a）。
    fixture.db.sqlite.prepare("DELETE FROM agent_account_profiles WHERE id = 'agy-a'").run();
    configureRelay(fixture.db, ['codex-a']);

    // 点击「已重新登录，重试」：必须清除旧 credentials-missing 线路冷却、清掉悬空 agy-a 与 device:local 熔断锁。
    const retried = await service.runBlockerAction('team', fixture.issue.id, 'owner', 'retry');
    assert.equal('waiting' in retried ? retried.waiting : undefined, false);
    const afterRetry = taskRow(fixture);
    assert.equal(afterRetry.accountProfileId, undefined, '已删除的 accountProfileId 必须从任务记录移除');

    await service.tick('team', true);
    await waitIdle(service, fixture.issue.id);
    assert.equal(workTurns, 2, '重试应真正拉起执行而不是被旧熔断/旧线路冷却拦截');
    assert.deepEqual(seen, [
      { agent: 'agy-worker', profile: 'agy-a' },
      { agent: 'agy-worker', profile: undefined },
    ]);
    assert.equal(taskRow(fixture).phase, 'done');
  } finally {
    await service.close();
  }
});

test('provider 与执行器不匹配的 api_key Profile 自动跳过，不触发账号风控熔断，直接走默认账号执行', { timeout: 60_000 }, async (t) => {
  const fixture = setup(t);
  // 移除默认 agy-a，仅挂一个 provider=api_key 的不兼容账号 agy49 到 agy-worker。
  fixture.db.sqlite.prepare("DELETE FROM agent_account_profiles WHERE id = 'agy-a'").run();
  fixture.db.sqlite
    .prepare(
      `INSERT INTO agent_account_profiles
         (id,team_id,agent_id,provider,label,profile_dir,session_share_mode,billing_type,priority,enabled,state)
       VALUES ('agy49','team','agy-worker','api_key','agy49','agy49','shared','api_key',1,1,'healthy')`,
    )
    .run();
  let seenProfile: string | undefined = 'unset';
  const execution: Pick<PatrolExecution, 'agent' | 'models' | 'list' | 'turn' | 'archive' | 'sessionBusy'> = {
    agent: fakeAgent,
    models: async () => ({ models: [{ id: 'gemini-4-neon-high', label: 'Gemini Neon (High)', efforts: [] }] }),
    list: async () => [],
    sessionBusy: async () => false,
    archive: async () => undefined,
    turn: async (input) => {
      if (input.mode === 'work') {
        seenProfile = input.runner.accountProfileId;
        const session = { id: 'agy-clean-default', agentId: 'agy-worker', directory: input.directory };
        input.onSession(session, input.runner);
        input.onStarted(input.runner);
        writeFileSync(join(input.directory, 'ok.txt'), 'ok\n', 'utf8');
        git(input.directory, 'add', '-A');
        commit(input.directory, 'skip mismatched api_key profile');
        return { session, runner: input.runner, output: 'done' };
      }
      return {
        session: input.session ?? { id: 'other', agentId: input.runner.agentId, directory: input.directory },
        runner: input.runner,
        output: 'ok',
      };
    },
  };
  const service = new PatrolService({
    metrics: fixtureMetrics,
    db: fixture.db,
    env: {},
    issues: () => fixture.issues,
    eligible: () => true,
    authorizeOwner: () => undefined,
    workspace: () => fixture.root,
    now: () => NOW,
    random: () => 0,
    execution,
  });
  service.save('team', 'owner', Settings.parse({
    enabled: true,
    dispatch: { agentId: 'dispatcher' },
    executor: { agentId: 'agy-worker', model: 'gemini-4-neon-high' },
    reviewer: null,
    projects: ['project'],
    repositories: [{ projectId: 'project', address: fixture.repo }],
    syncLinear: false,
  }));
  try {
    await service.tick('team', true);
    await waitIdle(service, fixture.issue.id);
    assert.equal(seenProfile, undefined, 'provider=api_key 的不兼容账号不得绑定到 antigravity 执行器');
    assert.equal(taskRow(fixture).phase, 'done');
    const riskLogs = fixture.db.sqlite
      .prepare("SELECT COUNT(*) AS n FROM automation_patrol_log WHERE action = '账号风控熔断'")
      .get() as { n: number };
    assert.equal(riskLogs.n, 0, '不应触发账号风控熔断');
  } finally {
    await service.close();
  }
});
