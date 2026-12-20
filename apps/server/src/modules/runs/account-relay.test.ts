import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import test, { type TestContext } from 'node:test';
import { closeDatabase, openDatabase, type DbHandle } from '../../db/client.ts';
import { migrateDatabase } from '../../db/migrate.ts';
import { RunService, type RunExecutor } from './service.ts';
import type { RunView } from './schemas.ts';

const NOW = new Date('2026-12-20T10:00:00.000Z');
const git = (cwd: string, ...args: string[]) =>
  execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();

function tempRoot(t: TestContext): string {
  const dir = mkdtempSync(join(tmpdir(), 'daex-account-relay-run-'));
  t.after(() => {
    try {
      rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 50 });
    } catch {
      // Windows SQLite WAL 句柄可能短暂占用；清理失败不影响断言。
    }
  });
  return dir;
}

function gitRepo(root: string): string {
  const repo = join(root, 'repo');
  mkdirSync(repo, { recursive: true });
  git(repo, 'init', '-q');
  git(repo, 'config', 'user.email', 'relay@test.local');
  git(repo, 'config', 'user.name', 'relay-test');
  writeFileSync(join(repo, 'README.md'), '# relay\n', 'utf8');
  git(repo, 'add', '.');
  git(repo, 'commit', '-q', '-m', 'init');
  return repo;
}

type ProfileSeed = { id: string; agentId: string; provider: 'codex' | 'antigravity'; label: string; priority: number };

function setup(t: TestContext, options: {
  profiles: ProfileSeed[];
  candidates: string[];
  ordering?: 'cross-tool-first' | 'same-tool-first' | 'custom';
  maxRelays?: number;
}) {
  const root = tempRoot(t);
  const handle = openDatabase(join(root, 'test.db'));
  migrateDatabase(handle);
  handle.sqlite.prepare("INSERT INTO teams (id,name,key) VALUES ('team-1','Relay Team','RLY')").run();
  handle.sqlite
    .prepare(
      "INSERT INTO agents (id,name,adapter_type,team_id,enabled) VALUES ('codex-agent','Codex Agent','codex','team-1',1)",
    )
    .run();
  handle.sqlite
    .prepare(
      "INSERT INTO agents (id,name,adapter_type,team_id,enabled) VALUES ('agy-agent','Antigravity Agent','antigravity','team-1',1)",
    )
    .run();
  handle.sqlite
    .prepare(
      `INSERT INTO issues (id,identifier,title,description,state,priority,creator_type,creator_id,team_id)
       VALUES ('issue-1','TAN-1','Account relay run','relay test','todo','medium','user','u1','team-1')`,
    )
    .run();
  const insertProfile = handle.sqlite.prepare(
    `INSERT INTO agent_account_profiles
       (id,team_id,agent_id,provider,label,profile_dir,session_share_mode,billing_type,priority,enabled,state)
     VALUES (?,?,?,?,?,?,'shared','subscription',?,1,'healthy')`,
  );
  for (const profile of options.profiles) {
    insertProfile.run(
      profile.id,
      'team-1',
      profile.agentId,
      profile.provider,
      profile.label,
      profile.id,
      profile.priority,
    );
  }
  handle.sqlite
    .prepare(
      `INSERT INTO relay_policies
         (id,team_id,ordering_strategy,candidates_json,max_concurrent_per_vendor,allowed_error_codes_json,max_relays_per_task,enabled)
       VALUES ('policy-1','team-1',?,?,1,'["quota-exhausted","rate-limited"]',?,1)`,
    )
    .run(options.ordering ?? 'cross-tool-first', JSON.stringify(options.candidates), options.maxRelays ?? 3);
  t.after(() => closeDatabase(handle));
  return { root, handle, repo: gitRepo(root) };
}

async function waitFinished(service: RunService, runId: string): Promise<RunView> {
  const deadline = Date.now() + 20_000;
  let view = service.get(runId);
  while (['queued', 'running', 'awaiting_approval'].includes(view.state) && Date.now() < deadline) {
    await delay(20);
    view = service.get(runId);
  }
  assert.ok(!['queued', 'running', 'awaiting_approval'].includes(view.state), `run 未在时限内结束: ${view.state}`);
  return view;
}

