import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createServer, type Server } from 'node:https';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { buildApp } from '../../app.ts';
import { closeDatabase, openDatabase } from '../../db/client.ts';
import { migrateDatabase } from '../../db/migrate.ts';
import { AuthService } from '../auth/service.ts';

const secret = 'mcp-connect-test-secret-0123456789';
const dashboardToken = 'mcp-connect-dashboard-token';

interface Fixture {
  dir: string;
  dbPath: string;
  app: Awaited<ReturnType<typeof buildApp>>;
  handle: ReturnType<typeof openDatabase>;
  headers: Record<string, string>;
  env: Record<string, string>;
  port: number;
}

async function fixture(t: TestContext, overrides: Record<string, string> = {}): Promise<Fixture> {
  const dir = mkdtempSync(join(tmpdir(), 'daxe-mcp-connect-'));
  const dbPath = join(dir, 'daex.db');
  const handle = openDatabase(dbPath);
  migrateDatabase(handle);
  const auth = new AuthService(handle, { secret });
  await auth.syncCentralIdentity({ email: 'mcp@example.com', password: 'fixture-password-123', name: 'MCP 用户', emailVerified: true });
  const login = await auth.login({ email: 'mcp@example.com', password: 'fixture-password-123' });
  const now = new Date().toISOString();
  handle.sqlite.prepare('INSERT INTO teams (id, name, key, created_at, updated_at, version) VALUES (?, ?, ?, ?, ?, 1)')
    .run('team-a', '团队 A', 'TA', now, now);
  handle.sqlite.prepare('INSERT INTO memberships (team_id, user_id, role, created_at, updated_at) VALUES (?, ?, ?, ?, ?)')
    .run('team-a', login.user.id, 'owner', now, now);
  handle.sqlite.prepare(
    `INSERT INTO agents (id, name, adapter_type, team_id, command, created_at, updated_at, version)
     VALUES ('agent-worker', '桥接 Agent', 'external', 'team-a', NULL, ?, ?, 1)`,
  ).run(now, now);

  const runtimeEnv: Record<string, string> = {
    NODE_ENV: 'test', LOG_LEVEL: 'silent', AUTH_TOKEN: dashboardToken, DAEX_DB_PATH: dbPath,
    DAEX_ENABLE_LOCAL_MCP: '1', DAEX_RATE_LIMIT: 'off', DAEX_MCP_PUBLIC_ORIGIN: 'http://127.0.0.1:1',
    DAEX_MCP_REMOTE_ENABLED: '1',
    ...overrides,
  };
  const app = buildApp({ dbHandle: handle, auth: { secret }, env: runtimeEnv });
  await app.listen({ port: 0, host: '127.0.0.1' });
  const address = app.server.address();
  const port = typeof address === 'object' && address ? address.port : 0;
  runtimeEnv['DAEX_MCP_PUBLIC_ORIGIN'] = `http://127.0.0.1:${port}`;
  t.after(async () => {
    await app.close();
    closeDatabase(handle);
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  });
  return {
    dir, dbPath, app, handle, env: runtimeEnv, port,
    headers: { authorization: `Bearer ${login.tokens.accessToken}`, 'content-type': 'application/json' },
  };
}

/** 本地 HTTPS 反代：用于验证远程连接确实走配置中的 HTTPS 入口。 */
function httpsProxy(port: number, dir: string): Server {
  const bundled = join(process.env.ProgramFiles ?? 'C:/Program Files', 'Git', 'usr', 'bin', 'openssl.exe');
  const openssl = process.platform === 'win32' && existsSync(bundled) ? bundled : 'openssl';
  execFileSync(openssl, [
    'req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1',
    '-keyout', join(dir, 'proxy.key'), '-out', join(dir, 'proxy.crt'), '-subj', '/CN=localhost',
  ], { stdio: 'ignore' });
  const server = createServer(
    { key: readFileSync(join(dir, 'proxy.key')), cert: readFileSync(join(dir, 'proxy.crt')) },
    (req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (chunk: Buffer) => chunks.push(chunk));
      req.on('end', () => {
        void fetch(`http://127.0.0.1:${port}${req.url ?? ''}`, {
          method: req.method,
          headers: {
            authorization: String(req.headers.authorization ?? ''),
            'content-type': String(req.headers['content-type'] ?? 'application/json'),
            accept: String(req.headers.accept ?? 'application/json, text/event-stream'),
            'x-forwarded-proto': 'https',
          },
          body: Buffer.concat(chunks),
        }).then(async (upstream) => {
          res.writeHead(upstream.status, { 'content-type': upstream.headers.get('content-type') ?? 'application/json' });
          res.end(await upstream.text());
        }).catch((error: unknown) => {
          res.writeHead(502);
          res.end(String(error));
        });
      });
    },
  );
  server.listen(0);
  return server;
}

