/**
 * TAN-11075：MCP scope 端到端验收。
 *
 * 所有用例都启动真实 Fastify 服务 + 临时 SQLite，并用官方 MCP SDK 客户端
 * 对 /api/mcp 与 /api/agent-worker/mcp 发起真实 tools/call；不 mock 门禁。
 */
import assert from 'node:assert/strict';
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
import { LOCAL_MCP_PATH } from '../local-mcp/routes.ts';
import { seedDatabase } from '../../scripts/seed.ts';
import { TeamsService } from '../teams/service.ts';
import { listMcpAudit } from './audit.ts';

const SECRET = 'tan-11075-test-secret-0123456789';
const DASHBOARD_TOKEN = 'tan-11075-dashboard-token';
const PASSWORD = 'tan-11075-password-123';
const TEAM_A = 'team-daex';
const TEAM_B = 'team-e02-b';
const PROJECT_A = 'project-m0';
const PROJECT_B = 'project-e02-b';
const AGENT_A = 'agent-e02-a';
const AGENT_B = 'agent-e02-b';

interface Fixture {
  handle: DbHandle;
  origin: string;
  app: Awaited<ReturnType<typeof buildApp>>;
  teams: TeamsService;
  auth: AuthService;
  createUser: (email: string, name: string, teams?: string[]) => Promise<{ id: string; token: string }>;
  issue: (token: string, body: Record<string, unknown>) => Promise<{ id: string; token: string; scopes: string[] }>;
  connect: (token: string, endpoint?: string) => Promise<Client>;
  api: (method: string, url: string, body: unknown, token?: string) => Promise<{ status: number; body: unknown }>;
}