function profileRow(handle: DbHandle, id: string) {
  return handle.sqlite
    .prepare('SELECT state, cooldown_until AS cooldownUntil, last_fault_code AS lastFaultCode FROM agent_account_profiles WHERE id = ?')
    .get(id) as { state: string; cooldownUntil: string | null; lastFaultCode: string | null };
}

test('TAN-11216 Run 跨工具接力：Codex 额度耗尽 → Antigravity handoff，保留未提交改动并记录轨迹', async (t) => {
  const { handle, repo } = setup(t, {
    profiles: [
      { id: 'codex-a', agentId: 'codex-agent', provider: 'codex', label: 'Codex-A', priority: 1 },
      { id: 'agy-a', agentId: 'agy-agent', provider: 'antigravity', label: 'Antigravity-A', priority: 5 },
    ],
    candidates: ['codex-a', 'agy-a'],
  });
  const attempts: Array<{
    agentId: string;
    accountProfileId?: string;
    sessionMode?: 'new' | 'resume';
    upstreamSessionId?: string;
    prompt: string;
    workdir: string;
  }> = [];
  const executor: RunExecutor = async (input) => {
    attempts.push({
      agentId: input.agentId,
      accountProfileId: input.accountProfileId,
      sessionMode: input.sessionMode,
      upstreamSessionId: input.upstreamSessionId,
      prompt: input.prompt,
      workdir: input.workdir,
    });
    if (attempts.length === 1) {
      writeFileSync(join(input.workdir, 'draft.txt'), '必须保留的未提交改动\n', 'utf8');
      input.emit('new_session', { sessionId: 'codex-thread-1' });
      return {
        exitCode: 1,
        status: 'failed',
        errorCode: 'QUOTA',
        faultCode: 'quota-exhausted',
        errorMessage: 'insufficient_quota: quota exhausted',
        resetAt: '2026-12-20T12:00:00.000Z',
      };
    }
    assert.equal(readFileSync(join(input.workdir, 'draft.txt'), 'utf8'), '必须保留的未提交改动\n');
    input.emit('new_session', { sessionId: 'agy-session-1' });
    return { exitCode: 0, status: 'succeeded', stdout: '已按交接记录完成剩余实现。' };
  };
  const service = new RunService(handle, { executor, now: () => NOW, runsDir: join(tempRoot(t), 'runs') });
  const started = service.start('issue-1', { agentId: 'codex-agent', repoPath: repo });
  const finished = await waitFinished(service, started.id);

  assert.equal(finished.state, 'succeeded', finished.errorMessage ?? '');
  assert.equal(finished.agentId, 'agy-agent');
  assert.equal(attempts.length, 2);
  assert.equal(attempts[0]?.accountProfileId, 'codex-a', '首次派单应由策略自动选号');
  assert.equal(attempts[0]?.agentId, 'codex-agent');
  assert.equal(attempts[1]?.accountProfileId, 'agy-a');
  assert.equal(attempts[1]?.agentId, 'agy-agent');
  assert.equal(attempts[1]?.sessionMode, 'new');
  assert.equal(attempts[1]?.upstreamSessionId, undefined);
  assert.match(attempts[1]!.prompt, /<patrol-handoff>/);
  assert.match(attempts[1]!.prompt, /draft\.txt/);
  assert.match(attempts[1]!.prompt, /绝不擅自重置工作树或丢弃未提交改动/);

  const events = service.events(started.id).filter((event) => event.type === 'account_relay');
  const switchEvent = events.find(
    (event) => (event.payload as { targetProfileId?: string }).targetProfileId === 'agy-a',
  )!.payload as Record<string, unknown>;
  assert.equal(switchEvent['sourceProfileId'], 'codex-a');
  assert.equal(switchEvent['sourceProfileLabel'], 'Codex-A');
  assert.equal(switchEvent['targetProfileLabel'], 'Antigravity-A');
  assert.equal(switchEvent['faultCode'], 'quota-exhausted');
  assert.equal(switchEvent['mode'], 'cross-tool-handoff');
  assert.equal(switchEvent['result'], 'succeeded');
  assert.equal(switchEvent['sourceCooldownUntil'], '2026-12-20T12:00:00.000Z');
  assert.equal(switchEvent['leaseEpoch'], 2);
  assert.equal(events.some((event) => (event.payload as { sessionRef?: string }).sessionRef === 'agy-session-1'), true);

  assert.deepEqual(profileRow(handle, 'codex-a'), {
    state: 'cooling',
    cooldownUntil: '2026-12-20T12:00:00.000Z',
    lastFaultCode: 'quota-exhausted',
  });
  assert.equal(profileRow(handle, 'agy-a').state, 'healthy');

  const comments = handle.sqlite
    .prepare("SELECT body FROM comments WHERE issue_id = 'issue-1' ORDER BY rowid")
    .all() as Array<{ body: string }>;
  assert.ok(comments.some(({ body }) => body.includes('账号接力') && body.includes('Antigravity-A')));
  const logs = handle.sqlite
    .prepare("SELECT action, detail FROM automation_patrol_log WHERE issue_id = 'issue-1' AND action LIKE '账号接力%'")
    .all() as Array<{ action: string; detail: string }>;
  assert.ok(logs.length >= 1);
  const logged = logs.map((row) => JSON.parse(row.detail) as Record<string, unknown>);
  assert.ok(logged.some((event) => event['targetProfileId'] === 'agy-a' && event['mode'] === 'cross-tool-handoff'));
});

