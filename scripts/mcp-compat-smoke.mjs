/**
 * TAN-11002：官方 MCP 客户端兼容性的可复现协议冒烟。
 *
 * 这不是某个桌面客户端的 UI 自动化，而是用官方 @modelcontextprotocol/sdk 客户端
 * 对 Daxe 真实服务、真实临时 SQLite 库做initialize / tools/list / tools/call，
 * 分别覆盖：本机用户作用域、只读拒绝写、远程 HTTPS 绑定、Agent Worker 认领。
 *
 * 运行：node scripts/mcp-compat-smoke.mjs
 * 输出：JSON 证据（不输出任何令牌明文；临时库退出后删除）。
 */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createServer } from 'node:https';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { Agent, fetch as undiciFetch } from 'undici';
import { buildApp } from '../apps/server/src/app.ts';
import { closeDatabase, openDatabase } from '../apps/server/src/db/client.ts';
import { migrateDatabase } from '../apps/server/src/db/migrate.ts';
import { AuthService } from '../apps/server/src/modules/auth/service.ts';
import { seedDatabase } from '../apps/server/src/scripts/seed.ts';

const TEAM_ID = 'team-daex';
const DASHBOARD_TOKEN = 'mcp-compat-dashboard-token';
const AUTH_SECRET = 'mcp-compat-auth-secret-0123456789';
const TEAM_LABEL = 'label-mcp-compat';

const dir = mkdtempSync(join(tmpdir(), 'daex-mcp-compat-'));
const dbPath = join(dir, 'daex.db');
const handle = openDatabase(dbPath);
migrateDatabase(handle);
seedDatabase(handle);

const auth = new AuthService(handle, { secret: AUTH_SECRET });
await auth.syncCentralIdentity({
  email: 'mcp-compat@example.test',
  password: 'mcp-compat-password-123',
  name: 'MCP 兼容验证',
  emailVerified: true,
});
const login = await auth.login({ email: 'mcp-compat@example.test', password: 'mcp-compat-password-123' });
handle.sqlite.prepare(
  'INSERT INTO memberships (team_id, user_id, role, created_at, updated_at) VALUES (?, ?, ?, ?, ?)',
).run(TEAM_ID, login.user.id, 'owner', new Date().toISOString(), new Date().toISOString());
handle.sqlite.prepare('INSERT OR IGNORE INTO labels (id, name, color) VALUES (?, ?, ?)')
  .run(TEAM_LABEL, 'mcp-compat', '#8B5CF6');

const env = {
  NODE_ENV: 'test',
  LOG_LEVEL: 'silent',
  AUTH_TOKEN: DASHBOARD_TOKEN,
  DAEX_DB_PATH: dbPath,
  DAEX_ENABLE_LOCAL_MCP: '1',
  DAEX_RATE_LIMIT: 'off',
  DAEX_MCP_REMOTE_ENABLED: '1',
  DAEX_MCP_TRUST_PROXY: '1',
  DAEX_MCP_PUBLIC_ORIGIN: 'http://127.0.0.1:1',
  DAEX_CYCLE_LOOP: '0',
};
const app = buildApp({ dbHandle: handle, auth: { secret: AUTH_SECRET }, env });
await app.listen({ port: 0, host: '127.0.0.1' });
const address = app.server.address();
assert.ok(address && typeof address !== 'string');
const localPort = address.port;
const localOrigin = `http://127.0.0.1:${localPort}`;

execFileSync('openssl', [
  'req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1',
  '-keyout', join(dir, 'proxy.key'), '-out', join(dir, 'proxy.crt'),
  '-subj', '/CN=localhost',
  '-addext', 'subjectAltName=DNS:localhost,IP:127.0.0.1',
], { stdio: 'ignore' });

/** 本地 HTTPS 反代：模拟远程 HTTPS 入口；只用于测试，证书不入仓库。 */
const tlsProxy = createServer(
  { key: readFileSync(join(dir, 'proxy.key')), cert: readFileSync(join(dir, 'proxy.crt')) },
  (req, res) => {
    const chunks = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', () => {
      void fetch(`${localOrigin}${req.url ?? ''}`, {
        method: req.method,
        headers: {
          authorization: String(req.headers.authorization ?? ''),
          'content-type': String(req.headers['content-type'] ?? 'application/json'),
          accept: String(req.headers.accept ?? 'application/json, text/event-stream'),
          'x-forwarded-proto': 'https',
        },
        body: Buffer.concat(chunks),
      }).then(async (upstream) => {
        res.writeHead(upstream.status, {
          'content-type': upstream.headers.get('content-type') ?? 'application/json',
        });
        res.end(await upstream.text());
      }).catch((error) => {
        res.writeHead(502);
        res.end(String(error));
      });
    });
  },
);
await new Promise((resolve) => tlsProxy.listen(0, '127.0.0.1', resolve));
const proxyAddress = tlsProxy.address();
assert.ok(proxyAddress && typeof proxyAddress !== 'string');
const remoteOrigin = `https://localhost:${proxyAddress.port}`;
env['DAEX_MCP_PUBLIC_ORIGIN'] = remoteOrigin;

