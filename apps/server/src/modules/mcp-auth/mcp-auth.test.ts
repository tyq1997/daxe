import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { buildApp } from '../../app.ts';
import { closeDatabase, openDatabase, type DbHandle } from '../../db/client.ts';
import { migrateDatabase } from '../../db/migrate.ts';
import { LOCAL_MCP_PATH } from '../local-mcp/routes.ts';
import { AuthService } from '../auth/service.ts';
import { TeamsService } from '../teams/service.ts';
import { listMcpAudit } from './audit.ts';

const authSecret = 'mcp-auth-test-secret-0123456789';
const dashboardToken = 'mcp-auth-test-dashboard-token';
const password = 'fixture-password-123';

interface Fixture {
  handle: DbHandle;
  app: Awaited<ReturnType<typeof buildApp>>;
  origin: string;
  auth: AuthService;
  teams: TeamsService;
  connect: (token: string) => Promise<Client>;
  createUser: (email: string, name: string) => Promise<{ id: string; token: string }>;
  advance: (ms: number) => void;
}

async function fixture(t: TestContext, env: Record<string, string> = {}): Promise<Fixture> {
  const dir = mkdtempSync(join(tmpdir(), 'daxe-mcp-auth-'));
  const dbPath = join(dir, 'daex.db');
  const handle = openDatabase(dbPath);
  migrateDatabase(handle);
  let clock = Date.now();
  const auth = new AuthService(handle, { secret: authSecret, now: () => clock });
  const teams = new TeamsService(handle);
  const app = buildApp({
    dbHandle: handle,
    auth: { secret: authSecret, now: () => clock },
    env: {
      NODE_ENV: 'test', LOG_LEVEL: 'silent', AUTH_TOKEN: dashboardToken, DAEX_DB_PATH: dbPath,
      DAEX_ENABLE_LOCAL_MCP: '1', DAEX_RATE_LIMIT: 'off',
      // TAN-11002：远程凭据用例需要显式打开远程发布开关（TAN-11001 起默认关闭）。
      DAEX_MCP_REMOTE_ENABLED: '1', ...env,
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
    const client = new Client({ name: 'daxe-mcp-auth-test', version: '1.0.0' });
    clients.push(client);
    await client.connect(
      new StreamableHTTPClientTransport(new URL(LOCAL_MCP_PATH, origin), {
        requestInit: { headers: { authorization: `Bearer ${token}` } },
      }),
      { timeout: 5000 },
    );
    return client;
  };
  return { handle, app, origin, auth, teams, connect, createUser, advance: (ms) => { clock += ms; } };
}

async function issue(f: Fixture, token: string, body: Record<string, unknown>): Promise<{ id: string; token: string }> {
  const response = await fetch(`${f.origin}/api/mcp/credentials`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
    body: JSON.stringify(body),
  });
  const text = await response.text();
  assert.equal(response.status, 201, text);
  const result = JSON.parse(text) as { credential: { id: string }; token: string };
  assert.ok(result.token.startsWith('daxe_mcp_'));
  return { id: result.credential.id, token: result.token };
}

function rawPost(f: Fixture, token: string | null, headers: Record<string, string> = {}) {
  return fetch(`${f.origin}${LOCAL_MCP_PATH}`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
      ...(token ? { authorization: `Bearer ${token}` } : {}),
      ...headers,
    },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
  });
}

function errorCode(result: unknown): string | undefined {
  const items = (result as { content?: unknown }).content as Array<{ text?: string }> | undefined;
  const text = items?.[0]?.text ?? '{}';
  return (JSON.parse(text) as { code?: string }).code;
}

