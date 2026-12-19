import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import childProcess, { execFileSync } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { syncBuiltinESMExports } from 'node:module';
import { PassThrough } from 'node:stream';
import test, { type TestContext } from 'node:test';
import { CodexAppServerAdapter, type CodexAppServerMessage } from '@daex/adapters';
import { buildApp } from '../../app.ts';
import { closeDatabase, openDatabase, type DbHandle } from '../../db/client.ts';
import { migrateDatabase } from '../../db/migrate.ts';
import { issues, teams } from '../../db/schema.ts';
import { branchNameFor, captureDiff, dirtyFiles, prepareWorkspace } from '../../lib/git.ts';
import type { RunExecutor } from './service.ts';

const AUTH = 'run-token';
const headers = { 'x-daex-token': AUTH };

function createAgent(handle: DbHandle): void {
  handle.sqlite
    .prepare(
      "insert into agents (id, name, status, capabilities, scope_project_ids, max_concurrent_runs, adapter_type) " +
        "values ('agent-1','Agent One','offline','[]','[]',1,'custom')",
    )
    .run();
}

function tempDir(t: TestContext): string {
  const dir = mkdtempSync(join(tmpdir(), 'daex-runs-'));
  t.after(() => {
    try {
      rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 50 });
    } catch {
      // Windows 上 SQLite WAL 句柄可能仍被系统短暂持有；清理失败不影响断言。
    }
  });
  return dir;
}

function setup(t: TestContext): { handle: DbHandle; issueId: string; app: ReturnType<typeof buildApp> } {
  const dir = tempDir(t);
  const path = join(dir, 'daex.db');
  const handle = openDatabase(path);
  migrateDatabase(handle);
  handle.db.insert(teams).values({ id: 'team-dcl', name: 'Daex', key: 'DCL' }).run();
  createAgent(handle);
  handle.db
    .insert(issues)
    .values({
      id: 'issue-1',
      identifier: 'DCL-1',
      title: 'Run orchestration',
      description: 'desc',
      state: 'todo',
      priority: 'medium',
      creatorType: 'user',
      creatorId: 'u1',
      teamId: 'team-dcl',
    })
    .run();

  const app = buildApp({
    env: { AUTH_TOKEN: AUTH, LOG_LEVEL: 'silent', DB_PATH: path },
    runs: { db: handle, defaultTimeoutMs: 5_000 },
  });
  t.after(async () => {
    await app.close();
    closeDatabase(handle);
  });
  return { handle, issueId: 'issue-1', app };
}

/** 建一个真实 git 仓库（干净工作区）用于分支/脏检查。 */
function gitRepo(t: TestContext): string {
  const dir = tempDir(t);
  const run = (args: string[]): void => {
    execFileSync('git', args, { cwd: dir, stdio: 'ignore' });
  };
  run(['init', '-q']);
  run(['config', 'user.email', 'test@daex.local']);
  run(['config', 'user.name', 'daex-test']);
  writeFileSync(join(dir, 'README.md'), '# repo\n', 'utf8');
  run(['add', '.']);
  run(['commit', '-q', '-m', 'init']);
  return dir;
}

test('分支命名：daex/<issue>-<slug>，中文标题保留但去掉危险字符', () => {
  assert.equal(branchNameFor('DCL-1', 'Run orchestration'), 'daex/DCL-1-run-orchestration');
  assert.equal(branchNameFor('DCL-2', '修复 登录 '/**/), 'daex/DCL-2-修复-登录');
  assert.equal(branchNameFor('DCL-3', '!!!'), 'daex/DCL-3-run');
});

test('git：脏工作区保护 + 分支创建', (t) => {
  const repo = gitRepo(t);
  assert.deepEqual(dirtyFiles(repo), []);
  assert.equal(prepareWorkspace(repo, 'daex/DCL-1-test').ok, true);

  writeFileSync(join(repo, 'dirty.txt'), 'x', 'utf8');
  const dirty = prepareWorkspace(repo, 'daex/DCL-1-test');
  assert.equal(dirty.ok, false);
  assert.match(dirty.error ?? '', /未提交改动/);
});

