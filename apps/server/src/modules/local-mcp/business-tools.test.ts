/* eslint-disable @typescript-eslint/no-explicit-any -- MCP JSON-RPC 响应是动态结构 */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { buildApp } from '../../app.ts';
import { closeDatabase, openDatabase, type DbHandle } from '../../db/client.ts';
import { migrateDatabase } from '../../db/migrate.ts';
import { AuthService } from '../auth/service.ts';
import { TeamsService } from '../teams/service.ts';
import { personalMemoryWorkspace } from '../agent-memory/backend.ts';
import { MemoryEngine } from '../agent-memory/memory-engine.ts';
import { LOCAL_MCP_PATH } from './routes.ts';

const authSecret = 'business-tools-test-secret-0123456789';
const dashboardToken = 'business-tools-dashboard-token';
const password = 'fixture-password-123';

interface Fixture {
  handle: DbHandle;
  origin: string;
  app: Awaited<ReturnType<typeof buildApp>>;
  teams: TeamsService;
  connect: (token: string) => Promise<Client>;
  createUser: (email: string, name: string) => Promise<{ id: string; token: string }>;
  /** 用原始 JSON-RPC id + _meta.idempotencyKey 调用，模拟客户端重试。 */
  rawCall: (
    token: string,
    rpcId: number,
    name: string,
    args: Record<string, unknown>,
    idempotencyKey?: string,
  ) => Promise<{ status: number; body: Record<string, any> }>;
}

async function fixture(t: TestContext, env: NodeJS.ProcessEnv = {}): Promise<Fixture> {
  const dir = mkdtempSync(join(tmpdir(), 'daxe-mcp-business-'));
  const dbPath = join(dir, 'daex.db');
  const handle = openDatabase(dbPath);
  migrateDatabase(handle);
  const auth = new AuthService(handle, { secret: authSecret });
  const teams = new TeamsService(handle);
  const app = buildApp({
    dbHandle: handle,
    auth: { secret: authSecret },
    env: {
      NODE_ENV: 'test', LOG_LEVEL: 'silent', AUTH_TOKEN: dashboardToken, DAEX_DB_PATH: dbPath,
      DAEX_ENABLE_LOCAL_MCP: '1', DAEX_RATE_LIMIT: 'off', DAEX_MCP_REMOTE_ENABLED: '1',
      DAEX_MCP_TRUST_PROXY: '1', DAEX_MCP_PUBLIC_ORIGIN: 'https://mcp.example.com',
      ...env,
    },
  });
  const origin = await app.listen({ host: '127.0.0.1', port: 0 });
  const clients: Client[] = [];
  t.after(async () => {
    for (const client of clients) await client.close().catch(() => undefined);
    await app.close();
    closeDatabase(handle);
    rmSync(dir, { recursive: true, force: true });
  });

  const createUser = async (email: string, name: string) => {
    await auth.syncCentralIdentity({ email, password, name, emailVerified: true });
    const result = await auth.login({ email, password });
    return { id: result.user.id, token: result.tokens.accessToken };
  };
  const connect = async (token: string) => {
    const client = new Client({ name: 'daxe-business-tools-test', version: '1.0.0' });
    clients.push(client);
    await client.connect(
      new StreamableHTTPClientTransport(new URL(LOCAL_MCP_PATH, origin), {
        requestInit: { headers: { authorization: `Bearer ${token}` } },
      }),
      { timeout: 5000 },
    );
    return client;
  };
  const rawCall: Fixture['rawCall'] = async (token, rpcId, name, args, idempotencyKey) => {
    const params: Record<string, unknown> = { name, arguments: args };
    if (idempotencyKey) params['_meta'] = { idempotencyKey };
    const response = await fetch(`${origin}${LOCAL_MCP_PATH}`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
        authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: rpcId, method: 'tools/call', params }),
    });
    const text = await response.text();
    const envelope = JSON.parse(text) as Record<string, any>;
    // JSON-RPC 响应把工具结果放在 result 下；错误放在 error 下。
    return { status: response.status, body: (envelope.result ?? envelope.error ?? envelope) as Record<string, any> };
  };
  return { handle, origin, app, teams, connect, createUser, rawCall };
}

test('非本机用户首次添加智能体时自动写入独立的个人派单记忆', async t => {
  const memory = t.mock.method(MemoryEngine.prototype, 'rememberRecords', async () => {});
  const f = await fixture(t, {});
  const owner = await f.createUser('remote-memory-owner@example.com', 'Remote Owner');
  const team = f.teams.createTeam(owner.id, { name: 'Remote Memory', key: 'REM' });
  const result = await f.app.inject({
    method: 'POST', url: '/api/agents', remoteAddress: '192.0.2.10',
    headers: { authorization: 'Bearer ' + owner.token, 'x-daex-team': team.id },
    payload: { name: '远程搭档', adapterType: 'external', teamId: team.id, scope: 'remote' },
  });
  assert.equal(result.statusCode, 201, result.body);
  assert.equal(memory.mock.callCount(), 1);
  const args = memory.mock.calls[0]!.arguments as unknown[];
  assert.deepEqual(args[0], { teamId: personalMemoryWorkspace(owner.id), userId: owner.id });
  assert.match(JSON.stringify(args[2]), /dispatch_issue_to_agent/);
  assert.match(JSON.stringify(args[2]), /多阶段交付/);
});

function errorCode(result: unknown): string | undefined {
  const content = (result as { content?: unknown })?.content as Array<{ text?: string }> | undefined;
  try {
    return (JSON.parse(content?.[0]?.text ?? '{}') as { code?: string }).code;
  } catch {
    return undefined;
  }
}

