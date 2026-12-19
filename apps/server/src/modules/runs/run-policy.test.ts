import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { eq } from 'drizzle-orm';
import { PolicyEngine } from '../policy/engine.ts';
import { PolicyService } from '../policy/service.ts';
import { closeDatabase, openDatabase, type DbHandle } from '../../db/client.ts';
import { migrateDatabase } from '../../db/migrate.ts';
import { agents, issues, runs, teams } from '../../db/schema.ts';
import { RunService, type RunExecutor } from './service.ts';
import type { PolicyRule } from '../policy/schemas.ts';

/** 真实 SQLite + 真实 RunService；执行器用可控 fake。 */
function setup(
  t: TestContext,
  options: { executor?: RunExecutor; workspaceRoot?: string; rules?: PolicyRule[] } = {},
): {
  handle: DbHandle;
  runService: RunService;
  policy: PolicyService;
  issueId: string;
  dir: string;
} {
  const dir = mkdtempSync(join(tmpdir(), 'daex-run-policy-'));
  const path = join(dir, 'daex.db');
  const handle = openDatabase(path);
  migrateDatabase(handle);
  t.after(() => closeDatabase(handle));
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));

  handle.db.insert(teams).values({ id: 'team-1', name: 'Team', key: 'DCL' }).run();
  handle.db
    .insert(agents)
    .values({ id: 'agent-1', name: 'Agent', adapterType: 'custom', command: 'dsh' })
    .run();
  handle.db
    .insert(issues)
    .values({
      id: 'issue-1',
      identifier: 'DCL-1',
      title: '做点事',
      state: 'todo',
      priority: 'none',
      creatorType: 'user',
      creatorId: 'u1',
      teamId: 'team-1',
    })
    .run();

  const policy = new PolicyService(handle, {
    engine: new PolicyEngine({
      workspaceRoot: options.workspaceRoot ?? dir,
      ...(options.rules ? { rules: options.rules } : {}),
    }),
  });
  const runService = new RunService(handle, {
    policy,
    ...(options.executor ? { executor: options.executor } : {}),
    runsDir: join(dir, 'runs'),
    now: () => new Date('2026-01-01T00:00:00.000Z'),
  });

  return { handle, runService, policy, issueId: 'issue-1', dir };
}

function waitFor(check: () => boolean, timeoutMs = 3_000): Promise<void> {
  const started = Date.now();
  return new Promise((resolve, reject) => {
    const timer = setInterval(() => {
      if (check()) {
        clearInterval(timer);
        resolve();
      } else if (Date.now() - started > timeoutMs) {
        clearInterval(timer);
        reject(new Error('等待超时'));
      }
    }, 10);
  });
}

test('run 启动前：危险命令 ask → run 进 awaiting_approval，不执行', async (t) => {
  let executed = 0;
  const { runService, policy, issueId } = setup(t, {
    executor: async () => {
      executed += 1;
      return { exitCode: 0 };
    },
  });

  const run = runService.start(issueId, { agentId: 'agent-1', commands: ['rm -rf build'] });
  assert.equal(run.state, 'awaiting_approval');
  assert.equal(executed, 0, '待审批时不能执行');

  const pending = policy.listPending(run.id);
  assert.equal(pending.length, 1);
  assert.equal(pending[0]?.ruleId, 'danger-rm-rf');
});

test('run 启动前：deny 规则 → 抛 POLICY_DENIED 且不建 run', (t) => {
  const { runService, handle, issueId } = setup(t, {
    rules: [
      { id: 'deny-shutdown', kind: 'command', pattern: '\\bshutdown\\b', action: 'deny', reason: '关机命令' },
    ],
  });

  assert.throws(
    () => runService.start(issueId, { agentId: 'agent-1', commands: ['shutdown -h now'] }),
    (error: unknown) => {
      assert.equal((error as { code?: string }).code, 'POLICY_DENIED');
      assert.match((error as Error).message, /关机命令/);
      return true;
    },
  );

  assert.equal(handle.db.select().from(runs).all().length, 0, 'deny 时不应创建 run');
});