test('同一 issue 并发 start：第二次 409（只允许 1 个活跃 run）', async (t) => {
  const { handle, issueId } = setup(t);
  let release: () => void = () => undefined;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const slow: RunExecutor = async () => {
    await gate;
    return { exitCode: 0, stdout: 'ok' };
  };

  const app2 = buildApp({
    env: { AUTH_TOKEN: AUTH, LOG_LEVEL: 'silent' },
    runs: { executor: slow, db: handle },
  });

  const first = await app2.inject({
    method: 'POST',
    url: `/api/issues/${issueId}/run`,
    headers,
    payload: { agentId: 'agent-1' },
  });
  assert.equal(first.statusCode, 202, first.body);

  const second = await app2.inject({
    method: 'POST',
    url: `/api/issues/${issueId}/run`,
    headers,
    payload: { agentId: 'agent-1' },
  });
  assert.equal(second.statusCode, 409, second.body);
  assert.equal(second.json().error.code, 'CONFLICT');

  release();
  await waitForState(app2, first.json().id as string, 'succeeded');
  await app2.close();
});

test('成功：评论回写 + issue 转 in_review + 事件与产物', async (t) => {
  const { handle, issueId } = setup(t);
  const repo = gitRepo(t);
  const executor: RunExecutor = async ({ workdir, emit }) => {
    writeFileSync(join(workdir, 'out.txt'), 'hello', 'utf8');
    emit('text', { text: 'done' });
    return { exitCode: 0, stdout: 'ok', artifacts: ['out.txt'] };
  };
  const app2 = buildApp({
    env: { AUTH_TOKEN: AUTH, LOG_LEVEL: 'silent' },
    runs: { executor, db: handle, defaultTimeoutMs: 5_000 },
  });
  t.after(() => void app2.close());

  const start = await app2.inject({
    method: 'POST',
    url: `/api/issues/${issueId}/run`,
    headers,
    payload: { agentId: 'agent-1', repoPath: repo },
  });
  assert.equal(start.statusCode, 202, start.body);
  const runId = start.json().id as string;

  const done = await waitForState(app2, runId, 'succeeded');
  assert.equal(done.state, 'succeeded', JSON.stringify(done));

  const issue = handle.sqlite.prepare('SELECT state FROM issues WHERE id = ?').get(issueId) as {
    state: string;
  };
  assert.equal(issue.state, 'in_review');

  const comment = handle.sqlite
    .prepare('SELECT body FROM comments WHERE issue_id = ?')
    .get(issueId) as { body: string } | undefined;
  assert.ok(comment, '成功后应写评论');
  assert.match(comment.body, /执行成功/);
  assert.match(comment.body, /提交：/);

  const events = await app2.inject({ method: 'GET', url: `/api/runs/${runId}/events` });
  assert.equal(events.statusCode, 200);
  assert.ok(events.json().events.length >= 2);

  const detail = await app2.inject({ method: 'GET', url: `/api/runs/${runId}` });
  assert.match(detail.json().log ?? '', /ok/);
});

test('失败：保留日志与退出码', async (t) => {
  const { handle, issueId } = setup(t);
  const executor: RunExecutor = async () => ({ exitCode: 2, stdout: 'boom-out', stderr: 'boom-err' });
  const app = buildApp({
    env: { AUTH_TOKEN: AUTH, LOG_LEVEL: 'silent' },
    runs: { executor, db: handle, defaultTimeoutMs: 5_000 },
  });
  t.after(() => void app.close());

  const start = await app.inject({
    method: 'POST',
    url: `/api/issues/${issueId}/run`,
    headers,
    payload: { agentId: 'agent-1' },
  });
  const runId = start.json().id as string;
  const failed = await waitForState(app, runId, 'failed');
  assert.equal(failed.errorCode, 'EXIT_CODE');
  assert.equal(failed.exitCode, 2, '失败退出码必须落库并出现在 API');
  assert.ok(failed.logPath, '日志应持久化到文件并返回路径');

  const detail = await app.inject({ method: 'GET', url: `/api/runs/${runId}` });
  assert.match(detail.json().log ?? '', /boom-err/);
  assert.equal(detail.json().exitCode, 2);
  assert.equal(detail.json().logPath, failed.logPath);
});