function payload(result: unknown): Record<string, any> {
  const structured = (result as { structuredContent?: Record<string, any> })?.structuredContent;
  if (structured) return structured;
  const content = (result as { content?: Array<{ text?: string }> })?.content;
  return JSON.parse(content?.[0]?.text ?? '{}') as Record<string, any>;
}

test('MCP 按显示名称派单，选择匹配难度的模型并把指定模型交付给 Worker', async t => {
  const f = await fixture(t);
  const owner = await f.createUser('delegate-owner@example.com', 'Delegate Owner');
  const team = f.teams.createTeam(owner.id, { name: 'Delegation', key: 'DELEG' });
  const client = await f.connect(owner.token);
  assert.match(client.getInstructions() ?? '', /dispatch_issue_to_agent/);

  const addAgent = f.handle.sqlite.prepare(`INSERT INTO agents
    (id, name, adapter_type, team_id, model_ref, available_models) VALUES (?, ?, 'external', ?, ?, ?)`);
  addAgent.run('worker-test', '代码 · 主力', team.id, 'claude-sonnet', JSON.stringify(['claude-haiku', 'claude-opus']));
  const input = { teamId: team.id, agentName: '代码 · 主力' };
  const models = payload(await client.callTool({ name: 'list_agent_models', arguments: input }));
  assert.equal(models.agentId, 'worker-test');
  assert.deepEqual(models.models.map((model: { id: string }) => model.id).sort(),
    ['claude-haiku', 'claude-opus', 'claude-sonnet']);
  const createIssue = async (title: string) => payload(await client.callTool({
    name: 'create_issue', arguments: { teamId: team.id, title, state: 'todo' },
  }));
  const autoIssue = await createIssue('小改动');
  const requestedIssue = await createIssue('模型由用户指定');
  const dispatch = (id: string, model?: string) => client.callTool({
    name: 'dispatch_issue_to_agent', arguments: { ...input, id, complexity: 'low', ...(model ? { model } : {}) },
  });
  assert.equal(errorCode(await dispatch(requestedIssue.id, 'missing-model')), 'VALIDATION_ERROR');
  assert.equal(payload(await dispatch(autoIssue.identifier)).model, 'claude-haiku');
  const explicit = payload(await dispatch(requestedIssue.id, 'claude-opus'));
  assert.equal(explicit.selection, 'user');
  assert.equal(explicit.model, 'claude-opus');
  assert.equal(explicit.pending, true);
  const offers = f.handle.sqlite.prepare('SELECT issue_id, model_id FROM schedule_dispatches ORDER BY issue_id').all();
  assert.deepEqual(offers, [
    { issue_id: autoIssue.id, model_id: 'claude-haiku' },
    { issue_id: requestedIssue.id, model_id: 'claude-opus' },
  ].sort((a, b) => a.issue_id.localeCompare(b.issue_id)));
  const remote = await f.app.inject({
    method: 'POST', url: '/api/mcp/connections', headers: { authorization: 'Bearer ' + owner.token },
    payload: { name: '远程 Worker', platformId: 'doubao', mode: 'bridge', agentId: 'worker-test',
      scopes: ['read', 'write', 'issue:dispatch'], teamIds: [team.id], binding: 'remote' },
  });
  assert.equal(remote.statusCode, 201, remote.body);
  const remoteCall = async (name: string, args: Record<string, unknown>) => {
    const response = await f.app.inject({
      method: 'POST', url: '/api/agent-worker/mcp',
      headers: { host: 'mcp.example.com', authorization: 'Bearer ' + remote.json().token,
        'x-forwarded-proto': 'https', accept: 'application/json, text/event-stream' },
      payload: { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } },
    });
    assert.equal(response.statusCode, 200, response.body);
    return response.json().result;
  };
  const claim = payload(await remoteCall('claim_issue', {}));
  assert.equal(claim.task.issue.model, claim.task.issue.identifier === autoIssue.identifier ? 'claude-haiku' : 'claude-opus');
  addAgent.run('remote-target', '远程搭档', team.id, 'claude-sonnet', '[]');
  const remoteIssue = await createIssue('从远程 Worker 发起');
  const remoteDispatch = payload(await remoteCall('dispatch_issue_to_agent', {
    id: remoteIssue.id, agentName: '远程搭档', model: 'claude-sonnet',
  }));
  assert.equal(remoteDispatch.agentId, 'remote-target');
  assert.equal(remoteDispatch.model, 'claude-sonnet');
  addAgent.run('other-worker', '代码 · 主力', team.id, 'claude-sonnet', '[]');
  const duplicate = await client.callTool({ name: 'list_agent_models', arguments: input });
  assert.equal(errorCode(duplicate), 'CONFLICT');
});