test('TAN-10998：0031 迁移可从上一版库升级且保留旧数据', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'daxe-mcp-upgrade-'));
  const handle = openDatabase(join(dir, 'daex.db'));
  t.after(() => {
    closeDatabase(handle);
    rmSync(dir, { recursive: true, force: true });
  });
  migrateDatabase(handle);
  handle.sqlite.prepare("INSERT OR REPLACE INTO teams (id, name, key) VALUES ('upgrade-team', 'Upgrade', 'UPG')").run();
  handle.sqlite.prepare('DROP TABLE mcp_credentials').run();
  handle.sqlite.prepare('DROP TABLE mcp_call_audit').run();
  handle.sqlite.prepare("DELETE FROM schema_migrations WHERE name = '0031_mcp_auth.sql'").run();

  assert.deepEqual(migrateDatabase(handle), ['0031_mcp_auth.sql']);
  assert.deepEqual(migrateDatabase(handle), []);
  const team = handle.sqlite.prepare('SELECT id FROM teams WHERE id = ?').get('upgrade-team') as { id: string } | undefined;
  assert.equal(team?.id, 'upgrade-team');
  const tables = handle.sqlite
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name IN ('mcp_credentials', 'mcp_call_audit')")
    .all() as Array<{ name: string }>;
  assert.deepEqual(tables.map((row) => row.name).sort(), ['mcp_call_audit', 'mcp_credentials']);
});

test('TAN-11030：仅团队管理员读取本队 Worker 当时的审计，独立于请求目标与当前归属', async (t) => {
  const f = await fixture(t);
  const alice = await f.createUser('worker-audit-a@example.test', 'Alice');
  const bob = await f.createUser('worker-audit-b@example.test', 'Bob');
  const member = await f.createUser('worker-audit-member@example.test', 'Member');
  const teamA = f.teams.createTeam(alice.id, { name: 'Audit A', key: 'AUA' });
  const teamB = f.teams.createTeam(bob.id, { name: 'Audit B', key: 'AUB' });
  f.handle.sqlite.prepare("INSERT INTO memberships (team_id,user_id,role,created_at,updated_at) VALUES (?,?,'member',CURRENT_TIMESTAMP,CURRENT_TIMESTAMP)")
    .run(teamA.id, member.id);
  const workerId = randomUUID();
  const workerToken = 'daxe_agent_' + randomUUID().replace(/-/g, '').padEnd(43, '0');
  f.handle.sqlite.prepare("INSERT INTO agents (id, name, team_id, adapter_type, enabled) VALUES (?, 'Audit Worker', ?, 'external', 1)")
    .run(workerId, teamB.id);
  f.handle.sqlite.prepare('INSERT INTO agent_worker_keys (agent_id,token_hash) VALUES (?,?)')
    .run(workerId, createHash('sha256').update(workerToken).digest('hex'));
  const client = await f.connect(workerToken);
  const denied = await client.callTool({ name: 'get_workspace_info', arguments: { teamId: teamA.id } });
  assert.equal(errorCode(denied), 'FORBIDDEN');
  await (await rawPost(f, alice.token)).arrayBuffer();

  async function audit(token: string, teamId?: string, workers = true) {
    const query = new URLSearchParams();
    if (teamId) query.set('teamId', teamId);
    if (workers) query.set('scope', 'team-workers');
    return f.app.inject({ method: 'GET', url: '/api/mcp/audit?' + query, headers: { authorization: 'Bearer ' + token } });
  }
  const bWorkers = await audit(bob.token, teamB.id);
  assert.equal(bWorkers.statusCode, 200);
  const rows = bWorkers.json<{ items: ReturnType<typeof listMcpAudit> }>().items;
  assert.ok(rows.every(row => row.actorId === workerId && row.authMethod === 'worker_key'));
  const refusal = rows.find(row => row.teamId === teamA.id && row.outcome === 'denied' && row.errorCode === 'FORBIDDEN');
  assert.ok(refusal);
  assert.deepEqual((await audit(alice.token, teamA.id)).json().items, []);
  assert.equal((await audit(alice.token, teamB.id)).statusCode, 403);
  assert.equal((await audit(member.token, teamA.id)).statusCode, 403);
  assert.equal((await audit(workerToken, teamB.id)).statusCode, 401);
  assert.equal((await audit(bob.token)).statusCode, 400);
  assert.ok((await audit(alice.token, undefined, false)).json<{ items: typeof rows }>().items
    .some(row => row.actorId === alice.id));
  assert.deepEqual((await audit(bob.token, teamB.id, false)).json().items, []);

  // Moving the agent never transfers its old audit history. Rows without verified
  // ownership (including records from before this migration) stay out of team views.
  f.handle.sqlite.prepare('UPDATE agents SET team_id=? WHERE id=?').run(teamA.id, workerId);
  assert.deepEqual((await audit(alice.token, teamA.id)).json().items, []);
  assert.ok((await audit(bob.token, teamB.id)).json<{ items: typeof rows }>().items.some(row => row.id === refusal.id));
  assert.equal((await client.callTool({ name: 'get_workspace_info', arguments: { teamId: teamA.id } })).isError, undefined);
  f.handle.sqlite.prepare("UPDATE memberships SET role='admin' WHERE team_id=? AND user_id=?").run(teamA.id, member.id);
  assert.ok((await audit(member.token, teamA.id)).json<{ items: typeof rows }>().items.some(row => row.actorId === workerId));
  f.handle.sqlite.prepare("UPDATE memberships SET role='viewer' WHERE team_id=? AND user_id=?").run(teamA.id, member.id);
  assert.equal((await audit(member.token, teamA.id)).statusCode, 403);
  f.handle.sqlite.prepare('UPDATE mcp_call_audit SET worker_team_id=NULL WHERE actor_id=?').run(workerId);
  assert.deepEqual((await audit(alice.token, teamA.id)).json().items, []);
  assert.deepEqual((await audit(bob.token, teamB.id)).json().items, []);
});