test('Codex App Server：默认运行入口写入唯一协议终态与安全错误摘要', async (t) => {
  const { handle, app, issueId } = setup(t);
  const cwd = tempDir(t);
  handle.sqlite.prepare('UPDATE agents SET adapter_type = ?, adapter_config = ?, cwd = ?').run(
    'codex', JSON.stringify({ codex: { transport: 'app-server' } }), cwd,
  );
  const privateValue = 'fixture-client-metadata-value';
  t.mock.method(CodexAppServerAdapter.prototype, 'detect', async () => true);
  let turn = 0;
  const spawn = t.mock.method(childProcess, 'spawn', () => {
    const threadId = `thread-${++turn}`;
    const turnId = `turn-${turn}`;
    const status = ['failed', 'completed', 'interrupted'][turn - 1];
    const child = Object.assign(new EventEmitter(), {
      stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(), exitCode: 0,
    });
    const send = (message: CodexAppServerMessage): void => {
      child.stdout.write(`${JSON.stringify(message)}\n`);
    };
    child.stdin.on('data', (data: Buffer) => {
      const { id, method } = JSON.parse(data.toString()) as CodexAppServerMessage;
      if (method === 'initialize') send({ id, result: {} });
      if (method === 'thread/start') send({ id, result: { thread: { id: threadId } } });
      if (method !== 'turn/start') return;
      send({ id, result: { turn: { id: turnId } } });
      const terminal = {
        method: 'turn/completed',
        params: {
          threadId,
          turn: {
            id: turnId, status,
            ...(status === 'failed' ? { error: { message: `unexpected status 400: ${privateValue}` } } : {}),
          },
        },
      };
      send(terminal);
      send(terminal);
      queueMicrotask(() => child.emit('close', 0, null));
    });
    return child;
  });
  syncBuiltinESMExports();
  t.after(() => {
    spawn.mock.restore();
    syncBuiltinESMExports();
  });

  for (const [state, code] of [['failed', 'INVALID_REQUEST'], ['succeeded', null], ['canceled', 'CANCELED']] as const) {
    const start = await app.inject({
      method: 'POST', url: `/api/issues/${issueId}/run`, headers,
      payload: { agentId: 'agent-1', sessionMode: 'new', sessionKey: `fixture-${state}` },
    });
    assert.equal(start.statusCode, 202, start.body);
    const id = start.json().id as string;
    const run = await waitForState(app, id, state);
    assert.equal(run.errorCode, code);
    const replay = await app.inject({ method: 'GET', url: `/api/runs/${id}/events` });
    const events = replay.json().events as { type: string; payload: unknown }[];
    assert.deepEqual(events.filter(({ type }) => type === 'done').map(({ payload }) => payload), [
      { status: state, exitCode: state === 'succeeded' ? 0 : null },
    ]);
    if (state === 'failed') {
      assert.ok(typeof run.errorMessage === 'string');
      assert.match(run.errorMessage, /HTTP 400/);
      assert.deepEqual(events.find(({ type }) => type === 'error')?.payload, {
        code, message: run.errorMessage, retryable: false,
      });
      assert.ok(!JSON.stringify(run).includes(privateValue));
      assert.ok(!replay.body.includes(privateValue));
    }
  }
});