test('审批拒绝 → run 变为 canceled 且写审计/评论', async (t) => {
  let executed = 0;
  const { runService, policy, handle, issueId } = setup(t, {
    executor: async () => {
      executed += 1;
      return { exitCode: 0 };
    },
  });

  const run = runService.start(issueId, { agentId: 'agent-1', commands: ['git push --force origin dev'] });
  assert.equal(run.state, 'awaiting_approval');

  const [approval] = policy.listPending(run.id);
  const resolved = policy.resolveApproval(approval!.id, 'rejected', { type: 'user', id: 'u1' });
  assert.equal(resolved?.finalDecision, 'deny');

  const after = runService.applyApproval(run.id, 'deny', '审批被拒绝');
  assert.equal(after.state, 'canceled');
  assert.equal(after.errorCode, 'POLICY_DENIED');
  assert.equal(executed, 0, '拒绝后不能执行');

  const audit = policy.auditForRun(run.id);
  assert.ok(audit.some((entry) => entry.decision === 'ask'));
  assert.ok(audit.some((entry) => entry.decision === 'rejected'));

  const comments = handle.sqlite
    .prepare('SELECT body FROM comments WHERE issue_id = ?')
    .all('issue-1') as Array<{ body: string }>;
  assert.equal(comments.length, 1);
  assert.match(comments[0]!.body, /被策略终止/);
});

test('审批通过 → run 正常执行到 succeeded', async (t) => {
  const { runService, policy, issueId } = setup(t, {
    executor: async () => ({ exitCode: 0, stdout: 'ok' }),
  });

  const run = runService.start(issueId, { agentId: 'agent-1', commands: ['rm -rf dist'] });
  const [approval] = policy.listPending(run.id);
  policy.resolveApproval(approval!.id, 'approved', { type: 'user', id: 'u1' });

  const started = runService.applyApproval(run.id, 'allow');
  assert.equal(started.state, 'running');

  await waitFor(() => runService.get(run.id).state === 'succeeded');
  assert.equal(runService.get(run.id).state, 'succeeded');
});

test('运行中 tool_call（危险命令）被拦截 → run canceled，事件里有 policy_blocked', async (t) => {
  const { runService, handle, issueId } = setup(t, {
    executor: async ({ emit }) => {
      emit('tool_call', { name: 'run_shell', arguments: { command: 'rm -rf /var/data' } });
      return { exitCode: 0 };
    },
  });

  const run = runService.start(issueId, { agentId: 'agent-1', commands: ['pnpm test'] });
  await waitFor(() => {
    const state = runService.get(run.id).state;
    return state === 'canceled' || state === 'failed' || state === 'succeeded';
  });

  const final = runService.get(run.id);
  assert.equal(final.state, 'canceled');
  assert.equal(final.errorCode, 'POLICY_DENIED');

  const events = runService.events(run.id);
  assert.ok(events.some((event) => event.type === 'policy_blocked'));

  const row = handle.db.select().from(runs).where(eq(runs.id, run.id)).get();
  assert.equal(row?.status, 'canceled');
});

test('运行中工具写越界路径 → deny 并 cancel run', async (t) => {
  const { runService, dir, issueId } = setup(t, {
    executor: async ({ emit }) => {
      emit('tool_call', { name: 'write_file', arguments: { file_path: '../outside.txt' } });
      return { exitCode: 0 };
    },
  });

  const run = runService.start(issueId, { agentId: 'agent-1', commands: ['pnpm test'] });
  await waitFor(() => runService.get(run.id).state !== 'queued' && runService.get(run.id).state !== 'running');

  const final = runService.get(run.id);
  assert.equal(final.state, 'canceled');
  assert.match(final.errorMessage ?? '', /越界路径|策略/);
  assert.ok(dir.length > 0);
});