test('TAN-11216 Run 同工具原生 resume：Codex A → Codex B，原生失败自动降级上下文 Handoff', async (t) => {
  const { handle, repo } = setup(t, {
    profiles: [
      { id: 'codex-a', agentId: 'codex-agent', provider: 'codex', label: 'Codex-A', priority: 1 },
      { id: 'codex-b', agentId: 'codex-agent', provider: 'codex', label: 'Codex-B', priority: 5 },
    ],
    candidates: ['codex-a', 'codex-b'],
  });
  const attempts: Array<{
    accountProfileId?: string;
    sessionMode?: 'new' | 'resume';
    upstreamSessionId?: string;
    prompt: string;
  }> = [];
  const executor: RunExecutor = async (input) => {
    attempts.push({
      accountProfileId: input.accountProfileId,
      sessionMode: input.sessionMode,
      upstreamSessionId: input.upstreamSessionId,
      prompt: input.prompt,
    });
    if (attempts.length === 1) {
      input.emit('new_session', { sessionId: '019e1fb4-7133-7fd3-a0c5-5676d856a7ff' });
      return {
        exitCode: 1,
        status: 'failed',
        errorCode: 'QUOTA',
        faultCode: 'quota-exhausted',
        errorMessage: 'quota exhausted',
        resetAt: '2026-12-20T11:30:00.000Z',
      };
    }
    if (attempts.length === 2) {
      assert.equal(input.accountProfileId, 'codex-b');
      assert.equal(input.sessionMode, 'resume');
      assert.equal(input.upstreamSessionId, '019e1fb4-7133-7fd3-a0c5-5676d856a7ff');
      assert.doesNotMatch(input.prompt, /<patrol-handoff>/);
      return {
        exitCode: 1,
        status: 'failed',
        errorCode: 'EXEC_ERROR',
        errorMessage: '模型不兼容：目标账号不支持 thread 中的模型 gpt-x',
      };
    }
    assert.equal(input.accountProfileId, 'codex-b');
    assert.equal(input.sessionMode, 'new');
    assert.equal(input.upstreamSessionId, undefined);
    assert.match(input.prompt, /<patrol-handoff>/);
    input.emit('new_session', { sessionId: 'codex-b-new-session' });
    return { exitCode: 0, status: 'succeeded', stdout: '上下文 Handoff 后完成。' };
  };
  const service = new RunService(handle, { executor, now: () => NOW, runsDir: join(tempRoot(t), 'runs') });
  const started = service.start('issue-1', { agentId: 'codex-agent', repoPath: repo });
  const finished = await waitFinished(service, started.id);

  assert.equal(finished.state, 'succeeded', finished.errorMessage ?? '');
  assert.equal(attempts.length, 3);
  assert.equal(attempts[0]?.accountProfileId, 'codex-a');
  const events = service.events(started.id)
    .filter((event) => event.type === 'account_relay')
    .map((event) => event.payload as Record<string, unknown>);
  const native = events.find((event) => event['mode'] === 'native-resume');
  assert.ok(native);
  assert.equal(native['targetProfileId'], 'codex-b');
  assert.equal(native['sessionRef'], '019e1fb4-7133-7fd3-a0c5-5676d856a7ff');
  assert.equal(native['leaseEpoch'], 2);
  const fallback = events.find((event) => event['fallbackFrom'] === 'native-resume');
  assert.ok(fallback);
  assert.equal(fallback['mode'], 'cross-tool-handoff');
  assert.equal(fallback['targetProfileId'], 'codex-b');
  assert.equal(fallback['leaseEpoch'], 3);
  assert.equal(events.some((event) => event['sessionRef'] === 'codex-b-new-session'), true);
  assert.equal(profileRow(handle, 'codex-a').state, 'cooling');
  assert.equal(profileRow(handle, 'codex-b').state, 'healthy');
});