test('取消：活跃 run 可取消并落到 canceled', async (t) => {
  const { handle, issueId } = setup(t);
  let release: () => void = () => undefined;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const executor: RunExecutor = async ({ signal, emit }) => {
    await Promise.race([
      gate,
      new Promise<void>((resolve) => signal.addEventListener('abort', () => resolve(), { once: true })),
    ]);
    emit('status', { status: 'running', detail: 'late replay' });
    return { exitCode: 0 };
  };
  const app = buildApp({
    env: { AUTH_TOKEN: AUTH, LOG_LEVEL: 'silent' },
    runs: { executor, db: handle, defaultTimeoutMs: 10_000 },
  });
  t.after(() => void app.close());

  const start = await app.inject({
    method: 'POST',
    url: `/api/issues/${issueId}/run`,
    headers,
    payload: { agentId: 'agent-1' },
  });
  const runId = start.json().id as string;

  const canceled = await app.inject({
    method: 'POST',
    url: `/api/runs/${runId}/cancel`,
    headers,
  });
  assert.equal(canceled.statusCode, 200, canceled.body);
  release();
  const run = await waitForState(app, runId, 'canceled');
  assert.equal(run.state, 'canceled');
  // 等异步执行器的 finally 走完，避免测试结束后还在写库
  await new Promise((resolve) => setTimeout(resolve, 50));
  const replay = await app.inject({ method: 'GET', url: `/api/runs/${runId}/events` });
  const events = replay.json().events as { type: string; payload: unknown }[];
  assert.deepEqual(events.filter(({ type }) => type === 'done').map(({ payload }) => payload), [
    { status: 'canceled', exitCode: null },
  ]);
  assert.ok(!replay.body.includes('late replay'));
  await app.close();
});

test('数据库 partial unique index：同一 issue 第二条活跃 run 被拒绝', (t) => {
  const { handle } = setup(t);
  const insert = handle.sqlite.prepare(
    "INSERT INTO runs (id, agent_id, issue_id, status) VALUES (?, 'agent-1', 'issue-1', 'queued')",
  );
  insert.run('run-index-1');
  assert.throws(() => insert.run('run-index-2'), /UNIQUE constraint failed/);
});

test('非法 body：缺 agentId → 400', async (t) => {
  const { app, issueId } = setup(t);
  const res = await app.inject({
    method: 'POST',
    url: `/api/issues/${issueId}/run`,
    headers,
    payload: {},
  });
  assert.equal(res.statusCode, 400, res.body);
  assert.equal(res.json().error.code, 'VALIDATION_ERROR');
});

test('captureDiff 能拿到未提交改动', (t) => {
  const repo = gitRepo(t);
  writeFileSync(join(repo, 'new.txt'), 'x', 'utf8');
  assert.match(captureDiff(repo), /untracked|new\.txt/);
});