test('TAN-10998：只读、撤销、轮换、过期与审计', async (t) => {
  const f = await fixture(t);
  const owner = await f.createUser('owner-mcp@example.com', 'MCP Owner');
  const teamA = f.teams.createTeam(owner.id, { name: 'Team A', key: 'MCA' });
  const teamB = f.teams.createTeam(owner.id, { name: 'Team B', key: 'MCB' });

  const anonymous = await rawPost(f, null);
  assert.equal(anonymous.status, 401);
  await anonymous.arrayBuffer();

  const read = await issue(f, owner.token, {
    name: 'read-only', scopes: ['read'], teamIds: [teamA.id], binding: 'local', ttlSeconds: 3600,
  });
  const client = await f.connect(read.token);
  const names = (await client.listTools()).tools.map((tool) => tool.name);
  assert.deepEqual(names.slice(0, 2), ['get_workspace_info', 'revoke_current_credential']);
  assert.ok(names.includes('search_issues') && names.includes('create_issue'));
  assert.ok(names.includes('search_kb') && names.includes('claim_issue'));

  const scoped = await client.callTool({
    name: 'get_workspace_info', arguments: { includeTeamCount: true, teamId: teamA.id },
  }, undefined, { timeout: 5000 });
  assert.equal(scoped.isError, undefined);
  const summary = scoped.structuredContent as { availableTeamCount: number; team: { id: string; key: string } };
  assert.equal(summary.availableTeamCount, 1, '作用域凭据只应看到授权团队数');
  assert.equal(summary.team.id, teamA.id);

  const crossTeam = await client.callTool({
    name: 'get_workspace_info', arguments: { teamId: teamB.id },
  }, undefined, { timeout: 5000 });
  assert.equal(crossTeam.isError, true);
  assert.equal(errorCode(crossTeam), 'FORBIDDEN');

  const readWrite = await client.callTool({ name: 'revoke_current_credential', arguments: {} }, undefined, { timeout: 5000 });
  assert.equal(readWrite.isError, true);
  assert.equal(errorCode(readWrite), 'FORBIDDEN');

  const write = await issue(f, owner.token, {
    name: 'write', scopes: ['read', 'write'], teamIds: [teamA.id], binding: 'local', ttlSeconds: 3600,
  });
  const writeClient = await f.connect(write.token);
  const revoked = await writeClient.callTool({ name: 'revoke_current_credential', arguments: {} }, undefined, { timeout: 5000 });
  assert.equal(revoked.isError, undefined);
  assert.equal((revoked.structuredContent as { revoked: boolean }).revoked, true);
  assert.equal((await rawPost(f, write.token)).status, 401, '撤销后下一次调用立即失败');

  const rotateMe = await issue(f, owner.token, {
    name: 'rotate-me', scopes: ['read'], teamIds: [teamA.id], binding: 'local', ttlSeconds: 3600,
  });
  const rotateResponse = await fetch(`${f.origin}/api/mcp/credentials/${rotateMe.id}/rotate`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${owner.token}` },
    body: JSON.stringify({}),
  });
  assert.equal(rotateResponse.status, 200);
  const rotated = await rotateResponse.json() as { token: string };
  assert.equal((await rawPost(f, rotateMe.token)).status, 401, '轮换后旧凭据立即失效');
  assert.equal((await rawPost(f, rotated.token)).status, 200);

  const expiring = await issue(f, owner.token, {
    name: 'expiring', scopes: ['read'], teamIds: [teamA.id], binding: 'local', ttlSeconds: 30,
  });
  f.advance(31_000);
  assert.equal((await rawPost(f, expiring.token)).status, 401, '过期凭据被拒绝');

  const auditResponse = await fetch(`${f.origin}/api/mcp/audit`, {
    headers: { authorization: `Bearer ${owner.token}` },
  });
  assert.equal(auditResponse.status, 200);
  const auditText = await auditResponse.text();
  const audit = JSON.parse(auditText) as { items: Array<{ actorId: string; tool: string; outcome: string; teamId: string }> };
  assert.ok(listMcpAudit(f.handle).some((entry) => entry.actorId === 'anonymous' && entry.outcome === 'denied'));
  assert.ok(audit.items.some((entry) => entry.tool === 'get_workspace_info' && entry.outcome === 'allowed' && entry.teamId === teamA.id));
  assert.ok(audit.items.some((entry) => entry.tool === 'get_workspace_info' && entry.outcome === 'denied'));
  assert.ok(audit.items.some((entry) => entry.tool === 'revoke_current_credential' && entry.outcome === 'denied'));
  assert.ok(!auditText.includes(read.token), '审计不得包含凭据明文');
  assert.ok(!auditText.includes('daxe_mcp_'), '审计不得包含凭据前缀');
  assert.equal(listMcpAudit(f.handle, { actorId: owner.id }).length > 0, true);
});

test('TAN-10998：跨团队账号、外部 Agent 与连接类型', async (t) => {
  const f = await fixture(t);
  const owner = await f.createUser('cross-owner@example.com', 'Cross Owner');
  const other = await f.createUser('cross-other@example.com', 'Cross Other');
  const teamA = f.teams.createTeam(owner.id, { name: 'Cross A', key: 'XCA' });
  const teamB = f.teams.createTeam(other.id, { name: 'Cross B', key: 'XCB' });
  const now = new Date().toISOString();
  f.handle.sqlite
    .prepare('INSERT INTO memberships (team_id, user_id, role, created_at, updated_at) VALUES (?, ?, ?, ?, ?)')
    .run(teamA.id, other.id, 'member', now, now);

  const foreign = await issue(f, other.token, {
    name: 'team-b', scopes: ['read'], teamIds: [teamB.id], binding: 'local', ttlSeconds: 3600,
  });
  const foreignClient = await f.connect(foreign.token);
  const refused = await foreignClient.callTool({
    name: 'get_workspace_info', arguments: { teamId: teamA.id },
  }, undefined, { timeout: 5000 });
  assert.equal(refused.isError, true);
  assert.equal(errorCode(refused), 'FORBIDDEN');

  const agentId = randomUUID();
  const workerToken = `daxe_agent_${randomUUID().replace(/-/g, '').padEnd(43, '0').slice(0, 43)}`;
  f.handle.sqlite.prepare(
    `INSERT INTO agents (id, name, team_id, adapter_type, enabled) VALUES (?, ?, ?, 'external', 1)`,
  ).run(agentId, 'Worker Agent', teamA.id);
  f.handle.sqlite.prepare('INSERT INTO agent_worker_keys (agent_id, token_hash) VALUES (?, ?)')
    .run(agentId, createHash('sha256').update(workerToken).digest('hex'));
  const agentClient = await f.connect(workerToken);
  const agentRead = await agentClient.callTool({
    name: 'get_workspace_info', arguments: { teamId: teamA.id },
  }, undefined, { timeout: 5000 });
  assert.equal(agentRead.isError, undefined);
  const agentCross = await agentClient.callTool({
    name: 'get_workspace_info', arguments: { teamId: teamB.id },
  }, undefined, { timeout: 5000 });
  assert.equal(agentCross.isError, true);
  assert.equal(errorCode(agentCross), 'FORBIDDEN');
  assert.ok(listMcpAudit(f.handle).some((entry) => entry.actorType === 'agent' && entry.actorId === agentId));

  const local = await issue(f, owner.token, {
    name: 'local', scopes: ['read'], teamIds: [teamA.id], binding: 'local', ttlSeconds: 3600,
  });
  const offHost = await f.app.inject({
    method: 'POST', url: LOCAL_MCP_PATH, headers: { authorization: `Bearer ${local.token}` },
    remoteAddress: '192.0.2.10', payload: { jsonrpc: '2.0', id: 2, method: 'tools/list' },
  });
  assert.equal(offHost.statusCode, 403, '本机凭据不能从非回环地址使用');

  const remote = await issue(f, owner.token, {
    name: 'remote', scopes: ['read'], teamIds: [teamA.id], binding: 'remote', ttlSeconds: 3600,
  });
  const plainHttp = await f.app.inject({
    method: 'POST', url: LOCAL_MCP_PATH, headers: { authorization: `Bearer ${remote.token}` },
    remoteAddress: '192.0.2.10', payload: { jsonrpc: '2.0', id: 3, method: 'tools/list' },
  });
  assert.equal(plainHttp.statusCode, 403, '远程凭据必须走 HTTPS');

  const loopbackPlain = await f.app.inject({
    method: 'POST', url: LOCAL_MCP_PATH,
    headers: {
      authorization: `Bearer ${remote.token}`,
      accept: 'application/json, text/event-stream',
      host: new URL(f.origin).host,
    },
    remoteAddress: '127.0.0.1',
    payload: { jsonrpc: '2.0', id: 5, method: 'tools/list' },
  });
  assert.equal(loopbackPlain.statusCode, 403, '显式 remote 凭据在回环明文入口同样拒绝');
});

test('TAN-10998：显式信任代理后远程凭据可经 HTTPS 转发', async (t) => {
  const f = await fixture(t, { DAEX_MCP_TRUST_PROXY: '1' });
  const owner = await f.createUser('remote-owner@example.com', 'Remote Owner');
  const team = f.teams.createTeam(owner.id, { name: 'Remote Team', key: 'RMT' });
  const remote = await issue(f, owner.token, {
    name: 'remote-https', scopes: ['read'], teamIds: [team.id], binding: 'remote', ttlSeconds: 3600,
  });
  const response = await f.app.inject({
    method: 'POST', url: LOCAL_MCP_PATH,
    headers: {
      authorization: `Bearer ${remote.token}`,
      accept: 'application/json, text/event-stream',
      'x-forwarded-proto': 'https',
      host: 'mcp.example.com',
    },
    remoteAddress: '192.0.2.10',
    payload: { jsonrpc: '2.0', id: 4, method: 'tools/list' },
  });
  assert.equal(response.statusCode, 200);
  assert.ok(listMcpAudit(f.handle).some((entry) => entry.authMethod === 'mcp_token' && entry.outcome === 'allowed'));
});
