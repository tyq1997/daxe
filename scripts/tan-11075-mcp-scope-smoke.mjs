/**
 * TAN-11075：MCP scope / 权限 / 工具验收的可复现证据脚本。
 *
 * 启动真实 Daxe 服务 + 临时 SQLite，用官方 MCP SDK 客户端对
 * /api/mcp 与 /api/agent-worker/mcp 发起真实 tools/call；不 mock 门禁。
 * 输出仅含脱敏摘要（无令牌、无密钥），临时库退出后删除。
 *
 * 运行：node scripts/tan-11075-mcp-scope-smoke.mjs
 */
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { buildApp } from '../apps/server/src/app.ts';
import { closeDatabase, openDatabase } from '../apps/server/src/db/client.ts';
import { migrateDatabase } from '../apps/server/src/db/migrate.ts';
import { AuthService } from '../apps/server/src/modules/auth/service.ts';
import { seedDatabase } from '../apps/server/src/scripts/seed.ts';
import { listMcpAudit } from '../apps/server/src/modules/mcp-auth/audit.ts';

const SECRET = 'tan-11075-smoke-secret-0123456789';
const DASHBOARD = 'tan-11075-smoke-dashboard-token';
const PASSWORD = 'tan-11075-smoke-password-123';
const TEAM_A = 'team-daex';
const TEAM_B = 'team-e02-smoke-b';
const PROJECT_A = 'project-m0';
const PROJECT_B = 'project-e02-smoke-b';
const AGENT_A = 'agent-e02-smoke-a';
const AGENT_B = 'agent-e02-smoke-b';

const dir = mkdtempSync(join(tmpdir(), 'daex-e02-smoke-'));
const dbPath = join(dir, 'daex.db');
const handle = openDatabase(dbPath);
migrateDatabase(handle);
seedDatabase(handle);
const now = new Date().toISOString();
handle.sqlite.prepare(
  'INSERT OR IGNORE INTO project_teams (project_id, team_id, is_primary, created_at) VALUES (?, ?, 1, ?)',
).run(PROJECT_A, TEAM_A, now);
handle.sqlite.prepare(
  'INSERT OR IGNORE INTO teams (id, name, key, created_at, updated_at, version) VALUES (?, ?, ?, ?, ?, 1)',
).run(TEAM_B, 'E02 Smoke B', 'E2S', now, now);
handle.sqlite.prepare(
  `INSERT INTO projects (id, name, slug, state, created_at, updated_at, version)
   VALUES (?, ?, ?, 'planned', ?, ?, 1)`,
).run(PROJECT_B, 'E02 Smoke B', PROJECT_B, now, now);
handle.sqlite.prepare(
  'INSERT INTO project_teams (project_id, team_id, is_primary, created_at) VALUES (?, ?, 1, ?)',
).run(PROJECT_B, TEAM_B, now);
handle.sqlite.prepare(
  `INSERT INTO issues (id, identifier, title, state, priority, creator_type, creator_id, team_id, project_id,
    created_at, updated_at, version) VALUES (?, ?, ?, 'todo', 'medium', 'user', 'user-e02', ?, ?, ?, ?, 1)`,
).run('issue-e02-smoke-b', 'E2S-1', 'E02 跨团队事项', TEAM_B, PROJECT_B, now, now);
for (const [id, labels] of [[AGENT_A, '["bug"]'], [AGENT_B, '[]']]) {
  handle.sqlite.prepare(
    `INSERT INTO agents (id, name, adapter_type, team_id, command, auto_process_mode, auto_process_labels,
      created_at, updated_at, version) VALUES (?, ?, 'external', ?, NULL, 'labeled', ?, ?, ?, 1)`,
  ).run(id, `E02 Worker ${id}`, TEAM_A, labels, now, now);
}

const auth = new AuthService(handle, { secret: SECRET });
const app = buildApp({
  dbHandle: handle,
  auth: { secret: SECRET },
  env: {
    NODE_ENV: 'test', LOG_LEVEL: 'silent', AUTH_TOKEN: DASHBOARD, DAEX_DB_PATH: dbPath,
    DAEX_ENABLE_LOCAL_MCP: '1', DAEX_RATE_LIMIT: 'off', DAEX_MCP_REMOTE_ENABLED: '1',
    DAEX_CYCLE_LOOP: '0',
  },
});
const origin = await app.listen({ host: '127.0.0.1', port: 0 });
const clients = [];
const evidence = {
  generatedAt: new Date().toISOString(),
  runtime: { node: process.version, sdk: '@modelcontextprotocol/sdk 1.32.2', transport: 'Streamable HTTP' },
  endpoints: ['/api/mcp', '/api/agent-worker/mcp'],
  capabilities: {},
  isolation: {},
  agentWorker: {},
  lifecycle: {},
  personalMode: {},
  audit: {},
  result: 'RUNNING',
};