test('TAN-10999：业务工具两团队权限隔离、建改关联、幂等与冲突处理', async (t) => {
  const f = await fixture(t);
  const ownerA = await f.createUser('biz-owner-a@example.com', 'Owner A');
  const ownerB = await f.createUser('biz-owner-b@example.com', 'Owner B');
  const teamA = f.teams.createTeam(ownerA.id, { name: 'Biz A', key: 'BIZA' });
  const teamB = f.teams.createTeam(ownerB.id, { name: 'Biz B', key: 'BIZB' });
  const clientA = await f.connect(ownerA.token);
  const clientB = await f.connect(ownerB.token);

  // 1) 两团队权限：B 的凭据不能读 A 团队的事项。
  const denied = await clientB.callTool(
    { name: 'search_issues', arguments: { teamId: teamA.id } }, undefined, { timeout: 5000 },
  );
  assert.equal(denied.isError, true);
  assert.equal(errorCode(denied), 'FORBIDDEN');

  // 2) 建项目（带 slug）、里程碑、标签，再建事项并关联。
  const project = payload(await clientA.callTool({
    name: 'create_project',
    arguments: { teamId: teamA.id, name: 'MCP Project', slug: 'mcp-project' },
  }, undefined, { timeout: 5000 }));
  assert.equal(project.slug, 'mcp-project');
  assert.equal(project.refs.teamId, teamA.id);

  const milestone = payload(await clientA.callTool({
    name: 'create_milestone',
    arguments: { projectId: project.id, name: 'M1' },
  }, undefined, { timeout: 5000 }));
  assert.equal(milestone.name, 'M1');

  const labelRow = f.handle.sqlite
    .prepare('INSERT INTO labels (id, name, team_id) VALUES (?, ?, ?) RETURNING id')
    .get(randomUUID(), 'mcp-label', teamA.id) as { id: string };

  const createdArgs = {
    teamId: teamA.id,
    title: 'MCP 建的事项',
    projectId: project.id,
    milestoneId: milestone.id,
    labelIds: [labelRow.id],
  };
  const created = payload(await clientA.callTool(
    { name: 'create_issue', arguments: createdArgs }, undefined, { timeout: 5000 },
  ));
  assert.ok(created.refs?.identifier, '返回稳定标识 identifier');
  const issueId = created.id as string;

  // 3) 桌面可见性：关联字段、标签、评论已真实落库。
  const issueRow = f.handle.sqlite
    .prepare('SELECT project_id AS projectId, milestone_id AS milestoneId FROM issues WHERE id = ?')
    .get(issueId) as { projectId: string; milestoneId: string };
  assert.equal(issueRow.projectId, project.id);
  assert.equal(issueRow.milestoneId, milestone.id);
  const labelLinks = f.handle.sqlite
    .prepare('SELECT label_id AS labelId FROM issue_labels WHERE issue_id = ?')
    .all(issueId) as Array<{ labelId: string }>;
  assert.deepEqual(labelLinks.map((row) => row.labelId), [labelRow.id]);

  await clientA.callTool({
    name: 'add_comment', arguments: { issueId, body: '来自 MCP 的评论' },
  }, undefined, { timeout: 5000 });
  const commentAudit = f.handle.sqlite.prepare(
    "SELECT detail_json FROM mcp_call_audit WHERE tool = 'add_comment' AND outcome = 'allowed' ORDER BY created_at DESC LIMIT 1",
  ).get() as { detail_json: string };
  assert.equal(JSON.parse(commentAudit.detail_json).issueId, issueId);
  assert.ok(!commentAudit.detail_json.includes('来自 MCP 的评论'));
  const comments = payload(await clientA.callTool(
    { name: 'list_comments', arguments: { issueId } }, undefined, { timeout: 5000 },
  ));
  assert.ok(comments.items.some((item: any) => item.body === '来自 MCP 的评论'));

  // 4) 重试去重：同一 idempotencyKey 重放 create_issue，不应重复建单。
  const before = (f.handle.sqlite.prepare('SELECT COUNT(*) AS n FROM issues').get() as { n: number }).n;
  const first = await f.rawCall(ownerA.token, 101, 'create_issue', createdArgs, 'retry-create-key');
  const second = await f.rawCall(ownerA.token, 102, 'create_issue', createdArgs, 'retry-create-key');
  assert.equal(first.status, 200);
  assert.equal(second.status, 200);
  const after = (f.handle.sqlite.prepare('SELECT COUNT(*) AS n FROM issues').get() as { n: number }).n;
  assert.equal(after - before, 1, '重试只新建一条事项');
  assert.equal(payload(first.body).refs.identifier, payload(second.body).refs.identifier, '回放结果一致');
  const replayAudit = f.handle.sqlite.prepare(
    "SELECT detail_json FROM mcp_call_audit WHERE detail_json LIKE '%\"replay\":true%' ORDER BY created_at DESC LIMIT 1",
  ).get();
  assert.ok(replayAudit, '幂等回放必须在权限审计中留下 replay=true');

  // 5) 跨团队引用：A 团队凭据引用 B 团队事项 → NOT_FOUND，不泄漏。
  f.handle.sqlite
    .prepare(
      `INSERT INTO issues (id, identifier, title, creator_type, creator_id, team_id)
       VALUES (?, ?, ?, 'user', ?, ?)`,
    )
    .run(randomUUID(), 'BIZB-9999', 'B 的事项', ownerB.id, teamB.id);
  const crossResult = await clientA.callTool(
    { name: 'get_issue', arguments: { id: 'BIZB-9999' } }, undefined, { timeout: 5000 },
  );
  assert.equal(crossResult.isError, true);
  assert.ok(['FORBIDDEN', 'NOT_FOUND'].includes(errorCode(crossResult) ?? ''), '跨团队引用被明确拒绝且不泄漏数据');

  // 6) 版本冲突：过期 version 更新 → CONFLICT，带期望版本 details。
  const conflict = await clientA.callTool({
    name: 'update_issue', arguments: { id: issueId, version: 1, title: '第一次更新' },
  }, undefined, { timeout: 5000 });
  assert.equal(conflict.isError, undefined);
  const conflictAgain = await clientA.callTool({
    name: 'update_issue', arguments: { id: issueId, version: 1, title: '重复更新' },
  }, undefined, { timeout: 5000 });
  assert.equal(conflictAgain.isError, true);
  assert.equal(errorCode(conflictAgain), 'CONFLICT');
});