async function waitForState(
  app: ReturnType<typeof buildApp>,
  runId: string,
  state: string,
  timeoutMs = 5_000,
): Promise<Record<string, unknown>> {
  const deadline = Date.now() + timeoutMs;
  let last: Record<string, unknown> = {};
  while (Date.now() < deadline) {
    const res = await app.inject({ method: 'GET', url: `/api/runs/${runId}` });
    last = res.json() as Record<string, unknown>;
    if (last.state === state) return last;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error(`等待 ${state} 超时，最后状态 ${JSON.stringify(last)}`);
}

test('紧急停止：agentId 过滤 + /api/agents/:id/stop 取消全部活跃 run', async (t) => {
  const { handle } = setup(t);
  // 用永不结束的 executor 保证 run 处于活跃状态，停止才有意义。
  const hanging: RunExecutor = () => new Promise(() => {});
  const app = buildApp({
    env: { AUTH_TOKEN: AUTH, LOG_LEVEL: 'silent' },
    runs: { executor: hanging, db: handle },
  });
  t.after(async () => {
    await app.close();
  });

  const first = await app.inject({
    method: 'POST',
    url: '/api/issues/issue-1/run',
    headers,
    payload: { agentId: 'agent-1' },
  });
  assert.equal(first.statusCode, 202, first.body);

  const byAgent = await app.inject({ method: 'GET', url: '/api/runs?agentId=agent-1', headers });
  assert.equal(byAgent.statusCode, 200, byAgent.body);
  const items = (byAgent.json() as { items: Array<{ agentId: string }> }).items;
  assert.ok(items.length >= 1);
  assert.ok(items.every((item) => item.agentId === 'agent-1'));

  const other = await app.inject({ method: 'GET', url: '/api/runs?agentId=agent-nope', headers });
  assert.deepEqual((other.json() as { items: unknown[] }).items, []);

  const stop = await app.inject({ method: 'POST', url: '/api/agents/agent-1/stop', headers, payload: {} });
  assert.equal(stop.statusCode, 200, stop.body);
  assert.ok((stop.json() as { canceled: number }).canceled >= 1);

  const after = await app.inject({ method: 'GET', url: '/api/runs?agentId=agent-1', headers });
  const allCanceled = (after.json() as { items: Array<{ state: string }> }).items.every(
    (item) => !['queued', 'running', 'awaiting_approval', 'awaiting_input'].includes(item.state),
  );
  assert.ok(allCanceled, '停止后不应有活跃 run');
});

test('紧急停止：running + awaiting_approval 同时存在时全部 canceled', async (t) => {
  const { handle } = setup(t);
  const hanging: RunExecutor = () => new Promise(() => {});
  const app = buildApp({
    env: { AUTH_TOKEN: AUTH, LOG_LEVEL: 'silent' },
    runs: { executor: hanging, db: handle },
  });
  t.after(async () => {
    await app.close();
  });

  const started = await app.inject({
    method: 'POST',
    url: '/api/issues/issue-1/run',
    headers,
    payload: { agentId: 'agent-1' },
  });
  assert.equal(started.statusCode, 202, started.body);
  const runningId = (started.json() as { id: string }).id;

  // 另一条 issue 上的待审批 run（无 runtime；同 issue 有活跃唯一约束）。
  handle.db
    .insert(issues)
    .values({
      id: 'issue-2',
      identifier: 'DCL-2',
      title: 'Waiting approval',
      state: 'todo',
      priority: 'medium',
      creatorType: 'user',
      creatorId: 'u1',
      teamId: 'team-dcl',
    })
    .run();
  handle.sqlite
    .prepare(
      "insert into runs (id, agent_id, issue_id, status, created_at, updated_at) " +
        "values ('run-awaiting','agent-1','issue-2','awaiting_approval', ?, ?)",
    )
    .run(new Date().toISOString(), new Date().toISOString());

  const stop = await app.inject({ method: 'POST', url: '/api/agents/agent-1/stop', headers, payload: {} });
  assert.equal(stop.statusCode, 200, stop.body);
  assert.equal((stop.json() as { canceled: number }).canceled, 2, 'running 与 awaiting 都应被取消');

  const rows = handle.sqlite
    .prepare("select id, status from runs where id in (?, 'run-awaiting')")
    .all(runningId) as Array<{ id: string; status: string }>;
  assert.deepEqual(rows.map((row) => row.status).sort(), ['canceled', 'canceled']);

  // 状态回到 idle：没有活跃 run 时状态聚合应为 idle（心跳新鲜时）。
  const status = await app.inject({ method: 'GET', url: '/api/agents/status', headers });
  assert.equal(status.statusCode, 200, status.body);
  const agentStatus = (status.json() as { items: Array<{ agentId: string; status: string }> }).items.find(
    (item) => item.agentId === 'agent-1',
  );
  assert.notEqual(agentStatus?.status, 'working');
});

test('未指定 repoPath 时 run 使用向导保存的默认工作目录', async (t) => {
  const wsFile = join(tmpdir(), `daex-ws-run-${Date.now()}.json`);
  const wsDir = mkdtempSync(join(tmpdir(), 'daex-ws-run-dir-'));
  writeFileSync(wsFile, JSON.stringify({ path: wsDir }), 'utf8');
  const previous = process.env['DAEX_WORKSPACE_FILE'];
  process.env['DAEX_WORKSPACE_FILE'] = wsFile;
  t.after(() => {
    if (previous === undefined) delete process.env['DAEX_WORKSPACE_FILE'];
    else process.env['DAEX_WORKSPACE_FILE'] = previous;
    try {
      rmSync(wsFile, { force: true });
      rmSync(wsDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    } catch {
      /* ignore */
    }
  });

  const { app, issueId } = setup(t);
  const started = await app.inject({
    method: 'POST',
    url: `/api/issues/${issueId}/run`,
    headers,
    payload: { agentId: 'agent-1' },
  });
  assert.equal(started.statusCode, 202, started.body);
  const run = started.json() as { workdir: string };
  assert.equal(run.workdir, wsDir, 'run 应落在向导保存的目录');
});
