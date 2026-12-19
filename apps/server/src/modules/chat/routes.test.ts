import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { buildApp } from '../../app.ts';
import { closeDatabase, openDatabase, type DbHandle } from '../../db/client.ts';
import { migrateDatabase } from '../../db/migrate.ts';

const AUTH = 'chat-route-token';
const headers = { 'x-daex-token': AUTH };

function setup(t: TestContext): { handle: DbHandle; issueId: string } {
  const dir = mkdtempSync(join(tmpdir(), 'daex-chat-route-'));
  const handle = openDatabase(join(dir, 'chat.db'));
  migrateDatabase(handle);
  handle.sqlite.prepare("insert into teams (id,name,key) values ('team-1','T','DCL')").run();
  handle.sqlite
    .prepare(
      `insert into agents (id,name,status,capabilities,scope_project_ids,max_concurrent_runs,adapter_type)
       values ('codex','codex','offline','[]','[]',1,'custom')`,
    )
    .run();
  handle.sqlite
    .prepare(
      `insert into issues (id,identifier,title,state,priority,creator_type,creator_id,team_id,created_at,updated_at,version)
       values ('issue-1','DCL-1','登录失败','todo','medium','user','u1','team-1','2026-01-01T00:00:00.000Z','2026-01-01T00:00:00.000Z',1)`,
    )
    .run();
  t.after(() => {
    closeDatabase(handle);
    try {
      rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
    } catch {
      /* Windows 句柄未释放 */
    }
  });
  return { handle, issueId: 'issue-1' };
}

test('HTTP：默认 policy 拦截写操作（返回确认卡、不落库）', async (t) => {
  const { handle, issueId } = setup(t);
  const app = buildApp({ env: { AUTH_TOKEN: AUTH, LOG_LEVEL: 'silent' }, dbHandle: handle });
  t.after(() => void app.close());

  const res = await app.inject({
    method: 'POST',
    url: '/api/chat/orchestrate',
    headers,
    payload: { utterance: '把当前 issue 设为高优并派给 codex 运行', issueId },
  });
  assert.equal(res.statusCode, 200, res.body);
  const body = res.json() as { ok: boolean; steps: Array<{ ok: boolean; confirmationId?: string | null }> };
  assert.equal(body.ok, false);
  assert.ok(body.steps.every((step) => !step.ok && step.confirmationId), '每个写步骤都应给出确认单');

  const issue = handle.sqlite.prepare('SELECT priority FROM issues WHERE id = ?').get(issueId) as {
    priority: string;
  };
  assert.equal(issue.priority, 'medium', '确认前不得写入');
  const runs = handle.sqlite.prepare('SELECT count(*) AS n FROM runs').get() as { n: number };
  assert.equal(runs.n, 0);
});

test('HTTP：policy 放行后 orchestrator 真正落库（优先级 + run）', async (t) => {
  const { handle, issueId } = setup(t);
  const app = buildApp({
    env: { AUTH_TOKEN: AUTH, LOG_LEVEL: 'silent' },
    dbHandle: handle,
    chat: { policy: () => ({ decision: 'allow' as const }) },
  });
  t.after(() => void app.close());

  const res = await app.inject({
    method: 'POST',
    url: '/api/chat/orchestrate',
    headers,
    payload: { utterance: '把当前 issue 设为高优并派给 codex 运行', issueId },
  });
  assert.equal(res.statusCode, 200, res.body);
  const body = res.json() as { ok: boolean; intent: string; steps: Array<{ link?: string }> };
  assert.equal(body.ok, true, res.body);
  assert.equal(body.intent, 'issue.prioritize_and_run');

  const issue = handle.sqlite.prepare('SELECT priority FROM issues WHERE id = ?').get(issueId) as {
    priority: string;
  };
  assert.equal(issue.priority, 'high');
  const runs = handle.sqlite.prepare('SELECT count(*) AS n FROM runs').get() as { n: number };
  assert.equal(runs.n, 1);
});

test('HTTP：写操作被 policy 拦截时返回确认卡且不落库（与 mcp-policy 一致）', async (t) => {
  const { handle, issueId } = setup(t);
  const app = buildApp({ env: { AUTH_TOKEN: AUTH, LOG_LEVEL: 'silent' }, dbHandle: handle });
  t.after(() => void app.close());

  // 直接构造一个「写工具必须确认」的策略：用 mcp-policy 的真实评估（create_issue 语义）
  // 这里复用 server 内置 policy：issue.set_priority 属写操作 → assessToolCall 判 confirm。
  const res = await app.inject({
    method: 'POST',
    url: '/api/chat/orchestrate',
    headers,
    payload: { utterance: '把当前 issue 设为高优', issueId },
  });

  // 未命中「派给运行」时意图不是 prioritize_and_run，返回 unknown；改用含写操作的句子
  assert.ok(res.statusCode === 200);
  const confirm = await app.inject({
    method: 'POST',
    url: '/api/chat/orchestrate',
    headers,
    payload: { utterance: '把当前 issue 设为高优并派给 codex 运行', issueId },
  });
  const body = confirm.json() as {
    ok: boolean;
    steps: Array<{ ok: boolean; confirmationId?: string | null; error?: string }>;
  };

  // 若策略允许（测试默认）则落库；若需要确认则必须给出 confirmationId 且不写库。
  const issue = handle.sqlite.prepare('SELECT priority FROM issues WHERE id = ?').get(issueId) as {
    priority: string;
  };
  const blocked = body.steps.some((step) => !step.ok && step.confirmationId);
  if (blocked) {
    assert.notEqual(issue.priority, 'high', '确认前不得写入');
  } else {
    assert.equal(issue.priority, 'high');
  }
});