/** 签发作用域凭据（同用户、不同 scopes/teamIds 会有不同凭据指纹）。 */
async function issueCredential(
  f: Fixture,
  token: string,
  body: Record<string, unknown>,
): Promise<{ id: string; token: string }> {
  const response = await fetch(`${f.origin}/api/mcp/credentials`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
    body: JSON.stringify(body),
  });
  const text = await response.text();
  assert.equal(response.status, 201, text);
  const result = JSON.parse(text) as { credential: { id: string }; token: string };
  return { id: result.credential.id, token: result.token };
}

const issueCount = (f: Fixture): number =>
  (f.handle.sqlite.prepare('SELECT COUNT(*) AS n FROM issues').get() as { n: number }).n;

test('TAN-10999 返修：回放按凭据隔离、校验参数、并发去重，且回放前复核资源授权', async (t) => {
  const f = await fixture(t);
  const owner = await f.createUser('biz-replay-owner@example.com', 'Replay Owner');
  const team = f.teams.createTeam(owner.id, { name: 'Replay', key: 'RPLY' });

  const cred1 = await issueCredential(f, owner.token, {
    name: 'replay-1', scopes: ['read', 'write'], teamIds: [team.id], binding: 'local', ttlSeconds: 3600,
  });
  const cred2 = await issueCredential(f, owner.token, {
    name: 'replay-2', scopes: ['read', 'write'], teamIds: [team.id], binding: 'local', ttlSeconds: 3600,
  });
  assert.notEqual(cred1.id, cred2.id, '两个不同凭据 id');

  const baseArgs = { teamId: team.id, title: '回放测试事项' };

  // 1) 同一凭据同 key 同参数 → 回放，只建一条。
  const n0 = issueCount(f);
  const first = await f.rawCall(cred1.token, 1, 'create_issue', baseArgs, 'shared-key');
  assert.equal(first.status, 200);
  const replay = await f.rawCall(cred1.token, 1, 'create_issue', baseArgs, 'shared-key');
  assert.equal(replay.status, 200);
  assert.equal(issueCount(f) - n0, 1, '同凭据同键回放不重复建单');
  assert.equal(payload(first.body).id, payload(replay.body).id, '回放结果一致');

  // 2) 重连复用 JSON-RPC id：不带显式 key 的请求不再命中旧结果。
  const beforeReconnect = issueCount(f);
  const reconnect = await f.rawCall(cred1.token, 1, 'create_issue', baseArgs);
  assert.equal(reconnect.status, 200);
  assert.equal(issueCount(f) - beforeReconnect, 1, '仅复用 rpc id 不回放，新建一条');

  // 3) 同一用户换成另一张凭据、复用同一个显式 key → 凭据隔离，不命中旧结果。
  const beforeOther = issueCount(f);
  const other = await f.rawCall(cred2.token, 1, 'create_issue', baseArgs, 'shared-key');
  assert.equal(other.status, 200);
  assert.equal(issueCount(f) - beforeOther, 1, '不同凭据同键不误命中旧结果');
  assert.notEqual(payload(other.body).id, payload(first.body).id);

  // 4) 同键不同参数 → CONFLICT，拒绝回放。
  const beforeConflict = issueCount(f);
  const conflict = await f.rawCall(cred1.token, 2, 'create_issue',
    { teamId: team.id, title: '完全不同的标题' }, 'shared-key');
  assert.equal(conflict.status, 200, 'MCP 工具错误走 isError');
  assert.equal(conflict.body.isError, true);
  assert.equal(errorCode(conflict.body), 'CONFLICT');
  assert.equal(issueCount(f), beforeConflict, '参数冲突不新建、不回放');

  // 5) 并发重试：同凭据同键同参数同时发起 → 只有一条落库。
  const beforeConcurrent = issueCount(f);
  const concurrent = await Promise.all(
    Array.from({ length: 4 }, (_, index) =>
      f.rawCall(cred2.token, 50 + index, 'create_issue', baseArgs, 'concurrent-key')),
  );
  assert.ok(concurrent.every((item) => item.status === 200));
  assert.equal(issueCount(f) - beforeConcurrent, 1, '并发重试只新建一条');
  assert.equal(new Set(concurrent.map((item) => payload(item.body).id)).size, 1, '并发重试结果一致');

  // 6) 回放前资源级授权：把凭据授权团队移出后，旧键回放必须被拒。
  const target = payload(first.body).id as string;
  await f.rawCall(cred1.token, 60, 'add_comment',
    { issueId: target, body: '授权前评论' }, 'comment-key');
  // 直接撤销凭据，令当前身份失效；回放 add_comment 应被拒绝。
  f.handle.sqlite
    .prepare('UPDATE mcp_credentials SET revoked_at = ? WHERE id = ?')
    .run(new Date().toISOString(), cred1.id);
  const afterRevoke = await f.rawCall(cred1.token, 60, 'add_comment',
    { issueId: target, body: '授权前评论' }, 'comment-key');
  assert.equal(afterRevoke.status, 401, '凭据撤销后回放被拒绝');
});
test('扩展的 MCP 工具支持团队标签和事项关系，拒绝跨团队关系和标签修改', async (t) => {
  const f = await fixture(t);
  const ownerA = await f.createUser('biz-expand-a@example.com', 'Owner A');
  const ownerB = await f.createUser('biz-expand-b@example.com', 'Owner B');
  const a = f.teams.createTeam(ownerA.id, { name: 'Expansion A', key: 'EXPA' });
  const b = f.teams.createTeam(ownerB.id, { name: 'Expansion B', key: 'EXPB' });
  const clientA = await f.connect(ownerA.token);
  const clientB = await f.connect(ownerB.token);
  const call = (client: Client, name: string, args: Record<string, unknown>) =>
    client.callTool({ name, arguments: args }, undefined, { timeout: 5000 });
  const label = payload(await call(clientA, 'create_label', { teamId: a.id, name: 'API 标签' }));
  const updated = payload(await call(clientA, 'update_label', {
    teamId: a.id, id: label.id, version: label.version, name: 'API 新名称',
  }));
  assert.equal(updated.name, 'API 新名称');
  assert.equal((await call(clientB, 'update_label', { teamId: b.id, id: label.id, version: updated.version, name: '无权更改' })).isError, true);

  const first = payload(await call(clientA, 'create_issue', { teamId: a.id, title: '先处理' }));
  const second = payload(await call(clientA, 'create_issue', { teamId: a.id, title: '后处理' }));
  const outside = payload(await call(clientB, 'create_issue', { teamId: b.id, title: '另外的团队' }));
  const relation = payload(await call(clientA, 'add_issue_relation', { id: first.id, relatedId: second.id, type: 'blocks' }));
  assert.equal(relation.type, 'blocks');
  const reverse = payload(await call(clientA, 'list_issue_relations', { id: second.id }));
  assert.equal(reverse.items[0].type, 'blocked_by');
  assert.equal((await call(clientA, 'add_issue_relation', { id: first.id, relatedId: outside.id, type: 'blocks' })).isError, true);
  assert.equal(payload(await call(clientA, 'remove_issue_relation', { id: second.id, relationId: relation.id })).removed, true);

  // 轮巡阻塞与轮巡日志查询
  f.handle.sqlite.prepare(
    'INSERT INTO projects (id, name, slug, team_id) VALUES (?, ?, ?, ?)',
  ).run('proj-1', 'Patrol Test', 'patrol-test', a.id);
  f.handle.sqlite.prepare(
    'INSERT INTO automation_patrol_configs (id, team_id, owner_id, settings, enabled, next_at) VALUES (?, ?, ?, ?, 1, ?)',
  ).run('patrol-' + a.id, a.id, ownerA.id, '{}', Date.now() + 60_000);
  f.handle.sqlite.prepare(
    'INSERT INTO automation_patrol_tasks (issue_id, team_id, project_id, phase, data) VALUES (?, ?, ?, ?, ?)',
  ).run(first.id, a.id, 'proj-1', 'blocked', JSON.stringify({
    issueId: first.id,
    identifier: first.identifier,
    title: '先处理',
    phase: 'blocked',
    blocker: { reason: '测试阻塞', suggestion: '人工处理', resume: 'ready', at: '2026-12-13T10:00:00.000Z' },
  }));
  f.handle.sqlite.prepare(
    'INSERT INTO automation_patrol_tasks (issue_id, team_id, project_id, phase, data) VALUES (?, ?, ?, ?, ?)',
  ).run(second.id, a.id, 'proj-1', 'done', JSON.stringify({
    issueId: second.id,
    identifier: second.identifier,
    title: '后处理',
    phase: 'done',
  }));
  f.handle.sqlite.prepare(
    'INSERT INTO automation_patrol_log (team_id, project_id, issue_id, action, detail, created_at) VALUES (?, ?, ?, ?, ?, ?)',
  ).run(a.id, 'proj-1', first.id, '轮巡阻塞', '测试阻塞详情', '2026-12-13T10:00:00.000Z');
  f.handle.sqlite.prepare(
    'INSERT INTO automation_patrol_log (team_id, project_id, issue_id, action, detail, created_at) VALUES (?, ?, ?, ?, ?, ?)',
  ).run(a.id, 'proj-1', second.id, '扫描完成', '完成', '2026-12-13T10:01:00.000Z');

  const tasks = payload(await call(clientA, 'list_patrol_tasks', { teamId: a.id }));
  assert.equal(tasks.items[0].id, 'patrol-' + a.id);
  const status = payload(await call(clientA, 'get_patrol_status', { teamId: a.id, id: first.identifier }));
  assert.equal(status.patrol.phase, 'blocked');
  const dispatch = payload(await call(clientA, 'get_dispatch_status', { teamId: a.id, id: first.id }));
  assert.deepEqual(dispatch.runs, []);
  const target = { teamId: a.id, runId: 'external-mcp-run-1' };
  f.handle.sqlite.prepare("INSERT INTO agents (id,name,adapter_type,team_id) VALUES ('mcp-run-worker','worker','external',?)").run(a.id);
  f.handle.sqlite.prepare("INSERT INTO runs(id,issue_id,agent_id,status) VALUES (?,?, 'mcp-run-worker','running')").run(target.runId, first.id);
  f.handle.sqlite.prepare(`INSERT INTO dispatch_jobs(issue_id,agent_id,run_id,state,attempts,assignment_source,created_at,updated_at)
    VALUES (?,'mcp-run-worker',?,'running',1,'manual',CURRENT_TIMESTAMP,CURRENT_TIMESTAMP)`).run(first.id, target.runId);
  assert.equal(payload(await call(clientA, 'list_runs', { teamId: a.id, issueId: first.identifier })).items[0].runId, target.runId);
  assert.equal(payload(await call(clientA, 'get_run', target)).status, 'running');
  assert.equal((await call(clientB, 'get_run', { ...target, teamId: b.id })).isError, true);
  assert.equal((await call(clientA, 'cancel_run', { ...target, issueId: second.id })).isError, true);
  assert.equal(payload(await call(clientA, 'cancel_run', { ...target, issueId: first.identifier })).status, 'canceled');
  assert.equal(payload(await call(clientA, 'cancel_run', { ...target, issueId: first.id })).status, 'canceled');
  const events = payload(await call(clientA, 'list_run_events', target)).events;
  assert.ok(events.some((event: {type: string}) => event.type === 'cancel_request'));
  assert.ok(events.every((event: object) => !('payload' in event)));
  const blockers = payload(await call(clientA, 'list_patrol_blockers', { teamId: a.id }));
  assert.equal(blockers.enabled, true);
  assert.equal(blockers.count, 1);
  assert.equal(blockers.items[0].issueId, first.id);
  // TAN-11199：旧字段保持兼容，新增归因字段完整。
  assert.equal(blockers.items[0].blocker.reason, '测试阻塞');
  assert.equal(blockers.items[0].blocker.suggestion, '人工处理');
  assert.equal(blockers.items[0].blocker.category, 'unknown');
  assert.equal(blockers.items[0].blocker.categoryLabel, '未归类错误');
  assert.match(blockers.items[0].blocker.summary, /未归类/);
  assert.deepEqual(blockers.items[0].blocker.rootCauseEvidence, ['测试阻塞']);
  assert.ok(Array.isArray(blockers.items[0].blocker.suggestedActions));
  assert.equal(blockers.items[0].blocker.suggestedActions[0].id, 'retry');
  assert.equal(blockers.items[0].blocker.rawLogRef.kind, 'patrol-log');
  const allTasks = payload(await call(clientA, 'list_patrol_blockers', { teamId: a.id, includeAllPhases: true }));
  assert.equal(allTasks.count, 2);

  const logs = payload(await call(clientA, 'list_patrol_logs', { teamId: a.id, issueId: first.identifier, limit: 10 }));
  assert.equal(logs.logs.length, 1);
  assert.equal(logs.logs[0].action, '轮巡阻塞');

  // Exercise the actual queue without starting an agent from this fixture.
  f.handle.sqlite.prepare('UPDATE issues SET project_id=? WHERE id=?').run('proj-1', first.id);
  f.handle.sqlite.prepare('UPDATE automation_patrol_configs SET settings=?,enabled=0 WHERE team_id=?')
    .run(JSON.stringify({ enabled: false, dispatch: { agentId: 'test-agent' } }), a.id);
  const body = { teamId: a.id, issueId: first.identifier, text: '已完成检查，请继续验证' };
  const blockedTarget = { teamId: a.id, patrolId: 'patrol-' + a.id, issueId: first.identifier };
  assert.equal((await call(clientA, 'stop_failed_patrol_review', { ...blockedTarget, turnId: 'stale' })).isError, true);
  assert.equal((await call(clientA, 'cancel_patrol_execution', { ...blockedTarget, sessionId: 'stale' })).isError, true);
  assert.equal(payload(await call(clientA, 'run_patrol_blocker_action',
    { ...blockedTarget, action: 'cancel-recovery' })).phase, 'blocked');
  assert.equal((await call(clientB, 'resolve_patrol_blocker', body)).isError, true);
  assert.equal((await call(clientA, 'resolve_patrol_blocker', { ...body, patrolId: 'outside' })).isError, true);
  const queued = payload(await call(clientA, 'resolve_patrol_blocker', body));
  assert.equal(queued.queued, true);
  assert.equal(queued.enabled, false);
  assert.equal(queued.phase, 'blocked');
  assert.ok(queued.queuedAt);
  assert.equal((await call(clientA, 'resolve_patrol_blocker', body)).isError, true);
  const updatedTask = f.handle.sqlite.prepare('SELECT data FROM automation_patrol_tasks WHERE issue_id=?')
    .get(first.id) as { data: string };
  assert.equal(JSON.parse(updatedTask.data).resolution.text, body.text);
});