async function fixture(t: TestContext): Promise<Fixture> {
  const dir = mkdtempSync(join(tmpdir(), 'daxe-e02-scope-'));
  const dbPath = join(dir, 'daex.db');
  const handle = openDatabase(dbPath);
  migrateDatabase(handle);
  seedDatabase(handle);
  // 种子项目的兼容 team_id 为空；E02 显式补齐主团队归属，便于验证项目收窄。
  const seededAt = new Date().toISOString();
  handle.sqlite.prepare(
    'INSERT OR IGNORE INTO project_teams (project_id, team_id, is_primary, created_at) VALUES (?, ?, 1, ?)',
  ).run(PROJECT_A, TEAM_A, seededAt);
  handle.sqlite.prepare(
    "INSERT OR IGNORE INTO teams (id, name, key, created_at, updated_at, version) VALUES (?, ?, ?, ?, ?, 1)",
  ).run(TEAM_B, 'E02 Team B', 'E2B', seededAt, seededAt);
  const auth = new AuthService(handle, { secret: SECRET });
  const teams = new TeamsService(handle);
  const app = buildApp({
    dbHandle: handle,
    auth: { secret: SECRET },
    env: {
      NODE_ENV: 'test', LOG_LEVEL: 'silent', AUTH_TOKEN: DASHBOARD_TOKEN, DAEX_DB_PATH: dbPath,
      DAEX_ENABLE_LOCAL_MCP: '1', DAEX_RATE_LIMIT: 'off', DAEX_MCP_REMOTE_ENABLED: '1',
      DAEX_CYCLE_LOOP: '0',
    },
  });
  const origin = await app.listen({ host: '127.0.0.1', port: 0 });
  const clients: Client[] = [];
  t.after(async () => {
    for (const client of clients) await client.close().catch(() => undefined);
    await app.close();
    closeDatabase(handle);
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  });

  const createUser = async (email: string, name: string, teamIds: string[] = [TEAM_A]) => {
    await auth.syncCentralIdentity({ email, password: PASSWORD, name, emailVerified: true });
    const login = await auth.login({ email, password: PASSWORD });
    const now = new Date().toISOString();
    for (const teamId of teamIds) {
      handle.sqlite.prepare(
        'INSERT INTO memberships (team_id, user_id, role, created_at, updated_at) VALUES (?, ?, ?, ?, ?)',
      ).run(teamId, login.user.id, 'owner', now, now);
    }
    return { id: login.user.id, token: login.tokens.accessToken };
  };

  const issue = async (token: string, body: Record<string, unknown>) => {
    const response = await fetch(`${origin}/api/mcp/credentials`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
      body: JSON.stringify({ binding: 'local', ttlSeconds: 3600, ...body }),
    });
    const text = await response.text();
    assert.equal(response.status, 201, text);
    const result = JSON.parse(text) as { credential: { id: string; scopes: string[] }; token: string };
    return { id: result.credential.id, token: result.token, scopes: result.credential.scopes };
  };

  const connect = async (token: string, endpoint = `${origin}${LOCAL_MCP_PATH}`) => {
    const client = new Client({ name: 'tan-11075-sdk-client', version: '1.0.0' });
    clients.push(client);
    await client.connect(new StreamableHTTPClientTransport(new URL(endpoint), {
      requestInit: { headers: { authorization: `Bearer ${token}` } },
    }), { timeout: 5000 });
    return client;
  };

  const api = async (method: string, url: string, body: unknown, token?: string) => {
    const response = await fetch(`${origin}${url}`, {
      method,
      headers: {
        ...(body === undefined ? {} : { 'content-type': 'application/json' }),
        ...(token ? { authorization: `Bearer ${token}` } : {}),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const text = await response.text();
    return { status: response.status, body: text ? JSON.parse(text) : null };
  };

  return { handle, origin, app, teams, auth, createUser, issue, connect, api };
}

function errorCode(result: unknown): string | undefined {
  const items = (result as { content?: unknown } | null)?.content as Array<{ text?: string }> | undefined;
  const text = items?.[0]?.text ?? '{}';
  try { return (JSON.parse(text) as { code?: string }).code; } catch { return undefined; }
}

function resultText(result: unknown): string {
  const items = (result as { content?: unknown } | null)?.content as Array<{ text?: string }> | undefined;
  return items?.[0]?.text ?? '';
}

function createExternalAgent(handle: DbHandle, id: string, teamId: string, labels: string[]): void {
  const now = new Date().toISOString();
  handle.sqlite.prepare(
    `INSERT INTO agents (id, name, adapter_type, team_id, command, auto_process_mode, auto_process_labels,
      created_at, updated_at, version)
     VALUES (?, ?, 'external', ?, NULL, 'labeled', ?, ?, ?, 1)`,
  ).run(id, `E02 Worker ${id}`, teamId, JSON.stringify(labels), now, now);
}

function createProject(handle: DbHandle, id: string, teamId: string): void {
  const now = new Date().toISOString();
  handle.sqlite.prepare(
    `INSERT INTO projects (id, name, slug, state, created_at, updated_at, version)
     VALUES (?, ?, ?, 'planned', ?, ?, 1)`,
  ).run(id, `E02 ${id}`, id, now, now);
  handle.sqlite.prepare(
    'INSERT INTO project_teams (project_id, team_id, is_primary, created_at) VALUES (?, ?, 1, ?)',
  ).run(id, teamId, now);
}

function createIssueIn(handle: DbHandle, id: string, identifier: string, teamId: string, projectId: string): void {
  const now = new Date().toISOString();
  handle.sqlite.prepare(
    `INSERT INTO issues (id, identifier, title, state, priority, creator_type, creator_id, team_id, project_id,
      created_at, updated_at, version)
     VALUES (?, ?, ?, 'todo', 'medium', 'user', 'user-e02', ?, ?, ?, ?, 1)`,
  ).run(id, identifier, `E02 ${identifier}`, teamId, projectId, now, now);
}

test('TAN-11075：细粒度事项 scope 允许读/建/改/归档/审批，拒绝未授权动作', async (t) => {
  const f = await fixture(t);
  const owner = await f.createUser('e02-owner@example.test', 'E02 Owner');
  const credential = await f.issue(owner.token, {
    name: 'e02-fine', teamIds: [TEAM_A],
    scopes: ['issue:read', 'issue:create', 'issue:update', 'issue:archive', 'issue:approve'],
  });
  assert.deepEqual(credential.scopes.slice(0, 5).sort(), [
    'issue:approve', 'issue:archive', 'issue:create', 'issue:read', 'issue:update',
  ]);
  const client = await f.connect(credential.token);

  const search = await client.callTool({ name: 'search_issues', arguments: { teamId: TEAM_A, limit: 5 } });
  assert.equal(search.isError, undefined, JSON.stringify(search.content));
  const created = await client.callTool({ name: 'create_issue', arguments: {
    teamId: TEAM_A, title: 'TAN-11075 细粒度 scope 建单', projectId: PROJECT_A, state: 'todo',
  } });
  assert.equal(created.isError, undefined, JSON.stringify(created.content));
  const issue = (created.structuredContent ?? JSON.parse(resultText(created))) as {
    id: string; identifier: string; version: number;
  };

  const updated = await client.callTool({ name: 'update_issue', arguments: {
    id: issue.id, teamId: TEAM_A, version: issue.version, title: 'TAN-11075 已更新',
  } });
  assert.equal(updated.isError, undefined, JSON.stringify(updated.content));
  const archived = await client.callTool({ name: 'archive_issue', arguments: { id: issue.id, teamId: TEAM_A } });
  assert.equal(archived.isError, undefined, JSON.stringify(archived.content));
  const restored = await client.callTool({ name: 'restore_issue', arguments: { id: issue.id, teamId: TEAM_A } });
  assert.equal(restored.isError, undefined, JSON.stringify(restored.content));
  const approved = await client.callTool({ name: 'approve_issue', arguments: {
    id: issue.id, teamId: TEAM_A, decision: 'approved',
  } });
  assert.equal(approved.isError, undefined, JSON.stringify(approved.content));
  const approval = (approved.structuredContent ?? {}) as { state: string; decision: string };
  assert.equal(approval.decision, 'approved');
  assert.equal(approval.state, 'done', '默认审批通过应进入团队终态');
  const row = f.handle.sqlite.prepare('SELECT state FROM issues WHERE id = ?').get(issue.id) as { state: string };
  assert.equal(row.state, 'done');

  const claim = await client.callTool({ name: 'claim_issue', arguments: {} });
  assert.equal(claim.isError, true);
  assert.equal(errorCode(claim), 'FORBIDDEN');
  const remove = await client.callTool({ name: 'delete_issue_permanently', arguments: {
    id: issue.id, teamId: TEAM_A, confirmPermanentDelete: true,
  } });
  assert.equal(remove.isError, true);

  const audits = listMcpAudit(f.handle, { limit: 200 });
  const allowed = audits.filter((entry) => entry.tool === 'approve_issue' && entry.outcome === 'allowed');
  const denied = audits.filter((entry) => entry.tool === 'claim_issue' && entry.outcome === 'denied');
  assert.ok(allowed.length > 0, '审批调用必须留审计');
  assert.ok(denied.length > 0, '拒绝调用必须留审计');
  assert.equal(allowed[0]?.detail['teamId'], TEAM_A);
  assert.equal(audits.find((entry) => entry.tool === 'create_issue')?.detail['projectId'], PROJECT_A);
});

test('TAN-11075：项目与执行器选择器隔离、跨团队拒绝', async (t) => {
  const f = await fixture(t);
  const owner = await f.createUser('e02-scope@example.test', 'E02 Scope Owner');
  createProject(f.handle, PROJECT_B, TEAM_B);
  createIssueIn(f.handle, 'issue-e02-b', 'E02B-1', TEAM_B, PROJECT_B);
  createExternalAgent(f.handle, AGENT_A, TEAM_A, []);
  createExternalAgent(f.handle, AGENT_B, TEAM_A, []);

  const scoped = await f.issue(owner.token, {
    name: 'e02-project', teamIds: [TEAM_A], projectIds: [PROJECT_A], agentIds: [AGENT_A],
    scopes: ['read', 'write'],
  });
  assert.ok(scoped.scopes.includes(`project:${PROJECT_A}`));
  assert.ok(scoped.scopes.includes(`executor:${AGENT_A}`));
  const client = await f.connect(scoped.token);

  const outsideProject = await client.callTool({ name: 'get_issue', arguments: { id: 'issue-e02-b' } });
  assert.equal(outsideProject.isError, true);
  assert.equal(errorCode(outsideProject), 'FORBIDDEN');
  const missingProject = await client.callTool({ name: 'create_issue', arguments: { teamId: TEAM_A, title: '缺项目' } });
  assert.equal(missingProject.isError, true);
  assert.equal(errorCode(missingProject), 'VALIDATION_ERROR');
  const crossTeam = await client.callTool({ name: 'get_workspace_info', arguments: { teamId: TEAM_B } });
  assert.equal(crossTeam.isError, true);
  assert.equal(errorCode(crossTeam), 'FORBIDDEN');
  const otherExecutor = await client.callTool({ name: 'create_issue', arguments: {
    teamId: TEAM_A, title: '跨执行器指派', projectId: PROJECT_A, assigneeType: 'agent', assigneeId: AGENT_B,
  } });
  assert.equal(otherExecutor.isError, true);
  assert.equal(errorCode(otherExecutor), 'FORBIDDEN');
  const ownExecutor = await client.callTool({ name: 'create_issue', arguments: {
    teamId: TEAM_A, title: '授权执行器指派', projectId: PROJECT_A, assigneeType: 'agent', assigneeId: AGENT_A,
  } });
  assert.equal(ownExecutor.isError, undefined, JSON.stringify(ownExecutor.content));

  const crossTeamIssue = await f.api('POST', '/api/mcp/credentials', {
    name: 'e02-cross-team', scopes: ['read'], teamIds: [TEAM_B], binding: 'local', ttlSeconds: 600,
  }, owner.token);
  assert.equal(crossTeamIssue.status, 403, JSON.stringify(crossTeamIssue.body));
});

test('TAN-11075：撤销与轮换即时生效，审计可追溯', async (t) => {
  const f = await fixture(t);
  const owner = await f.createUser('e02-rotate@example.test', 'E02 Rotate');
  const credential = await f.issue(owner.token, {
    name: 'e02-rotate', scopes: ['read'], teamIds: [TEAM_A],
  });
  const before = await f.connect(credential.token);
  const summary = await before.callTool({ name: 'get_workspace_info', arguments: { includeTeamCount: true } });
  assert.equal(summary.isError, undefined);

  const rotated = await f.api('POST', `/api/mcp/credentials/${credential.id}/rotate`, { ttlSeconds: 600 }, owner.token);
  assert.equal(rotated.status, 200, JSON.stringify(rotated.body));
  const rotatedToken = (rotated.body as { token: string }).token;
  const oldAfterRotate = await f.api('POST', LOCAL_MCP_PATH, {
    jsonrpc: '2.0', id: 1, method: 'tools/list', params: {},
  }, credential.token);
  assert.equal(oldAfterRotate.status, 401, '轮换后旧令牌立即失效');
  const afterRotate = await f.connect(rotatedToken);
  assert.equal((await afterRotate.callTool({ name: 'get_workspace_info', arguments: {} })).isError, undefined);

  const revoked = await f.api('DELETE', `/api/mcp/credentials/${credential.id}`, undefined, owner.token);
  assert.equal(revoked.status, 204);
  const afterRevoke = await f.api('POST', LOCAL_MCP_PATH, {
    jsonrpc: '2.0', id: 1, method: 'tools/list', params: {},
  }, rotatedToken);
  assert.equal(afterRevoke.status, 401, '撤销后新令牌同样立即失效');
  assert.ok(listMcpAudit(f.handle, { limit: 200 }).some((entry) => entry.tool === 'get_workspace_info'));
});

test('TAN-11075：无团队个人模式允许工作区摘要、拒绝团队资源', async (t) => {
  const f = await fixture(t);
  const personalUser = await f.createUser('e02-personal@example.test', 'E02 Personal', []);
  const credential = await f.issue(personalUser.token, {
    name: 'e02-personal', scopes: ['read'], personal: true,
  });
  assert.deepEqual(credential.scopes, ['read', 'personal']);
  const client = await f.connect(credential.token);

  const summary = await client.callTool({ name: 'get_workspace_info', arguments: {} });
  assert.equal(summary.isError, undefined, JSON.stringify(summary.content));
  assert.equal(((summary.structuredContent ?? {}) as { account: { id: string } }).account.id, personalUser.id);
  const search = await client.callTool({ name: 'search_issues', arguments: {} });
  assert.equal(search.isError, true);
  assert.equal(errorCode(search), 'FORBIDDEN');
  const entries = listMcpAudit(f.handle, { limit: 200 }).filter((entry) => entry.detail['mode'] === 'personal');
  assert.ok(entries.some((entry) => entry.outcome === 'allowed'));
  assert.ok(entries.some((entry) => entry.outcome === 'denied'));
});

test('TAN-11075：真实 Agent Worker 细粒度认领 scope 允许/拒绝', async (t) => {
  const f = await fixture(t);
  const owner = await f.createUser('e02-worker@example.test', 'E02 Worker Owner');
  createExternalAgent(f.handle, AGENT_A, TEAM_A, ['bug']);
  createExternalAgent(f.handle, AGENT_B, TEAM_A, []);
  handleLabel(f.handle);
  const issue = await f.issue(owner.token, {
    name: 'e02-worker-owner', scopes: ['read', 'write'], teamIds: [TEAM_A],
  });
  const ownerClient = await f.connect(issue.token);
  const created = await ownerClient.callTool({ name: 'create_issue', arguments: {
    teamId: TEAM_A, title: 'TAN-11075 Worker 认领', state: 'todo', labelIds: ['label-bug'],
  } });
  assert.equal(created.isError, undefined, JSON.stringify(created.content));

  const allowedConnection = await f.api('POST', '/api/mcp/connections', {
    name: 'e02-claim-allowed', platformId: 'workbuddy', mode: 'bridge', agentId: AGENT_A,
    scopes: ['issue:claim'], teamIds: [TEAM_A], binding: 'local', ttlSeconds: 600,
  }, owner.token);
  assert.equal(allowedConnection.status, 201, JSON.stringify(allowedConnection.body));
  const allowedToken = (allowedConnection.body as { token: string }).token;
  assert.match(allowedToken, /^daxe_agent_/);
  const worker = await f.connect(allowedToken, `${f.origin}/api/agent-worker/mcp`);
  const claim = await worker.callTool({ name: 'claim_issue', arguments: {} });
  assert.equal(claim.isError, undefined, JSON.stringify(claim.content));
  const task = JSON.parse(resultText(claim)) as { task?: { runId?: string; issue?: { identifier?: string } } };
  assert.ok(task.task?.runId, `真实 Worker 必须返回 runId；实际=${resultText(claim)}`);

  const deniedConnection = await f.api('POST', '/api/mcp/connections', {
    name: 'e02-claim-denied', platformId: 'workbuddy', mode: 'bridge', agentId: AGENT_B,
    scopes: ['read'], teamIds: [TEAM_A], binding: 'local', ttlSeconds: 600,
  }, owner.token);
  assert.equal(deniedConnection.status, 201, JSON.stringify(deniedConnection.body));
  const deniedWorker = await f.connect((deniedConnection.body as { token: string }).token, `${f.origin}/api/agent-worker/mcp`);
  const deniedClaim = await deniedWorker.callTool({ name: 'claim_issue', arguments: {} });
  assert.equal(deniedClaim.isError, true);
  assert.match(resultText(deniedClaim), /只读凭据不能执行写入工具/);
});

/** 种子里 label-bug 已存在；确保 team_id 指向团队 A，便于认领规则命中。 */
function handleLabel(handle: DbHandle): void {
  handle.sqlite.prepare("UPDATE labels SET team_id = ? WHERE id = 'label-bug'").run(TEAM_A);
}