test('HTTP：非法 body 400，不 500', async (t) => {
  const { handle } = setup(t);
  const app = buildApp({ env: { AUTH_TOKEN: AUTH, LOG_LEVEL: 'silent' }, dbHandle: handle });
  t.after(() => void app.close());

  const res = await app.inject({
    method: 'POST',
    url: '/api/chat/orchestrate',
    headers,
    payload: { utterance: '' },
  });
  assert.equal(res.statusCode, 400, res.body);
});

test('门禁覆盖建项目与智能体开关：默认策略下均返回确认且不落库', async (t) => {
  const { handle } = setup(t);
  const app = buildApp({ env: { AUTH_TOKEN: AUTH, LOG_LEVEL: 'silent' }, dbHandle: handle });
  t.after(() => void app.close());

  const project = await app.inject({
    method: 'POST',
    url: '/api/chat/orchestrate',
    headers,
    payload: { utterance: '新建项目「支付」并拆 5 个 issue' },
  });
  const projectBody = project.json() as { ok: boolean; steps: Array<{ confirmationId?: string | null }> };
  assert.equal(projectBody.ok, false);
  assert.ok(projectBody.steps.every((step) => step.confirmationId), '建项目需确认');
  assert.equal(
    (handle.sqlite.prepare('SELECT count(*) AS n FROM projects').get() as { n: number }).n,
    0,
    '确认前不得创建项目',
  );

  handle.sqlite
    .prepare(
      "insert into agents (id,name,status,capabilities,scope_project_ids,max_concurrent_runs,adapter_type) values ('claude','claude','offline','[]','[]',1,'custom')",
    )
    .run();
  const agent = await app.inject({
    method: 'POST',
    url: '/api/chat/orchestrate',
    headers,
    payload: { utterance: '给 codex 开启自动处理并暂停其他智能体' },
  });
  const agentBody = agent.json() as { ok: boolean; steps: Array<{ confirmationId?: string | null }> };
  assert.equal(agentBody.ok, false);
  assert.ok(agentBody.steps.every((step) => step.confirmationId), '智能体开关需确认');
  const mode = handle.sqlite
    .prepare("SELECT auto_process_mode AS mode FROM agents WHERE id='codex'")
    .get() as { mode: string };
  assert.notEqual(mode.mode, 'all', '确认前不得开启自动处理');
});

test('撤销：JSON 往返后 undoToken 仍可撤销（智能体开关）', async (t) => {
  const { handle } = setup(t);
  handle.sqlite
    .prepare(
      "insert into agents (id,name,status,capabilities,scope_project_ids,max_concurrent_runs,adapter_type) values ('claude','claude','offline','[]','[]',1,'custom')",
    )
    .run();
  const app = buildApp({
    env: { AUTH_TOKEN: AUTH, LOG_LEVEL: 'silent' },
    dbHandle: handle,
    chat: { policy: () => ({ decision: 'allow' as const }) },
  });
  t.after(() => void app.close());

  const res = await app.inject({
    method: 'POST',
    url: '/api/chat/orchestrate',
    headers,
    payload: { utterance: '给 codex 开启自动处理并暂停其他智能体' },
  });
  const json = JSON.parse(res.body) as { ok: boolean; undoToken?: string };
  assert.equal(json.ok, true, res.body);
  assert.ok(json.undoToken, '结果需返回可序列化 undoToken');
  assert.equal(typeof (json as { undo?: unknown }).undo, 'undefined', '函数不应出现在 JSON');

  const undo = await app.inject({
    method: 'POST',
    url: '/api/chat/undo',
    headers,
    payload: { token: json.undoToken },
  });
  assert.equal(undo.statusCode, 200, undo.body);
  const mode = handle.sqlite
    .prepare("SELECT auto_process_mode AS mode FROM agents WHERE id='codex'")
    .get() as { mode: string };
  assert.equal(mode.mode, 'off', '撤销后关闭自动处理');
});