test('真实适配器 payload：write_file {file_path:"../outside"} 越界 → deny 并 cancel run', async (t) => {
  const { runService, issueId } = setup(t, {
    executor: async ({ emit }) => {
      // 与 claude.ts:270 同形状：{ callId, name, arguments: part.input }
      emit('tool_call', {
        callId: 'toolu_1',
        name: 'write_file',
        arguments: { file_path: '../outside/secret.txt', content: 'x' },
      });
      return { exitCode: 0 };
    },
  });

  const run = runService.start(issueId, { agentId: 'agent-1', commands: ['pnpm test'] });
  await waitFor(() => {
    const state = runService.get(run.id).state;
    return state === 'canceled' || state === 'failed' || state === 'succeeded';
  });

  const final = runService.get(run.id);
  assert.equal(final.state, 'canceled');
  assert.match(final.errorMessage ?? '', /越界路径|策略/);
  assert.ok(runService.events(run.id).some((event) => event.type === 'policy_blocked'));
});

test('真实适配器 payload：arguments.command="rm -rf /" → 命中危险命令并 cancel', async (t) => {
  const { runService, issueId } = setup(t, {
    executor: async ({ emit }) => {
      // 与 gemini.ts:222 同形状：arguments 直接是参数对象
      emit('tool_call', { callId: 'c1', name: 'bash', arguments: { command: 'rm -rf /var/data' } });
      return { exitCode: 0 };
    },
  });

  const run = runService.start(issueId, { agentId: 'agent-1', commands: ['pnpm test'] });
  await waitFor(() => {
    const state = runService.get(run.id).state;
    return state === 'canceled' || state === 'failed' || state === 'succeeded';
  });

  assert.equal(runService.get(run.id).state, 'canceled');
  const blocked = runService.events(run.id).find((event) => event.type === 'policy_blocked');
  assert.ok(blocked);
  assert.equal((blocked.payload as { ruleId?: string }).ruleId, 'danger-rm-rf');
});

test('工作区内写入 file_path 不拦截（放行）', async (t) => {
  const { runService, issueId } = setup(t, {
    executor: async ({ emit }) => {
      emit('tool_call', { callId: 'c2', name: 'write_file', arguments: { file_path: 'src/ok.ts' } });
      return { exitCode: 0 };
    },
  });

  const run = runService.start(issueId, { agentId: 'agent-1', commands: ['pnpm test'] });
  await waitFor(() => runService.get(run.id).state === 'succeeded' || runService.get(run.id).state === 'canceled');
  assert.equal(runService.get(run.id).state, 'succeeded');
});

test('awaiting_approval 也算活跃：同 issue 第二个 start 被 409（DB 索引同样拦住）', (t) => {
  const { runService, handle, issueId } = setup(t);

  const first = runService.start(issueId, { agentId: 'agent-1', commands: ['rm -rf build'] });
  assert.equal(first.state, 'awaiting_approval');

  assert.throws(
    () => runService.start(issueId, { agentId: 'agent-1', commands: ['rm -rf dist'] }),
    (error: unknown) => {
      assert.equal((error as { code?: string }).code, 'CONFLICT');
      return true;
    },
  );

  // DB 级防线同样生效（绕过 service 直接插入）
  assert.throws(
    () =>
      handle.db
        .insert(runs)
        .values({ id: 'run-bypass', issueId, agentId: 'agent-1', status: 'awaiting_approval' })
        .run(),
    /UNIQUE constraint failed/,
  );
});

test('待审批 run 可取消（无 runtime 不走 409）', (t) => {
  const { runService, issueId } = setup(t);
  const run = runService.start(issueId, { agentId: 'agent-1', commands: ['git push --force origin dev'] });
  assert.equal(run.state, 'awaiting_approval');

  const canceled = runService.cancel(run.id);
  assert.equal(canceled.state, 'canceled');
  assert.equal(canceled.errorCode, 'CANCELED');
});

test('MCP 委托不继承普通派单总时限，显式超时仍保留', async t => {
  const limits: (number | undefined)[] = [];
  const { runService, issueId } = setup(t, { executor: async input => {
    limits.push(input.timeoutMs);
    return { exitCode: 0 };
  } });
  const first = runService.start(issueId, { agentId: 'agent-1', delegated: true });
  await waitFor(() => runService.get(first.id).state === 'succeeded');
  const second = runService.start(issueId, { agentId: 'agent-1', delegated: true, timeoutMs: 5000 });
  await waitFor(() => runService.get(second.id).state === 'succeeded');
  assert.deepEqual(limits, [0, 5000]);
});