test('TAN-11216 Run 403 风控：直接熔断转人工，不触发账号接力', async (t) => {
  const { handle, repo } = setup(t, {
    profiles: [
      { id: 'codex-a', agentId: 'codex-agent', provider: 'codex', label: 'Codex-A', priority: 1 },
      { id: 'agy-a', agentId: 'agy-agent', provider: 'antigravity', label: 'Antigravity-A', priority: 2 },
    ],
    candidates: ['codex-a', 'agy-a'],
  });
  let attempts = 0;
  const executor: RunExecutor = async () => {
    attempts += 1;
    return {
      exitCode: 1,
      status: 'failed',
      errorCode: 'FORBIDDEN',
      faultCode: 'permission-denied',
      errorMessage: '403 Forbidden: risk control blocked',
    };
  };
  const service = new RunService(handle, { executor, now: () => NOW, runsDir: join(tempRoot(t), 'runs') });
  const started = service.start('issue-1', { agentId: 'codex-agent', repoPath: repo });
  const finished = await waitFinished(service, started.id);

  assert.equal(finished.state, 'failed');
  assert.equal(attempts, 1, '403 不得换号重试');
  const events = service.events(started.id)
    .filter((event) => event.type === 'account_relay')
    .map((event) => event.payload as Record<string, unknown>);
  assert.ok(events.some((event) => event['result'] === 'failed' && event['targetProfileId'] === null));
  assert.ok(events.some((event) => event['faultCode'] === 'risk-blocked'));
  assert.equal(events.some((event) => event['result'] === 'succeeded'), false);
  assert.deepEqual(profileRow(handle, 'codex-a'), {
    state: 'circuit_open',
    cooldownUntil: null,
    lastFaultCode: 'permission-denied',
  });
  assert.equal(profileRow(handle, 'agy-a').state, 'healthy');
});

test('TAN-11216 Run 全部 Profile 耗尽：阻塞并记录 earliestResetAt', async (t) => {
  const { handle, repo } = setup(t, {
    profiles: [
      { id: 'codex-a', agentId: 'codex-agent', provider: 'codex', label: 'Codex-A', priority: 1 },
      { id: 'agy-a', agentId: 'agy-agent', provider: 'antigravity', label: 'Antigravity-A', priority: 2 },
    ],
    candidates: ['codex-a', 'agy-a'],
  });
  let attempts = 0;
  const executor: RunExecutor = async (input) => {
    attempts += 1;
    return {
      exitCode: 1,
      status: 'failed',
      errorCode: 'QUOTA',
      faultCode: 'quota-exhausted',
      errorMessage: 'quota exhausted',
      resetAt:
        input.accountProfileId === 'codex-a'
          ? '2026-12-20T12:00:00.000Z'
          : '2026-12-20T11:00:00.000Z',
    };
  };
  const service = new RunService(handle, { executor, now: () => NOW, runsDir: join(tempRoot(t), 'runs') });
  const started = service.start('issue-1', { agentId: 'codex-agent', repoPath: repo });
  const finished = await waitFinished(service, started.id);

  assert.equal(finished.state, 'failed');
  assert.equal(finished.errorCode, 'ACCOUNT_RELAY_BLOCKED');
  assert.match(finished.errorMessage ?? '', /2026-12-20T11:00:00\.000Z/);
  assert.equal(attempts, 2);
  const events = service.events(started.id)
    .filter((event) => event.type === 'account_relay')
    .map((event) => event.payload as Record<string, unknown>);
  const exhausted = events.find((event) => event['result'] === 'exhausted');
  assert.ok(exhausted);
  assert.equal(exhausted['earliestResetAt'], '2026-12-20T11:00:00.000Z');
  assert.equal(exhausted['sourceProfileId'], 'agy-a');
  assert.equal(profileRow(handle, 'codex-a').state, 'cooling');
  assert.equal(profileRow(handle, 'agy-a').state, 'cooling');
});