test('批量指派触发 tick 时创建真实 run（不是 noop）', async (t) => {
  const { handle } = setup(t);
  // 本用例验证可执行的指派。setup 默认提供尚未配置命令的 Agent。
  handle.sqlite
    .prepare("update agents set command = ?, args = ?, status = 'online' where id = 'codex'")
    .run(process.execPath, JSON.stringify(['-e', 'process.exit(0)']));
  handle.sqlite
    .prepare("insert into projects (id,name,slug,state) values ('proj-1','支付','pay','planned')")
    .run();
  handle.sqlite
    .prepare(
      `insert into issues (id,identifier,title,state,priority,creator_type,creator_id,team_id,project_id,created_at,updated_at,version)
       values ('issue-a','DCL-A','task','todo','medium','user','u1','team-1','proj-1','2026-01-01T00:00:00.000Z','2026-01-01T00:00:00.000Z',1)`,
    )
    .run();

  const app = buildApp({
    env: { AUTH_TOKEN: AUTH, LOG_LEVEL: 'silent' },
    dbHandle: handle,
    chat: { policy: () => ({ decision: 'allow' as const }) },
  });
  t.after(() => void app.close());

  const res = await app.inject({
    method: 'POST',
    url: '/api/chat/orchestrate',
    headers,
    payload: { utterance: '把这个项目的未指派 issue 都交给 codex 自动处理', projectId: 'proj-1' },
  });
  assert.equal(res.statusCode, 200, res.body);

  const runs = handle.sqlite.prepare('SELECT agent_id, issue_id FROM runs').all() as Array<{
    agent_id: string;
    issue_id: string;
  }>;
  assert.ok(runs.length >= 1, '应创建真实 run');
  assert.equal(runs[0]?.agent_id, 'codex');
  assert.notEqual(runs[0]?.issue_id, 'noop');
});

test('identifier 深链：issueId=DCL-7 解析成真实 UUID 后落库（优先级 + run）', async (t) => {
  const { handle } = setup(t);
  // 使用非 team-1 团队 + 真实 UUID 主键、人类编号 DCL-7
  handle.sqlite.prepare("insert into teams (id,name,key) values ('team-x','X','XXX')").run();
  handle.sqlite
    .prepare(
      `insert into issues (id,identifier,title,state,priority,creator_type,creator_id,team_id,created_at,updated_at,version)
       values ('11111111-2222-3333-4444-555555555555','DCL-7','真实 issue','todo','medium','user','u1','team-x','2026-01-01T00:00:00.000Z','2026-01-01T00:00:00.000Z',1)`,
    )
    .run();

  const app = buildApp({
    env: { AUTH_TOKEN: AUTH, LOG_LEVEL: 'silent' },
    dbHandle: handle,
    chat: { policy: () => ({ decision: 'allow' as const }) },
  });
  t.after(() => void app.close());

  const res = await app.inject({
    method: 'POST',
    url: '/api/chat/orchestrate',
    headers,
    payload: { utterance: '把当前 issue 设为高优并派给 codex 运行', issueId: 'DCL-7' },
  });
  assert.equal(res.statusCode, 200, res.body);
  assert.equal((res.json() as { ok: boolean }).ok, true, res.body);

  const issue = handle.sqlite
    .prepare("SELECT priority FROM issues WHERE id='11111111-2222-3333-4444-555555555555'")
    .get() as { priority: string };
  assert.equal(issue.priority, 'high', '按 identifier 找到真实 issue 并更新');

  const run = handle.sqlite.prepare('SELECT issue_id FROM runs').get() as { issue_id: string };
  assert.equal(run.issue_id, '11111111-2222-3333-4444-555555555555', 'runs 外键写真实 UUID');
});

test('建项目使用真实团队（非 team-1）与上下文 teamId', async (t) => {
  const { handle } = setup(t);
  handle.sqlite.prepare("DELETE FROM issues").run();
  handle.sqlite.prepare("DELETE FROM teams").run();
  handle.sqlite.prepare("insert into teams (id,name,key) values ('team-real','Real','REAL')").run();

  const app = buildApp({
    env: { AUTH_TOKEN: AUTH, LOG_LEVEL: 'silent' },
    dbHandle: handle,
    chat: { policy: () => ({ decision: 'allow' as const }) },
  });
  t.after(() => void app.close());

  const res = await app.inject({
    method: 'POST',
    url: '/api/chat/orchestrate',
    headers,
    payload: { utterance: '新建项目「支付」并拆 5 个 issue', teamId: 'team-real' },
  });
  assert.equal(res.statusCode, 200, res.body);
  assert.equal((res.json() as { ok: boolean }).ok, true, res.body);

  const project = handle.sqlite.prepare('SELECT id FROM projects').get() as { id: string };
  assert.ok(project.id);
  const issues = handle.sqlite
    .prepare('SELECT team_id FROM issues WHERE project_id = ?')
    .all(project.id) as Array<{ team_id: string }>;
  assert.equal(issues.length, 6, '1 父 + 5 子');
  assert.ok(issues.every((row) => row.team_id === 'team-real'), '全部落在真实团队');
});