test('TAN-11025 返修：native 按用户凭据签发，用 /api/mcp 发现，重连/撤销即时失效', async (t) => {
  const f = await fixture(t);
  const created = await f.app.inject({
    method: 'POST', url: '/api/mcp/connections', headers: f.headers,
    payload: { name: 'Codex', platformId: 'codex', scopes: ['read', 'write'], teamIds: ['team-a'], binding: 'local' },
  });
  assert.equal(created.statusCode, 201, created.body);
  const issued = created.json() as {
    id: string; credential: { id: string }; token: string;
    connection: { mode: string; endpoint: string; credentialKind: string };
  };
  assert.match(issued.token, /^daxe_mcp_/);
  assert.equal(issued.connection.mode, 'native');
  assert.equal(issued.connection.credentialKind, 'mcp_token');
  assert.equal(issued.connection.endpoint, `http://127.0.0.1:${f.port}/api/mcp`);

  const tested = await f.app.inject({
    method: 'POST', url: `/api/mcp/connections/${issued.id}/test`, headers: f.headers,
    payload: { token: issued.token },
  });
  assert.equal(tested.statusCode, 200, tested.body);
  const result = tested.json() as {
    endpoint: string; discovery: { ok: boolean; tools: string[] };
    write: { permitted: boolean; dependency?: string };
  };
  assert.equal(result.endpoint, issued.connection.endpoint);
  assert.equal(result.discovery.ok, true, JSON.stringify(result.discovery));
  assert.ok(result.discovery.tools.includes('get_workspace_info'), JSON.stringify(result.discovery));
  assert.ok(result.discovery.tools.includes('create_issue'), JSON.stringify(result.discovery));
  assert.equal(result.write.permitted, true);
  assert.equal(result.write.dependency, undefined);

  const listed = await f.app.inject({ method: 'GET', url: '/api/mcp/connections', headers: f.headers });
  assert.equal(listed.statusCode, 200, listed.body);
  const listBody = listed.json() as { remoteEnabled: boolean; items: Array<{
    id: string; name: string; scopes: string[]; status: string; expiresAt: string;
  }> };
  assert.equal(listBody.remoteEnabled, true);
  assert.equal(listBody.items[0]?.id, issued.id);
  assert.equal(listBody.items[0]?.name, 'Codex');
  assert.deepEqual(listBody.items[0]?.scopes, ['read', 'write']);
  assert.equal(listBody.items[0]?.status, 'active');
  assert.ok(Date.parse(listBody.items[0]!.expiresAt) > Date.now());

  const rotated = await f.app.inject({
    method: 'POST', url: `/api/mcp/connections/${issued.id}/reconnect`, headers: f.headers, payload: {},
  });
  assert.equal(rotated.statusCode, 200, rotated.body);
  const newToken = (rotated.json() as { token: string }).token;
  assert.notEqual(newToken, issued.token);
  const oldToken = await f.app.inject({
    method: 'POST', url: `/api/mcp/connections/${issued.id}/test`, headers: f.headers,
    payload: { token: issued.token },
  });
  assert.ok(oldToken.statusCode >= 400, '重连后旧令牌立即失效');

  const revoked = await f.app.inject({ method: 'DELETE', url: `/api/mcp/connections/${issued.id}`,
    headers: { authorization: f.headers.authorization } });
  assert.equal(revoked.statusCode, 204, revoked.body);
  const afterRevoke = await f.app.inject({
    method: 'POST', url: `/api/mcp/connections/${issued.id}/test`, headers: f.headers,
    payload: { token: newToken },
  });
  assert.ok(afterRevoke.statusCode >= 400, '撤销后入口立即拒绝');
});