async function createUser(email, name, teamIds) {
  await auth.syncCentralIdentity({ email, password: PASSWORD, name, emailVerified: true });
  const login = await auth.login({ email, password: PASSWORD });
  for (const teamId of teamIds) {
    handle.sqlite.prepare(
      'INSERT INTO memberships (team_id, user_id, role, created_at, updated_at) VALUES (?, ?, ?, ?, ?)',
    ).run(teamId, login.user.id, 'owner', now, now);
  }
  return login.tokens.accessToken;
}

async function api(method, url, body, token) {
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
}

async function issueCredential(token, body) {
  const result = await api('POST', '/api/mcp/credentials', {
    binding: 'local', ttlSeconds: 600, ...body,
  }, token);
  assert.equal(result.status, 201, JSON.stringify(result.body));
  return result.body;
}

async function connect(token, endpoint = `${origin}/api/mcp`) {
  const client = new Client({ name: 'tan-11075-smoke', version: '1.0.0' });
  clients.push(client);
  await client.connect(new StreamableHTTPClientTransport(new URL(endpoint), {
    requestInit: { headers: { authorization: `Bearer ${token}` } },
  }), { timeout: 5000 });
  return client;
}

async function call(client, name, args) {
  const response = await client.callTool({ name, arguments: args });
  const text = Array.isArray(response.content)
    ? response.content.map((item) => (item.type === 'text' ? item.text : '')).join('\n')
    : '';
  return { allowed: !response.isError, text, preview: text.slice(0, 400) };
}

function codeOf(result) {
  try { return JSON.parse(result.text)?.code ?? null; } catch { return null; }
}