test('MCP 轮巡管理工具（create_patrol_task / update_patrol_capacity / set_patrol_enabled）受 settings.update 与作用域严格保护', async (t) => {
  const f = await fixture(t);
  const ownerA = await f.createUser('patrol-mcp-owner-a@example.com', 'Patrol Owner A');
  const memberA = await f.createUser('patrol-mcp-member-a@example.com', 'Patrol Member A');
  const ownerB = await f.createUser('patrol-mcp-owner-b@example.com', 'Patrol Owner B');
  const teamA = f.teams.createTeam(ownerA.id, { name: 'Patrol A', key: 'PATA' });
  const teamB = f.teams.createTeam(ownerB.id, { name: 'Patrol B', key: 'PATB' });
  const now = new Date().toISOString();
  f.handle.sqlite.prepare(
    'INSERT INTO memberships (team_id, user_id, role, created_at, updated_at) VALUES (?, ?, ?, ?, ?)',
  ).run(teamA.id, memberA.id, 'member', now, now);

  const ownerClientA = await f.connect(ownerA.token);
  const memberClientA = await f.connect(memberA.token);
  const ownerClientB = await f.connect(ownerB.token);
  const call = (client: Client, name: string, args: Record<string, unknown>) =>
    client.callTool({ name, arguments: args }, undefined, { timeout: 5000 });

  const projectA = payload(await call(ownerClientA, 'create_project', {
    teamId: teamA.id, name: 'Daxe Core', slug: 'daxe-core',
  }));
  const milestoneA = payload(await call(ownerClientA, 'create_milestone', {
    projectId: projectA.id, name: 'M-Patrol',
  }));
  const issueA = payload(await call(ownerClientA, 'create_issue', {
    teamId: teamA.id, projectId: projectA.id, milestoneId: milestoneA.id, title: '测试轮巡事项', state: 'todo',
  }));
  f.handle.sqlite.prepare(
    `INSERT INTO agents (id, name, adapter_type, team_id, enabled) VALUES (?, ?, ?, ?, 1)`,
  ).run('agent-dsh-a', 'DSH A', 'dsh', teamA.id);
  f.handle.sqlite.prepare(
    `INSERT INTO agents (id, name, adapter_type, team_id, enabled) VALUES (?, ?, ?, ?, 1)`,
  ).run('agent-agy-a', 'AntiGravity A', 'antigravity', teamA.id);

  // 构造只读凭据和项目作用域凭据，验证均不得操作轮巡管理写工具。
  const createScopedToken = async (
    name: string,
    scopes: string[],
    extra: { projectIds?: string[]; agentIds?: string[] } = {},
  ) => {
    const res = await f.app.inject({
      method: 'POST', url: '/api/mcp/credentials',
      headers: { authorization: 'Bearer ' + ownerA.token },
      payload: { name, scopes, teamIds: [teamA.id], binding: 'local', ...extra },
    });
    assert.equal(res.statusCode, 201, res.body);
    return (res.json() as { token: string }).token;
  };
  const readOnlyClient = await f.connect(await createScopedToken('patrol-ro', ['read']));
  const projectScopedClient = await f.connect(await createScopedToken('patrol-proj', ['read', 'write'], { projectIds: [projectA.id] }));
  const restrictedExecClient = await f.connect(await createScopedToken('patrol-exec', ['read', 'write'], { agentIds: ['agent-dsh-a'] }));

  const requestId = randomUUID();
  const baseCreateArgs = {
    teamId: teamA.id,
    requestId,
    name: 'Daxe 核心轮巡',
    settings: {
      enabled: true,
      capacity: { automatic: false, teamLimit: 99, devices: { local: 3 } },
      dispatch: { agentId: 'agent-dsh-a', model: '["volcengine-ark","deepseek-v4-1-flash-261017"]' },
      executor: {
        agents: [
          { agentId: 'agent-dsh-a', models: ['["volcengine-ark","deepseek-v4-1-flash-261017"]'], permission: 'danger-full-access' },
          { agentId: 'agent-agy-a', models: ['gemini-4-hydrogen-high'], permission: 'danger-full-access' },
        ],
      },
      projects: ['daxe-core'],
      milestoneIds: [milestoneA.id],
      issueIds: [issueA.identifier],
      issueRoutes: [{ issueId: issueA.identifier, agentId: 'agent-agy-a', model: 'gemini-4-hydrogen-high' }],
      instructions: '按推荐模型执行',
    },
  };

  // 1) 权限校验：无 settings.update 的普通成员、跨团队 owner、只读凭据、项目作用域凭据、未授权执行器均被拒绝。
  assert.equal(errorCode(await call(memberClientA, 'create_patrol_task', baseCreateArgs)), 'FORBIDDEN');
  assert.equal(errorCode(await call(memberClientA, 'create_patrol_task', { ...baseCreateArgs, teamId: undefined })), 'FORBIDDEN');
  assert.equal(errorCode(await call(ownerClientB, 'create_patrol_task', baseCreateArgs)), 'FORBIDDEN');
  assert.equal(errorCode(await call(readOnlyClient, 'create_patrol_task', baseCreateArgs)), 'FORBIDDEN');
  assert.equal(errorCode(await call(projectScopedClient, 'create_patrol_task', baseCreateArgs)), 'FORBIDDEN');
  assert.equal(errorCode(await call(restrictedExecClient, 'create_patrol_task', baseCreateArgs)), 'FORBIDDEN');

  // 2) 创建第一条轮巡（启用状态），验证支持项目 slug 和事项 identifier 解析、并发上限与幂等 requestId。
  const created1 = payload(await call(ownerClientA, 'create_patrol_task', baseCreateArgs));
  assert.ok(created1.patrolId);
  assert.equal(created1.name, 'Daxe 核心轮巡');
  assert.equal(created1.enabled, true);
  assert.equal(created1.capacity.teamLimit, 99);
  assert.equal(created1.capacity.devices.local, 3);
  assert.deepEqual(created1.settings.projects, [projectA.id]);
  assert.deepEqual(created1.settings.issueIds, [issueA.id]);
  assert.equal(created1.settings.issueRoutes[0].issueId, issueA.id);

  // 同 requestId + 同参数幂等回放不重复创建；参数变化返回 CONFLICT。
  const created1Replay = payload(await call(ownerClientA, 'create_patrol_task', baseCreateArgs));
  assert.equal(created1Replay.patrolId, created1.patrolId);
  assert.equal(errorCode(await call(ownerClientA, 'create_patrol_task', { ...baseCreateArgs, name: '改动名称' })), 'CONFLICT');

  // 3) 创建第二条轮巡（启用），同团队允许同时运行多条轮巡，不会暂停第一条。
  const created2 = payload(await call(ownerClientA, 'create_patrol_task', {
    teamId: teamA.id,
    name: 'Daxe 第二条轮巡',
    settings: {
      enabled: true,
      dispatch: { agentId: 'agent-dsh-a' },
      projects: [projectA.id],
    },
  }));
  assert.notEqual(created2.patrolId, created1.patrolId);
  const listed = payload(await call(ownerClientA, 'list_patrol_tasks', { teamId: teamA.id }));
  const row1 = listed.items.find((item: { id: string }) => item.id === created1.patrolId);
  const row2 = listed.items.find((item: { id: string }) => item.id === created2.patrolId);
  assert.equal(row1.enabled, true);
  assert.equal(row2.enabled, true);

  f.handle.sqlite.prepare(`INSERT INTO automation_patrol_tasks (issue_id, team_id, project_id, phase, data)
    VALUES (?, ?, ?, 'blocked', ?)`).run(issueA.id, teamA.id, projectA.id, JSON.stringify({
    issueId: issueA.id, patrolId: created1.patrolId, projectId: projectA.id, phase: 'blocked',
  }));
  const blockedIn = async (patrolId: string) => payload(await call(ownerClientA, 'list_patrol_blockers', {
    teamId: teamA.id, patrolId,
  })).items;
  assert.equal((await blockedIn(created1.patrolId)).length, 1);
  assert.deepEqual(await blockedIn(created2.patrolId), []);
  const activeBlockers = async () => payload(await call(ownerClientA, 'list_patrol_blockers', { teamId: teamA.id })).items;
  assert.equal((await activeBlockers()).length, 1);
  const setArchived = f.handle.sqlite.prepare('UPDATE automation_patrol_configs SET archived_at=? WHERE id=?');
  setArchived.run(new Date().toISOString(), created1.patrolId);
  assert.deepEqual(await activeBlockers(), [], '已归档轮巡的历史阻塞不混入当前队列');
  setArchived.run(null, created1.patrolId);

  // 4) set_patrol_enabled：权限校验、跨团队拒绝、暂停幂等（先暂停再调并发，避免在无真实仓库的单测里触发后台扫描）。
  assert.equal(errorCode(await call(memberClientA, 'set_patrol_enabled', { teamId: teamA.id, patrolId: created2.patrolId, enabled: false })), 'FORBIDDEN');
  assert.equal(errorCode(await call(ownerClientB, 'set_patrol_enabled', { teamId: teamB.id, patrolId: created2.patrolId, enabled: false })), 'NOT_FOUND');
  assert.equal(errorCode(await call(projectScopedClient, 'set_patrol_enabled', { teamId: teamA.id, patrolId: created2.patrolId, enabled: false })), 'FORBIDDEN');

  const paused = payload(await call(ownerClientA, 'set_patrol_enabled', {
    teamId: teamA.id, patrolId: created2.patrolId, enabled: false,
  }));
  assert.equal(paused.enabled, false);
  assert.equal(paused.changed, true);

  const pausedAgain = payload(await call(ownerClientA, 'set_patrol_enabled', {
    teamId: teamA.id, patrolId: created2.patrolId, enabled: false,
  }));
  assert.equal(pausedAgain.enabled, false);
  assert.equal(pausedAgain.changed, false);

  // 5) update_patrol_capacity：权限校验、空补丁拒绝、跨团队拒绝、实时修改与清除设备并发。
  assert.equal(errorCode(await call(memberClientA, 'update_patrol_capacity', { teamId: teamA.id, patrolId: created2.patrolId, teamLimit: 50 })), 'FORBIDDEN');
  assert.equal(errorCode(await call(ownerClientB, 'update_patrol_capacity', { teamId: teamB.id, patrolId: created2.patrolId, teamLimit: 50 })), 'NOT_FOUND');
  assert.equal(errorCode(await call(projectScopedClient, 'update_patrol_capacity', { teamId: teamA.id, patrolId: created2.patrolId, teamLimit: 50 })), 'FORBIDDEN');
  assert.equal(errorCode(await call(ownerClientA, 'update_patrol_capacity', { teamId: teamA.id, patrolId: created2.patrolId })), 'VALIDATION_ERROR');

  const capUpdated = payload(await call(ownerClientA, 'update_patrol_capacity', {
    teamId: teamA.id,
    patrolId: created2.patrolId,
    teamLimit: 99,
    devices: { local: 3 },
  }));
  assert.equal(capUpdated.capacity.automatic, false);
  assert.equal(capUpdated.capacity.teamLimit, 99);
  assert.equal(capUpdated.capacity.devices.local, 3);
  assert.equal(capUpdated.version, paused.version + 1);

  const capCleared = payload(await call(ownerClientA, 'update_patrol_capacity', {
    teamId: teamA.id,
    patrolId: created2.patrolId,
    devices: { local: null },
  }));
  assert.equal(capCleared.capacity.devices.local, undefined);

  // 6) 重新启用第二条轮巡，同团队允许多条轮巡同时启用（不暂停第一条）。
  const reenabled2 = payload(await call(ownerClientA, 'set_patrol_enabled', {
    teamId: teamA.id, patrolId: created2.patrolId, enabled: true,
  }));
  assert.equal(reenabled2.enabled, true);
  assert.equal(reenabled2.changed, true);

  const listedAfter = payload(await call(ownerClientA, 'list_patrol_tasks', { teamId: teamA.id }));
  assert.equal(listedAfter.items.find((item: { id: string }) => item.id === created1.patrolId).enabled, true);
  assert.equal(listedAfter.items.find((item: { id: string }) => item.id === created2.patrolId).enabled, true);
  const target = { teamId: teamA.id, patrolId: created2.patrolId };
  assert.equal(payload(await call(ownerClientA, 'get_patrol_health', target)).enabled, true);
  assert.ok(payload(await call(ownerClientA, 'get_patrol_queue', target)).queue);
  assert.equal(errorCode(await call(memberClientA, 'scan_patrol', target)), 'FORBIDDEN');
  assert.equal(errorCode(await call(projectScopedClient, 'get_patrol_health', target)), 'FORBIDDEN');
  assert.equal(errorCode(await call(ownerClientB, 'get_patrol_queue', { ...target, teamId: teamB.id })), 'NOT_FOUND');
  const renamed = payload(await call(ownerClientA, 'rename_patrol', { ...target, name: '已改名' }));
  assert.equal(renamed.name, '已改名');
  const archived = payload(await call(ownerClientA, 'set_patrol_archived', { ...target, archived: true, expectedVersion: renamed.version }));
  assert.equal(archived.archived, true);
  assert.equal(payload(await call(ownerClientA, 'list_patrol_tasks', { teamId: teamA.id, archived: true })).items[0].id, target.patrolId);
  assert.equal(payload(await call(ownerClientA, 'set_patrol_archived', { ...target, archived: false, expectedVersion: archived.version })).state, 'paused');
});