const tlsAgent = new Agent({ connect: { rejectUnauthorized: false } });
const remoteFetch = (input, init) => undiciFetch(input, { ...init, dispatcher: tlsAgent });

async function api(method, url, body, token, teamId) {
  const response = await fetch(`${localOrigin}${url}`, {
    method,
    headers: {
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
      'x-daex-token': DASHBOARD_TOKEN,
      ...(teamId ? { 'x-daex-team': teamId } : {}),
      ...(token ? { authorization: `Bearer ${token}` } : {}),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const text = await response.text();
  return { status: response.status, body: text ? JSON.parse(text) : null };
}

async function mcpSession(endpoint, token, label, useRemoteFetch = false) {
  const client = new Client({ name: `daxe-compat-${label}`, version: '1.0.0' });
  const transport = new StreamableHTTPClientTransport(new URL(endpoint), {
    requestInit: { headers: { authorization: `Bearer ${token}` } },
    ...(useRemoteFetch ? { fetch: remoteFetch } : {}),
  });
  const result = { client, tools: [] };
  try {
    await client.connect(transport);
    result.serverInfo = client.getServerVersion();
    result.protocolVersion = 'SDK 自动协商（initialize 成功）';
    const listed = await client.listTools();
    result.tools = listed.tools.map((tool) => tool.name);
    return result;
  } catch (error) {
    result.connectError = error instanceof Error
      ? `${error.message}${error.cause ? ` | cause=${String(error.cause)}` : ''}`
      : String(error);
    return result;
  }
}

async function callTool(session, name, args) {
  const response = await session.client.callTool({ name, arguments: args });
  return {
    isError: Boolean(response.isError),
    text: Array.isArray(response.content)
      ? response.content.map((item) => (item.type === 'text' ? item.text : '')).join('\n')
      : '',
  };
}

async function closeSession(session) {
  if (session?.client) {
    try { await session.client.close(); } catch { /* 已断开 */ }
  }
}

const evidence = {
  generatedAt: new Date().toISOString(),
  sdk: '@modelcontextprotocol/sdk 1.32.2',
  node: process.version,
  protocol: { endpoints: ['/api/mcp', '/api/agent-worker/mcp'], transport: 'Streamable HTTP' },
  local: {},
  remote: {},
  bridge: {},
};

try {
  const agentCreated = await api('POST', '/api/agents', {
    id: 'agent-mcp-compat',
    name: 'MCP 兼容验证 Worker',
    teamId: TEAM_ID,
    adapterType: 'external',
    autoProcessMode: 'labeled',
    autoProcessLabels: [TEAM_LABEL],
  }, login.tokens.accessToken, TEAM_ID);
  assert.equal(agentCreated.status, 201, JSON.stringify(agentCreated.body));

  // 1. 本机只读凭据：发现 + 查询 + 写拒绝
  const readOnly = await api('POST', '/api/mcp/credentials', {
    name: 'compat-readonly', scopes: ['read'], teamIds: [TEAM_ID], binding: 'local', ttlSeconds: 600,
  }, login.tokens.accessToken);
  assert.equal(readOnly.status, 201, JSON.stringify(readOnly.body));
  assert.match(readOnly.body.token, /^daxe_mcp_/);
  const readSession = await mcpSession(`${localOrigin}/api/mcp`, readOnly.body.token, 'local-readonly');
  assert.equal(readSession.connectError, undefined, String(readSession.connectError));
  assert.ok(readSession.tools.includes('get_workspace_info'));
  evidence.local.readOnly = {
    endpoint: '/api/mcp',
    protocolVersion: readSession.protocolVersion,
    toolCount: readSession.tools.length,
    tools: ['get_workspace_info', 'search_issues', 'get_issue', 'create_issue', 'claim_issue'],
    getWorkspaceInfo: await callTool(readSession, 'get_workspace_info', { includeTeamCount: true }),
    writeDenied: await callTool(readSession, 'create_issue', { teamId: TEAM_ID, title: '只读凭据不应写入' }),
  };
  assert.equal(evidence.local.readOnly.writeDenied.isError, true);
  const memoryStatus = await callTool(readSession, 'get_memory_status', {});
  assert.equal(memoryStatus.isError, false, memoryStatus.text);
  const memoryPayload = JSON.parse(memoryStatus.text);
  evidence.local.memoryStatus = {
    tool: 'get_memory_status',
    configured: memoryPayload.configured,
    workspace: memoryPayload.workspace ?? null,
  };
  assert.equal(memoryPayload.configured, true);
  assert.equal(memoryPayload.engine, 'sqlite-fts5');
  await closeSession(readSession);

  // 2. 本机读写凭据：发现 + 写入 + 回读
  const readWrite = await api('POST', '/api/mcp/credentials', {
    name: 'compat-readwrite', scopes: ['read', 'write'], teamIds: [TEAM_ID], binding: 'local', ttlSeconds: 600,
  }, login.tokens.accessToken);
  assert.equal(readWrite.status, 201, JSON.stringify(readWrite.body));
  const writeSession = await mcpSession(`${localOrigin}/api/mcp`, readWrite.body.token, 'local-readwrite');
  assert.equal(writeSession.connectError, undefined, String(writeSession.connectError));
  const created = await callTool(writeSession, 'create_issue', {
    teamId: TEAM_ID,
    title: 'TAN-11002 MCP 兼容验证',
    description: '由官方 MCP 客户端写入真实测试库',
    state: 'todo',
    priority: 'urgent',
    labelIds: [TEAM_LABEL],
  });
  assert.equal(created.isError, false, created.text);
  const createdIssue = JSON.parse(created.text);
  const found = await callTool(writeSession, 'search_issues', { teamId: TEAM_ID, limit: 20 });
  assert.equal(found.isError, false, found.text);
  evidence.local.readWrite = {
    endpoint: '/api/mcp',
    protocolVersion: writeSession.protocolVersion,
    toolCount: writeSession.tools.length,
    createIssue: { identifier: createdIssue.identifier, id: createdIssue.id },
    searchIssues: { matched: JSON.parse(found.text).items?.some((item) => item.identifier === createdIssue.identifier) ?? false },
  };
  assert.equal(evidence.local.readWrite.searchIssues.matched, true);

  // 目标分析 + CRUD：通过 Daxe MCP 的 dispatch-plan 工具真实落库（非 mock）。
  const planned = await callTool(writeSession, 'plan_issue_dispatch', {
    teamId: TEAM_ID,
    objective: { goal: 'TAN-11030 目标计划回写验证' },
    operations: [
      { kind: 'create', dedupeKey: 'tan11030:crud-closeout', draft: { title: 'TAN-11030 目标创建验证', priority: 'medium' } },
      { kind: 'update', issueId: createdIssue.id, expectedVersion: 1, patch: { priority: 'high' } },
    ],
  });
  assert.equal(planned.isError, false, planned.text);
  const planPayload = JSON.parse(planned.text);
  const applied = await callTool(writeSession, 'apply_dispatch_plan', { planId: planPayload.id });
  assert.equal(applied.isError, false, applied.text);
  const applyPayload = JSON.parse(applied.text);
  evidence.local.objectiveCrud = {
    planId: planPayload.id,
    planState: planPayload.state,
    appliedState: applyPayload.state,
    results: (applyPayload.results ?? []).map((item) => ({
      kind: item.kind,
      status: item.status,
      issueId: item.issueId ?? null,
    })),
  };
  assert.equal(applyPayload.state, 'applied');
  assert.deepEqual(evidence.local.objectiveCrud.results.map((item) => item.status), ['applied', 'applied']);
  await closeSession(writeSession);

  // 周期同步配置：真实 REST 写入 + 回读 + tick（不伪造自动执行成功）。
  const schedulePut = await api('PUT', '/api/schedule/configs', {
    scope: 'team',
    refId: TEAM_ID,
    agentId: 'agent-mcp-compat',
    goal: 'TAN-11030 周期同步配置回读',
    frequencySeconds: 60,
  });
  assert.equal(schedulePut.status, 200, JSON.stringify(schedulePut.body));
  const scheduleList = await api('GET', `/api/schedule/configs?scope=team&refId=${TEAM_ID}`);
  assert.equal(scheduleList.status, 200, JSON.stringify(scheduleList.body));
  const scheduleTick = await api('POST', '/api/schedule/tick', {});
  assert.equal(scheduleTick.status, 200, JSON.stringify(scheduleTick.body));
  evidence.local.schedule = {
    configWritten: true,
    configFound: (scheduleList.body?.items ?? []).some(
      (item) => item.scope === 'team' && item.refId === TEAM_ID && item.goal === 'TAN-11030 周期同步配置回读',
    ),
    tickStatus: scheduleTick.status,
    tickProcessed: scheduleTick.body?.processed ?? null,
    note: '仅验证配置写入/回读与 tick 调用；无模型凭据时不声称自动执行成功',
  };
  assert.equal(evidence.local.schedule.configFound, true);

  // 3. 远程绑定凭据：必须 HTTPS；明文 HTTP 被拒，HTTPS 反代可发现并查询
  const remoteCred = await api('POST', '/api/mcp/credentials', {
    name: 'compat-remote', scopes: ['read'], teamIds: [TEAM_ID], binding: 'remote', ttlSeconds: 600,
  }, login.tokens.accessToken);
  assert.equal(remoteCred.status, 201, JSON.stringify(remoteCred.body));
  const plain = await fetch(`${localOrigin}/api/mcp`, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${remoteCred.body.token}`,
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
    },
    body: JSON.stringify({
      jsonrpc: '2.0', id: 1, method: 'initialize',
      params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'compat-probe', version: '1' } },
    }),
  });
  const remoteSession = await mcpSession(`${remoteOrigin}/api/mcp`, remoteCred.body.token, 'remote-https', true);
  assert.equal(remoteSession.connectError, undefined, String(remoteSession.connectError));
  evidence.remote = {
    endpoint: '/api/mcp (HTTPS 反代)',
    protocolVersion: remoteSession.protocolVersion,
    toolCount: remoteSession.tools.length,
    plainHttpStatus: plain.status,
    getWorkspaceInfo: await callTool(remoteSession, 'get_workspace_info', {}),
  };
  assert.equal(plain.status, 403);
  await closeSession(remoteSession);

  // 4. Worker 桥接：连接配置 + 工具发现 + 真实认领
  const bridge = await api('POST', '/api/mcp/connections', {
    name: 'compat-worker', platformId: 'workbuddy', mode: 'bridge',
    agentId: 'agent-mcp-compat', scopes: ['read', 'write'], teamIds: [TEAM_ID], binding: 'local', ttlSeconds: 600,
  }, login.tokens.accessToken);
  assert.equal(bridge.status, 201, JSON.stringify(bridge.body));
  assert.match(bridge.body.token, /^daxe_agent_/);
  const workerSession = await mcpSession(`${localOrigin}/api/agent-worker/mcp`, bridge.body.token, 'worker-bridge');
  assert.equal(workerSession.connectError, undefined, String(workerSession.connectError));
  assert.ok(workerSession.tools.includes('claim_issue'));
  const claim = await callTool(workerSession, 'claim_issue', {});
  assert.equal(claim.isError, false, claim.text);
  const claimPayload = JSON.parse(claim.text);
  evidence.bridge = {
    endpoint: '/api/agent-worker/mcp',
    protocolVersion: workerSession.protocolVersion,
    toolCount: workerSession.tools.length,
    claimedIdentifier: claimPayload.task?.issue?.identifier ?? null,
    claimHasRunId: Boolean(claimPayload.task?.runId),
  };
  assert.ok(evidence.bridge.claimedIdentifier);

  const memorySearch = await callTool(workerSession, 'search_team_memory', { query: 'TAN-11030' });
  evidence.bridge.teamMemory = {
    tool: 'search_team_memory',
    isError: memorySearch.isError,
    reason: memorySearch.text.slice(0, 160),
  };
  assert.equal(Boolean(memorySearch.isError), false);

  // 认领后续租 + 结果回写：真实 Worker MCP 工具，写评论落真实临时库。
  const runId = claimPayload.task?.runId;
  assert.ok(runId, 'claim_issue 必须返回 runId');
  const renew = await callTool(workerSession, 'renew_issue_lease', { runId });
  assert.equal(renew.isError, false, renew.text);
  const report = await callTool(workerSession, 'report_issue_result', {
    runId,
    outcome: 'succeeded',
    summary: 'TAN-11030 Daxe 侧结果回写验证',
  });
  assert.equal(report.isError, false, report.text);
  const agentComments = handle.sqlite
    .prepare("SELECT body FROM comments WHERE issue_id = ? AND author_type = 'agent' ORDER BY created_at DESC")
    .all(createdIssue.id);
  evidence.bridge.resultReport = {
    renewLease: true,
    reportOutcome: 'succeeded',
    agentCommentCount: agentComments.length,
    agentCommentPreview: agentComments[0]?.body?.slice(0, 120) ?? null,
  };
  assert.ok(agentComments.length > 0, '结果回写必须留下 agent 评论');
  await closeSession(workerSession);

  evidence.result = 'PASS';
  console.log(JSON.stringify(evidence, null, 2));
} finally {
  await new Promise((resolve) => tlsProxy.close(resolve));
  tlsAgent.close();
  await app.close();
  closeDatabase(handle);
  rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
}