try {
  const owner = await createUser('e02-smoke-owner@example.test', 'E02 Smoke Owner', [TEAM_A]);
  const personal = await createUser('e02-smoke-personal@example.test', 'E02 Smoke Personal', []);

  const fine = await issueCredential(owner, {
    name: 'e02-fine', teamIds: [TEAM_A],
    scopes: ['issue:read', 'issue:create', 'issue:update', 'issue:archive', 'issue:approve'],
  });
  const fineClient = await connect(fine.token);
  const created = await call(fineClient, 'create_issue', {
    teamId: TEAM_A, title: 'TAN-11075 smoke 建单', projectId: PROJECT_A, state: 'todo',
  });
  assert.equal(created.allowed, true, created.text);
  const createdIssue = JSON.parse(created.text);
  const updated = await call(fineClient, 'update_issue', {
    id: createdIssue.id, teamId: TEAM_A, version: createdIssue.version, title: 'TAN-11075 smoke 更新',
  });
  assert.equal(updated.allowed, true, updated.text);
  const archived = await call(fineClient, 'archive_issue', { id: createdIssue.id, teamId: TEAM_A });
  assert.equal(archived.allowed, true, archived.text);
  const restored = await call(fineClient, 'restore_issue', { id: createdIssue.id, teamId: TEAM_A });
  assert.equal(restored.allowed, true, restored.text);
  const approved = await call(fineClient, 'approve_issue', {
    id: createdIssue.id, teamId: TEAM_A, decision: 'approved',
  });
  assert.equal(approved.allowed, true, approved.text);
  const claimDenied = await call(fineClient, 'claim_issue', {});
  assert.equal(claimDenied.allowed, false);
  evidence.capabilities = {
    scopes: fine.credential.scopes,
    read: (await call(fineClient, 'search_issues', { teamId: TEAM_A, limit: 1 })).allowed,
    create: created.allowed,
    update: updated.allowed,
    archive: archived.allowed,
    claim: { allowed: claimDenied.allowed, code: codeOf(claimDenied) },
    approve: { allowed: approved.allowed, state: JSON.parse(approved.text).state },
  };

  const projectScoped = await issueCredential(owner, {
    name: 'e02-project', teamIds: [TEAM_A], projectIds: [PROJECT_A], agentIds: [AGENT_A], scopes: ['read', 'write'],
  });
  const scopedClient = await connect(projectScoped.token);
  const outsideProject = await call(scopedClient, 'get_issue', { id: 'issue-e02-smoke-b' });
  const crossTeam = await call(scopedClient, 'get_workspace_info', { teamId: TEAM_B });
  const otherExecutor = await call(scopedClient, 'create_issue', {
    teamId: TEAM_A, title: 'smoke 跨执行器', projectId: PROJECT_A,
    assigneeType: 'agent', assigneeId: AGENT_B,
  });
  evidence.isolation = {
    project: { allowed: outsideProject.allowed, code: codeOf(outsideProject) },
    crossTeam: { allowed: crossTeam.allowed, code: codeOf(crossTeam) },
    executor: { allowed: otherExecutor.allowed, code: codeOf(otherExecutor) },
    selectors: projectScoped.credential.scopes.filter((scope) => scope.includes(':')),
  };
  assert.equal(evidence.isolation.project.allowed, false);
  assert.equal(evidence.isolation.crossTeam.allowed, false);
  assert.equal(evidence.isolation.executor.allowed, false);

  const claimable = await call(fineClient, 'create_issue', {
    teamId: TEAM_A, title: 'TAN-11075 smoke Worker 认领', state: 'todo', labelIds: ['label-bug'],
  });
  assert.equal(claimable.allowed, true, claimable.text);

  const allowedBridge = await api('POST', '/api/mcp/connections', {
    name: 'e02-smoke-claim', platformId: 'workbuddy', mode: 'bridge', agentId: AGENT_A,
    scopes: ['issue:claim'], teamIds: [TEAM_A], binding: 'local', ttlSeconds: 600,
  }, owner);
  assert.equal(allowedBridge.status, 201, JSON.stringify(allowedBridge.body));
  const worker = await connect(allowedBridge.body.token, `${origin}/api/agent-worker/mcp`);
  const claim = await call(worker, 'claim_issue', {});
  assert.equal(claim.allowed, true, claim.text);
  const claimed = JSON.parse(claim.text).task;
  const deniedBridge = await api('POST', '/api/mcp/connections', {
    name: 'e02-smoke-readonly', platformId: 'workbuddy', mode: 'bridge', agentId: AGENT_B,
    scopes: ['read'], teamIds: [TEAM_A], binding: 'local', ttlSeconds: 600,
  }, owner);
  assert.equal(deniedBridge.status, 201, JSON.stringify(deniedBridge.body));
  const deniedWorker = await connect(deniedBridge.body.token, `${origin}/api/agent-worker/mcp`);
  const deniedClaim = await call(deniedWorker, 'claim_issue', {});
  assert.equal(deniedClaim.allowed, false);
  evidence.agentWorker = {
    endpoint: '/api/agent-worker/mcp',
    claimAllowed: { allowed: claim.allowed, identifier: claimed?.issue?.identifier ?? null, hasRunId: Boolean(claimed?.runId) },
    claimDenied: { allowed: deniedClaim.allowed, reason: deniedClaim.text.slice(0, 80) },
  };

  const rotation = await issueCredential(owner, {
    name: 'e02-lifecycle', scopes: ['read'], teamIds: [TEAM_A],
  });
  const rotated = await api('POST', `/api/mcp/credentials/${rotation.credential.id}/rotate`, { ttlSeconds: 600 }, owner);
  assert.equal(rotated.status, 200, JSON.stringify(rotated.body));
  const oldToken = await api('POST', '/api/mcp', {
    jsonrpc: '2.0', id: 1, method: 'tools/list', params: {},
  }, rotation.token);
  const revoked = await api('DELETE', `/api/mcp/credentials/${rotation.credential.id}`, undefined, owner);
  assert.equal(revoked.status, 204);
  const newTokenAfterRevoke = await api('POST', '/api/mcp', {
    jsonrpc: '2.0', id: 1, method: 'tools/list', params: {},
  }, rotated.body.token);
  evidence.lifecycle = {
    rotate: { oldTokenStatus: oldToken.status },
    revoke: { newTokenStatus: newTokenAfterRevoke.status },
  };
  assert.equal(oldToken.status, 401);
  assert.equal(newTokenAfterRevoke.status, 401);

  const personalCredential = await issueCredential(personal, {
    name: 'e02-personal', scopes: ['read'], personal: true,
  });
  const personalClient = await connect(personalCredential.token);
  const personalSummary = await call(personalClient, 'get_workspace_info', {});
  const personalDenied = await call(personalClient, 'search_issues', {});
  evidence.personalMode = {
    summary: { allowed: personalSummary.allowed },
    teamTool: { allowed: personalDenied.allowed, code: codeOf(personalDenied) },
  };
  assert.equal(personalSummary.allowed, true);
  assert.equal(personalDenied.allowed, false);

  const audits = listMcpAudit(handle, { limit: 300 });
  evidence.audit = {
    total: audits.length,
    allowed: audits.filter((entry) => entry.outcome === 'allowed').length,
    denied: audits.filter((entry) => entry.outcome === 'denied').length,
    approve: audits.filter((entry) => entry.tool === 'approve_issue').map((entry) => entry.outcome),
    claimDenied: audits.filter((entry) => entry.tool === 'claim_issue' && entry.outcome === 'denied').length,
    personalTagged: audits.filter((entry) => entry.detail?.['mode'] === 'personal').length,
  };
  assert.ok(evidence.audit.allowed > 0 && evidence.audit.denied > 0);
  assert.ok(evidence.audit.approve.includes('allowed'));
  assert.ok(evidence.audit.claimDenied > 0);
  evidence.result = 'PASS';
  console.log(JSON.stringify(evidence, null, 2));
} finally {
  for (const client of clients) await client.close().catch(() => undefined);
  await app.close();
  closeDatabase(handle);
  rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
}