test('TAN-11025 返修：bridge 绑定 Worker 密钥，用实际 Worker 入口发现，撤销后该入口拒绝', async (t) => {
  const f = await fixture(t);
  const missingAgent = await f.app.inject({
    method: 'POST', url: '/api/mcp/connections', headers: f.headers,
    payload: { name: '豆包', platformId: 'doubao', mode: 'bridge', scopes: ['read'] },
  });
  assert.ok(missingAgent.statusCode >= 400, '桥接必须绑定外部 Agent');

  const created = await f.app.inject({
    method: 'POST', url: '/api/mcp/connections', headers: f.headers,
    payload: { name: '豆包', platformId: 'doubao', scopes: ['read'], agentId: 'agent-worker', teamIds: ['team-a'] },
  });
  assert.equal(created.statusCode, 201, created.body);
  const issued = created.json() as {
    id: string; token: string;
    connection: { mode: string; endpoint: string; credentialKind: string; credentialRef: string };
  };
  assert.match(issued.token, /^daxe_agent_/, '桥接必须签发 Worker 密钥，不是用户 MCP 凭据');
  assert.equal(issued.connection.mode, 'bridge');
  assert.equal(issued.connection.credentialKind, 'worker_key');
  assert.equal(issued.connection.credentialRef, 'agent-worker');
  assert.equal(issued.connection.endpoint, `http://127.0.0.1:${f.port}/api/agent-worker/mcp`);

  const tested = await f.app.inject({
    method: 'POST', url: `/api/mcp/connections/${issued.id}/test`, headers: f.headers,
    payload: { token: issued.token },
  });
  assert.equal(tested.statusCode, 200, tested.body);
  const result = tested.json() as { endpoint: string; discovery: { ok: boolean; tools: string[] } };
  assert.equal(result.endpoint, issued.connection.endpoint);
  assert.equal(result.discovery.ok, true, JSON.stringify(result.discovery));
  assert.ok(result.discovery.tools.includes('claim_issue'), JSON.stringify(result.discovery));

  const wrongToken = await f.app.inject({
    method: 'POST', url: `/api/mcp/connections/${issued.id}/test`, headers: f.headers,
    payload: { token: 'daxe_mcp_' + 'x'.repeat(43) },
  });
  assert.ok(wrongToken.statusCode >= 400, '用户 MCP 凭据不能通过 Worker 桥接自检');

  const rotated = await f.app.inject({
    method: 'POST', url: `/api/mcp/connections/${issued.id}/reconnect`, headers: f.headers, payload: {},
  });
  assert.equal(rotated.statusCode, 200, rotated.body);
  const newToken = (rotated.json() as { token: string }).token;
  assert.notEqual(newToken, issued.token);
  const stillWorks = await f.app.inject({
    method: 'POST', url: `/api/mcp/connections/${issued.id}/test`, headers: f.headers,
    payload: { token: newToken },
  });
  assert.equal(stillWorks.statusCode, 200, stillWorks.body);

  const revoked = await f.app.inject({ method: 'DELETE', url: `/api/mcp/connections/${issued.id}`,
    headers: { authorization: f.headers.authorization } });
  assert.equal(revoked.statusCode, 204, revoked.body);
  const denied = await f.app.inject({
    method: 'POST', url: `/api/mcp/connections/${issued.id}/test`, headers: f.headers,
    payload: { token: newToken },
  });
  assert.ok(denied.statusCode >= 400, '撤销 Worker 密钥后桥接入口立即拒绝');
  const direct = await fetch(`http://127.0.0.1:${f.port}/api/agent-worker/mcp`, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${newToken}`,
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
    },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }),
  });
  assert.ok(direct.status >= 400, '直接调用实际桥接入口也被拒绝');
});

test('TAN-11025 返修：远程绑定通过 HTTPS 入口实测工具发现', async (t) => {
  const f = await fixture(t, { DAEX_MCP_TRUST_PROXY: '1' });
  const proxy = httpsProxy(f.port, f.dir);
  t.after(() => new Promise<void>((resolve) => proxy.close(() => resolve())));
  const address = proxy.address();
  const tlsPort = typeof address === 'object' && address ? address.port : 0;
  f.env['DAEX_MCP_PUBLIC_ORIGIN'] = `https://localhost:${tlsPort}`;
  const previousTls = process.env['NODE_TLS_REJECT_UNAUTHORIZED'];
  process.env['NODE_TLS_REJECT_UNAUTHORIZED'] = '0';
  t.after(() => {
    if (previousTls === undefined) delete process.env['NODE_TLS_REJECT_UNAUTHORIZED'];
    else process.env['NODE_TLS_REJECT_UNAUTHORIZED'] = previousTls;
  });

  const created = await f.app.inject({
    method: 'POST', url: '/api/mcp/connections', headers: f.headers,
    payload: { name: '远程 Codex', platformId: 'codex', binding: 'remote', scopes: ['read'], teamIds: ['team-a'] },
  });
  assert.equal(created.statusCode, 201, created.body);
  const issued = created.json() as { id: string; token: string; connection: { endpoint: string } };
  assert.match(issued.connection.endpoint, /^https:/);
  assert.match(issued.connection.endpoint, /\/api\/mcp$/);
  const tested = await f.app.inject({
    method: 'POST', url: `/api/mcp/connections/${issued.id}/test`, headers: f.headers,
    payload: { token: issued.token },
  });
  assert.equal(tested.statusCode, 200, tested.body);
  const result = tested.json() as { endpoint: string; discovery: { ok: boolean; tools: string[]; detail?: string } };
  assert.equal(result.endpoint, issued.connection.endpoint);
  assert.equal(result.discovery.ok, true, JSON.stringify(result.discovery));
  assert.ok(result.discovery.tools.includes('get_workspace_info'), JSON.stringify(result.discovery));

  f.env['DAEX_MCP_REMOTE_ENABLED'] = '0';
  const blocked = await fetch(issued.connection.endpoint, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${issued.token}`,
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
    },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }),
  });
  assert.equal(blocked.status, 503, '关闭发布开关后已有远程凭据也立即拒绝');
  f.env['DAEX_MCP_REMOTE_ENABLED'] = '1';

  const httpOrigin = await f.app.inject({
    method: 'POST', url: '/api/mcp/connections', headers: f.headers,
    payload: { name: '错误远程', platformId: 'codex', binding: 'remote', scopes: ['read'], teamIds: ['team-a'] },
  });
  const beforeRestore = f.env['DAEX_MCP_PUBLIC_ORIGIN'];
  f.env['DAEX_MCP_PUBLIC_ORIGIN'] = `http://127.0.0.1:${f.port}`;
  const rejected = await f.app.inject({
    method: 'POST', url: '/api/mcp/connections', headers: f.headers,
    payload: { name: '错误远程', platformId: 'codex', binding: 'remote', scopes: ['read'], teamIds: ['team-a'] },
  });
  assert.ok(rejected.statusCode >= 400, '远程绑定不能签发 http 端点');
  f.env['DAEX_MCP_PUBLIC_ORIGIN'] = beforeRestore;
  assert.equal(httpOrigin.statusCode, 201);
});

test('TAN-11001：远程发布开关关闭时拒绝签发，列表明确返回状态', async (t) => {
  const f = await fixture(t, { DAEX_MCP_REMOTE_ENABLED: '0' });
  const listed = await f.app.inject({ method: 'GET', url: '/api/mcp/connections', headers: f.headers });
  assert.equal(listed.statusCode, 200, listed.body);
  assert.equal((listed.json() as { remoteEnabled: boolean }).remoteEnabled, false);
  const created = await f.app.inject({
    method: 'POST', url: '/api/mcp/connections', headers: f.headers,
    payload: { name: '未发布', platformId: 'codex', binding: 'remote', scopes: ['read'], teamIds: ['team-a'] },
  });
  assert.equal(created.statusCode, 503, created.body);
  assert.equal((created.json() as { error: { code: string } }).error.code, 'SERVICE_UNAVAILABLE');
});

test('TAN-11025 返修：同一 Agent 的桥接连接凭据独立，重连/撤销互不串扰', async (t) => {
  const f = await fixture(t);
  const create = (name: string, scopes: string[]) => f.app.inject({
    method: 'POST', url: '/api/mcp/connections', headers: f.headers,
    payload: { name, platformId: 'doubao', scopes, agentId: 'agent-worker', teamIds: ['team-a'] },
  });
  const first = await create('豆包只读', ['read']);
  const second = await create('豆包读写', ['read', 'write']);
  assert.equal(first.statusCode, 201, first.body);
  assert.equal(second.statusCode, 201, second.body);
  const a = first.json() as { id: string; token: string };
  const b = second.json() as { id: string; token: string };
  assert.notEqual(a.id, b.id);
  assert.notEqual(a.token, b.token, '同 Agent 的两条桥接必须使用不同凭据');

  const testWith = (connectionId: string, token: string) => f.app.inject({
    method: 'POST', url: `/api/mcp/connections/${connectionId}/test`, headers: f.headers,
    payload: { token },
  });
  assert.equal((await testWith(a.id, a.token)).statusCode, 200);
  assert.equal((await testWith(b.id, b.token)).statusCode, 200);
  // 交叉自检必须拒绝：A 的令牌不能当作 B 连接的凭据。
  assert.ok((await testWith(b.id, a.token)).statusCode >= 400, '连接凭据不能串用');

  const rotated = await f.app.inject({
    method: 'POST', url: `/api/mcp/connections/${a.id}/reconnect`, headers: f.headers, payload: {},
  });
  assert.equal(rotated.statusCode, 200, rotated.body);
  const rotatedToken = (rotated.json() as { token: string }).token;
  assert.ok((await testWith(a.id, a.token)).statusCode >= 400, '重连后本连接旧凭据失效');
  assert.equal((await testWith(a.id, rotatedToken)).statusCode, 200);
  assert.equal((await testWith(b.id, b.token)).statusCode, 200, '重连 A 不影响 B');

  const revoked = await f.app.inject({
    method: 'DELETE', url: `/api/mcp/connections/${a.id}`,
    headers: { authorization: f.headers.authorization },
  });
  assert.equal(revoked.statusCode, 204, revoked.body);
  assert.ok((await testWith(a.id, rotatedToken)).statusCode >= 400, '撤销后本连接立即失效');
  assert.equal((await testWith(b.id, b.token)).statusCode, 200, '撤销 A 不影响 B');
  const active = f.handle.sqlite.prepare(
    'SELECT COUNT(*) AS n FROM mcp_worker_credentials WHERE agent_id = ? AND revoked_at IS NULL',
  ).get('agent-worker') as { n: number };
  assert.equal(active.n, 1, '同 Agent 只保留 B 一条有效桥接凭据');
});

test('TAN-11025 返修：只读 Worker 凭据拒绝写入工具与 REST 写入', async (t) => {
  const f = await fixture(t);
  const created = await f.app.inject({
    method: 'POST', url: '/api/mcp/connections', headers: f.headers,
    payload: { name: '豆包只读', platformId: 'doubao', scopes: ['read'], agentId: 'agent-worker', teamIds: ['team-a'] },
  });
  assert.equal(created.statusCode, 201, created.body);
  const token = (created.json() as { token: string }).token;
  const mcpHeaders = {
    authorization: `Bearer ${token}`,
    'content-type': 'application/json',
    accept: 'application/json, text/event-stream',
  };
  const mcp = (method: string, params?: object) => f.app.inject({
    method: 'POST', url: '/api/agent-worker/mcp', headers: mcpHeaders,
    payload: { jsonrpc: '2.0', id: 1, method, ...(params ? { params } : {}) },
  });
  const init = await mcp('initialize', {
    protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test', version: '1' },
  });
  assert.equal(init.statusCode, 200, init.body);

  const claim = await mcp('tools/call', { name: 'claim_issue', arguments: {} });
  assert.equal(claim.statusCode, 200, claim.body);
  const result = claim.json() as { result?: { isError?: boolean; content: Array<{ text: string }> } };
  assert.equal(result.result?.isError, true, '只读凭据执行写工具必须返回工具错误');
  assert.match(JSON.stringify(result.result?.content), /只读凭据不能执行写入工具/);

  const rest = await f.app.inject({
    method: 'POST', url: '/api/agent-worker/claim',
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, payload: {},
  });
  assert.equal(rest.statusCode, 403, `REST 写入也应拒绝，实际 ${rest.body}`);

  const identity = f.handle.sqlite.prepare(
    'SELECT scopes_json FROM mcp_worker_credentials WHERE connection_id = ?',
  ).get((created.json() as { id: string }).id) as { scopes_json: string };
  // TAN-11075：桥接凭据附带执行器选择器，能力仍只有 read。
  assert.deepEqual(JSON.parse(identity.scopes_json), ['read', 'executor:agent-worker'], '签发凭据的 scopes 必须与所选一致');
});

test('TAN-11025 返修：桥接凭据按 TTL 到期，Worker REST/MCP 共用传输校验', async (t) => {
  const f = await fixture(t);
  const previousOrigin = f.env['DAEX_MCP_PUBLIC_ORIGIN'];
  f.env['DAEX_MCP_PUBLIC_ORIGIN'] = 'https://mcp.example.com';
  t.after(() => { f.env['DAEX_MCP_PUBLIC_ORIGIN'] = previousOrigin!; });
  const create = async (name: string, binding: 'local' | 'remote') => {
    const response = await f.app.inject({
      method: 'POST', url: '/api/mcp/connections', headers: f.headers,
      payload: {
        name, platformId: 'doubao', scopes: ['write'], agentId: 'agent-worker',
        teamIds: ['team-a'], binding, ttlSeconds: 30,
      },
    });
    assert.equal(response.statusCode, 201, response.body);
    return response.json() as { id: string; token: string; credential: { expiresAt?: string } };
  };
  const local = await create('本机桥接', 'local');
  const remote = await create('远程桥接', 'remote');
  for (const issued of [local, remote]) {
    const row = f.handle.sqlite.prepare(
      'SELECT ttl_seconds AS ttlSeconds FROM mcp_connections WHERE id = ?',
    ).get(issued.id) as { ttlSeconds: number };
    assert.equal(row.ttlSeconds, 30);
    const credential = f.handle.sqlite.prepare(
      'SELECT expires_at AS expiresAt FROM mcp_worker_credentials WHERE connection_id = ?',
    ).get(issued.id) as { expiresAt: string };
    assert.ok(Date.parse(credential.expiresAt) > Date.now() + 20_000, '凭据必须记录 TTL 到期时间');
    assert.equal(credential.expiresAt, issued.credential.expiresAt);
  }

  const external = { remoteAddress: '203.0.113.9' };
  const callRest = (token: string, host: string, remoteAddress: string) => f.app.inject({
    method: 'POST', url: '/api/agent-worker/claim', remoteAddress,
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json', host }, payload: {},
  });
  const callMcp = (token: string, host: string, remoteAddress: string) => f.app.inject({
    method: 'POST', url: '/api/agent-worker/mcp', remoteAddress,
    headers: {
      authorization: `Bearer ${token}`, 'content-type': 'application/json', host,
      accept: 'application/json, text/event-stream',
    },
    payload: { jsonrpc: '2.0', id: 1, method: 'initialize', params: {} },
  });

  assert.equal((await callRest(local.token, 'mcp.example.com', external.remoteAddress)).statusCode, 403,
    '本机凭据不能从非回环地址调用 REST');
  assert.equal((await callMcp(local.token, 'mcp.example.com', external.remoteAddress)).statusCode, 403,
    '本机凭据不能从非回环地址调用 MCP');
  assert.equal((await callRest(remote.token, 'mcp.example.com', external.remoteAddress)).statusCode, 403,
    '远程凭据不能走明文 HTTP');
  assert.equal((await callMcp(remote.token, 'mcp.example.com', external.remoteAddress)).statusCode, 403,
    '远程 MCP 同样不能走明文 HTTP');

  const loopHost = `127.0.0.1:${f.port}`;
  assert.equal((await callRest(remote.token, loopHost, '127.0.0.1')).statusCode, 403,
    '显式 remote 凭据即使来自回环也不能走明文 HTTP（REST）');
  assert.equal((await callMcp(remote.token, loopHost, '127.0.0.1')).statusCode, 403,
    '显式 remote 凭据即使来自回环也不能走明文 HTTP（MCP）');

  // 升级前共享 Agent 密钥没有 binding：保留回环兼容路径，单独验证不受 remote 规则影响。
  const legacyKey = await f.app.inject({
    method: 'POST', url: '/api/agents/agent-worker/worker-key',
    headers: { ...f.headers, 'x-daex-token': dashboardToken, 'x-daex-team': 'team-a' }, payload: {},
  });
  assert.equal(legacyKey.statusCode, 200, legacyKey.body);
  const legacyToken = (legacyKey.json() as { token: string }).token;
  const legacyRest = await callRest(legacyToken, loopHost, '127.0.0.1');
  assert.equal(legacyRest.statusCode, 200, `旧共享密钥仍可在回环明文入口使用：${legacyRest.body}`);
  assert.equal((await callMcp(legacyToken, loopHost, '127.0.0.1')).statusCode, 200,
    '旧共享密钥的 MCP 回环兼容路径不受 remote 规则影响');

  f.handle.sqlite.prepare('UPDATE mcp_worker_credentials SET expires_at = ? WHERE connection_id = ?')
    .run('2020-01-01T00:00:00.000Z', local.id);
  const expiredRest = await callRest(local.token, loopHost, '127.0.0.1');
  assert.equal(expiredRest.statusCode, 401, '到期桥接凭据必须被 Worker REST 拒绝');
  const expiredMcp = await callMcp(local.token, loopHost, '127.0.0.1');
  assert.equal(expiredMcp.statusCode, 401, '到期桥接凭据必须被 Worker MCP 拒绝');
});

test('TAN-11025 返修：同一实例按绑定类型同时生成回环与公网配置', async (t) => {
  const f = await fixture(t);
  f.env['DAEX_MCP_PUBLIC_ORIGIN'] = 'https://mcp.example.com';
  const create = (name: string, platformId: 'codex' | 'coze', binding: 'local' | 'remote') => f.app.inject({
    method: 'POST', url: '/api/mcp/connections', headers: f.headers,
    payload: {
      name, platformId, binding, scopes: ['read'], teamIds: ['team-a'],
      ...(platformId === 'coze' ? { agentId: 'agent-worker' } : {}),
    },
  });
  const responses = [
    await create('本机原生', 'codex', 'local'),
    await create('远程原生', 'codex', 'remote'),
    await create('本机桥接', 'coze', 'local'),
    await create('远程桥接', 'coze', 'remote'),
  ];
  for (const response of responses) assert.equal(response.statusCode, 201, response.body);
  const issued = responses.map((response) => response.json() as {
    credential: { expiresAt?: string };
    connection: {
      endpoint: string; binding: string; native: { endpoint: string }; bridge: { endpoint: string };
    };
  });
  const localNative = issued[0]!;
  const remoteNative = issued[1]!;
  const localBridge = issued[2]!;
  const remoteBridge = issued[3]!;
  const loopback = `http://127.0.0.1:${f.port}`;
  const publicOrigin = 'https://mcp.example.com';
  for (const config of [localNative.connection, localBridge.connection]) {
    assert.equal(config.binding, 'local');
    assert.equal(config.native.endpoint, `${loopback}/api/mcp`);
    assert.equal(config.bridge.endpoint, `${loopback}/api/agent-worker/mcp`);
    assert.equal(config.endpoint.startsWith(loopback), true, '本机绑定不能拿到公网地址');
  }
  for (const config of [remoteNative.connection, remoteBridge.connection]) {
    assert.equal(config.binding, 'remote');
    assert.equal(config.native.endpoint, `${publicOrigin}/api/mcp`);
    assert.equal(config.bridge.endpoint, `${publicOrigin}/api/agent-worker/mcp`);
    assert.match(config.endpoint, /^https:/, '远程绑定必须用 HTTPS 公网地址');
  }
  for (const issue of [localNative, remoteNative, localBridge, remoteBridge]) {
    assert.ok(issue.credential.expiresAt && Date.parse(issue.credential.expiresAt) > Date.now(),
      '两种绑定都必须保留凭据有效期');
  }

  // 同一实例仍拒绝把明文 HTTP 公网地址用于 remote 绑定。
  f.env['DAEX_MCP_PUBLIC_ORIGIN'] = loopback;
  const rejected = await create('错误远程', 'codex', 'remote');
  assert.ok(rejected.statusCode >= 400, '远程绑定不能签发 HTTP 公网端点');
  f.env['DAEX_MCP_PUBLIC_ORIGIN'] = publicOrigin;
});
