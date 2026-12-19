import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { buildApp } from '../../app.ts';
import { closeDatabase, openDatabase } from '../../db/client.ts';
import { migrateDatabase } from '../../db/migrate.ts';
import { signToken } from '../auth/tokens.ts';
import { SecretVault } from '../secrets/vault.ts';
import type {
  OpenClawConnectRequest,
  OpenClawGatewayEvent,
  OpenClawGatewayTransport,
} from '@daex/adapters';

/** TAN-11065：全部用可注入 transport + 临时 SQLite + app.inject，不连接真实 Gateway。 */
const AUTH_SECRET = 'c10-test-secret-0123456789abcdef';
const STATIC_TOKEN = 'c10-static-token-placeholder';
const SECRET_MARKER = 'c10-placeholder-credential-never-returned';
const TEAM = 'team-c10';
const AGENT = 'agent-c10';
const USER = 'user-c10';
const VIEWER = 'user-c10-viewer';

type Role = 'owner' | 'admin' | 'member' | 'viewer';

interface FixtureOptions {
  role?: Role;
  label?: string;
  provider?: string;
  approved?: boolean;
  failHandshake?: boolean;
}

interface FakeTransport extends OpenClawGatewayTransport {
  connects: OpenClawConnectRequest[];
  events: OpenClawGatewayEvent[];
  handlers: Set<(event: OpenClawGatewayEvent) => void>;
  closed: boolean;
  emit(event: OpenClawGatewayEvent): void;
}

function fixture(t: TestContext, options: FixtureOptions = {}) {
  const role = options.role ?? 'admin';
  const label = options.label ?? `team:${TEAM}:gateway:c10`;
  const provider = options.provider ?? 'gateway';
  const approved = options.approved ?? true;
  const dir = mkdtempSync(join(tmpdir(), 'daex-c10-gateway-'));
  t.after(() => {
    try {
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    } catch {
      /* Windows 文件句柄延迟 */
    }
  });
  const dbPath = join(dir, 'c10.db');
  const masterKeyPath = join(dir, 'master.key');
  const handle = openDatabase(dbPath);
  migrateDatabase(handle);
  const now = new Date().toISOString();
  for (const id of [USER, VIEWER]) {
    handle.sqlite
      .prepare(`INSERT INTO users (id, email, name, password_hash, email_verified, created_at, updated_at)
                VALUES (?, ?, ?, 'unused', 1, ?, ?)`)
      .run(id, `${id}@example.test`, id, now, now);
  }
  const sessionId = `sess-${randomUUID()}`;
  const viewerSessionId = `sess-${randomUUID()}`;
  handle.sqlite
    .prepare(`INSERT INTO sessions (id, user_id, refresh_hash, created_at, last_seen_at, expires_at)
              VALUES (?, ?, ?, ?, ?, ?)`)
    .run(sessionId, USER, `refresh-${randomUUID()}`, now, now, new Date(Date.now() + 3_600_000).toISOString());
  handle.sqlite
    .prepare(`INSERT INTO sessions (id, user_id, refresh_hash, created_at, last_seen_at, expires_at)
              VALUES (?, ?, ?, ?, ?, ?)`)
    .run(viewerSessionId, VIEWER, `refresh-${randomUUID()}`, now, now, new Date(Date.now() + 3_600_000).toISOString());
  handle.sqlite
    .prepare(`INSERT INTO teams (id, name, key, created_at, updated_at, version) VALUES (?, ?, ?, ?, ?, 1)`)
    .run(TEAM, TEAM, 'C10', now, now);
  handle.sqlite
    .prepare(`INSERT INTO memberships (team_id, user_id, role, created_at, updated_at) VALUES (?, ?, ?, ?, ?)`)
    .run(TEAM, USER, role, now, now);
  handle.sqlite
    .prepare(`INSERT INTO memberships (team_id, user_id, role, created_at, updated_at) VALUES (?, ?, 'viewer', ?, ?)`)
    .run(TEAM, VIEWER, now, now);
  handle.sqlite
    .prepare(`INSERT INTO agents (id, name, adapter_type, platform_id, team_id, platform_config, created_at, updated_at, version)
              VALUES (?, ?, 'custom', 'openclaud', ?, ?, ?, ?, 1)`)
    .run(AGENT, AGENT, TEAM, JSON.stringify({
      mcp_server_name: 'daxe-legacy',
      mcp_mode: 'native',
      Authorization: 'Bearer placeholder-credential',
    }), now, now);
  // 与 buildApp 的懒初始化 vault 共用主密钥文件，避免读写到不同保险库。
  const vault = new SecretVault(handle, { masterKeyPath });
  const account = vault.create({ provider, label, secret: SECRET_MARKER });
  if (approved) {
    handle.sqlite
      .prepare(`INSERT INTO agent_connections
        (id, agent_id, platform_id, device_id, account_ref, cwd, session_key, state, created_at, updated_at, version)
        VALUES (?, ?, 'openclaw', 'device-approved', ?, '', 'same-session-name', 'new', ?, ?, 1)`)
      .run(`conn-approved-${randomUUID()}`, AGENT, account.id, now, now);
  }
  const runId = 'run-c10-writeback';
  handle.sqlite
    .prepare(`INSERT INTO runs (id, agent_id, issue_id, status, created_at, updated_at, version)
              VALUES (?, ?, NULL, 'queued', ?, ?, 1)`)
    .run(runId, AGENT, now, now);
  closeDatabase(handle);

  const transports: FakeTransport[] = [];
  const app = buildApp({
    env: {
      AUTH_TOKEN: STATIC_TOKEN,
      DAEX_AUTH_SECRET: AUTH_SECRET,
      DAEX_DB_PATH: dbPath,
      DAEX_MASTER_KEY_PATH: masterKeyPath,
      DAEX_RATE_LIMIT: 'off',
      LOG_LEVEL: 'silent',
    } as NodeJS.ProcessEnv,
    openclawGateway: {
      transportFactory: () => {
        const transport: FakeTransport = {
          connects: [],
          events: [],
          handlers: new Set(),
          closed: false,
          async connect(request) {
            this.connects.push(request);
            return {
              ...(options.failHandshake ? { ok: false as const } : {}),
              scopeKey: request.scopeKey,
              deviceId: request.deviceId,
              sessionKey: request.sessionKey,
              sessionId: `gw-${request.deviceId}`,
            };
          },
          async request(method, params) {
            if (method === 'events_poll') return { events: this.events };
            return { ok: true, method, params };
          },
          subscribe(handler) {
            this.handlers.add(handler);
            return () => this.handlers.delete(handler);
          },
          emit(event) {
            this.events.push(event);
            for (const handler of this.handlers) handler(event);
          },
          async close() {
            this.closed = true;
          },
        };
        transports.push(transport);
        return transport;
      },
    },
  });
  t.after(async () => {
    await app.close();
  });
  const token = signToken({ userId: USER, sessionId, type: 'access', ttlSeconds: 3600 }, AUTH_SECRET);
  const viewerToken = signToken(
    { userId: VIEWER, sessionId: viewerSessionId, type: 'access', ttlSeconds: 3600 },
    AUTH_SECRET,
  );
  return {
    app,
    transports,
    accountId: account.id,
    runId,
    headers: (extra: Record<string, string> = {}) => ({
      'x-daex-token': STATIC_TOKEN,
      authorization: `Bearer ${token}`,
      'x-daex-team': TEAM,
      ...extra,
    }),
    viewerHeaders: () => ({
      'x-daex-token': STATIC_TOKEN,
      authorization: `Bearer ${viewerToken}`,
      'x-daex-team': TEAM,
    }),
    dbPath,
  };
}

async function authorize(
  ctx: ReturnType<typeof fixture>,
  deviceId: string,
  scopes: string[] = ['read', 'write'],
  headers = ctx.headers(),
) {
  const response = await ctx.app.inject({
    method: 'POST',
    url: '/api/openclaw/gateway/sessions',
    headers,
    payload: {
      agentId: AGENT,
      credentialRef: ctx.accountId,
      deviceId,
      sessionKey: 'same-session-name',
      scopes,
    },
  });
  assert.equal(response.statusCode, 201, response.body);
  return response.json() as {
    id: string;
    connectionId: string;
    scopeKey: string;
    deviceId: string;
    state: string;
  };
}

test('C10 路由：授权成功，旧标识/旧配置迁移，响应不含凭据', async (t) => {
  const ctx = fixture(t);
  const first = await authorize(ctx, 'device-a');
  assert.match(first.scopeKey, /^oc-[0-9a-f]{32}$/);
  assert.equal(first.state, 'attached');
  assert.equal(JSON.stringify(first).includes(SECRET_MARKER), false);
  assert.equal(JSON.stringify(first).includes(ctx.accountId), false);

  const handle = openDatabase(ctx.dbPath);
  const row = handle.sqlite
    .prepare('SELECT platform_id AS platformId, platform_config AS config FROM agents WHERE id = ?')
    .get(AGENT) as { platformId: string; config: string };
  assert.equal(row.platformId, 'openclaw');
  const config = JSON.parse(row.config) as Record<string, unknown>;
  assert.equal(config['mcpServerName'], 'daxe-legacy');
  assert.equal(config['mcpMode'], 'native');
  assert.equal(config['Authorization'], undefined);
  closeDatabase(handle);
});

test('C10 路由：同一 key 不同设备不串会话、不串事件', async (t) => {
  const ctx = fixture(t);
  const a = await authorize(ctx, 'device-a', ['read']);
  const b = await authorize(ctx, 'device-b', ['read']);
  assert.notEqual(a.scopeKey, b.scopeKey);
  assert.notEqual(a.connectionId, b.connectionId);

  ctx.transports[0]!.emit({
    event: 'session.message',
    seq: 3,
    payload: { scopeKey: a.scopeKey, sessionKey: 'same-session-name', text: '仅设备 A' },
  });
  const eventsA = await ctx.app.inject({
    method: 'GET',
    url: `/api/openclaw/gateway/sessions/${a.id}/events`,
    headers: ctx.headers(),
  });
  assert.equal(eventsA.statusCode, 200, eventsA.body);
  assert.equal((eventsA.json() as { events: unknown[] }).events.length, 1);
  const eventsB = await ctx.app.inject({
    method: 'GET',
    url: `/api/openclaw/gateway/sessions/${b.id}/events`,
    headers: ctx.headers(),
  });
  assert.equal((eventsB.json() as { events: unknown[] }).events.length, 0);
});

test('C10 路由：工具 scope 与角色/授权取交集，角色降级后工具同步收窄', async (t) => {
  const ctx = fixture(t);
  const session = await authorize(ctx, 'device-read', ['read', 'write']);
  const before = await ctx.app.inject({
    method: 'GET',
    url: `/api/openclaw/gateway/sessions/${session.id}/tools`,
    headers: ctx.headers(),
  });
  assert.equal(before.statusCode, 200);
  const adminTools = before.json() as { mcp: string[]; honcho: { read: boolean; write: boolean } };
  assert.ok(adminTools.mcp.includes('save_team_memory'));
  assert.deepEqual(adminTools.honcho, { read: true, write: true });

  const handle = openDatabase(ctx.dbPath);
  handle.sqlite
    .prepare('UPDATE memberships SET role = ? WHERE team_id = ? AND user_id = ?')
    .run('viewer', TEAM, USER);
  closeDatabase(handle);
  const after = await ctx.app.inject({
    method: 'GET',
    url: `/api/openclaw/gateway/sessions/${session.id}/tools`,
    headers: ctx.headers(),
  });
  assert.equal(after.statusCode, 200, after.body);
  const viewerTools = after.json() as { mcp: string[]; honcho: { read: boolean; write: boolean } };
  assert.ok(viewerTools.mcp.includes('search_team_memory'));
  assert.ok(!viewerTools.mcp.includes('save_team_memory'));
  assert.deepEqual(viewerTools.honcho, { read: true, write: false });
});

test('C10 路由：授权时声明的 scope 超出角色上限直接被拒绝', async (t) => {
  const ctx = fixture(t, { role: 'viewer' });
  const denied = await ctx.app.inject({
    method: 'POST',
    url: '/api/openclaw/gateway/sessions',
    headers: ctx.headers(),
    payload: {
      agentId: AGENT, credentialRef: ctx.accountId, deviceId: 'device-viewer',
      sessionKey: 'same-session-name', scopes: ['write'],
    },
  });
  assert.equal(denied.statusCode, 403, denied.body);
});

test('C10 路由：事件结果回写按 runId 精确落库，重复轮询不重复入账', async (t) => {
  const ctx = fixture(t);
  const session = await authorize(ctx, 'device-a', ['read', 'write']);
  ctx.transports[0]!.emit({
    event: 'session.operation',
    seq: 9,
    payload: {
      scopeKey: session.scopeKey,
      sessionKey: 'same-session-name',
      runId: ctx.runId,
      status: 'ok',
      Authorization: 'Bearer placeholder-credential',
    },
  });
  const first = await ctx.app.inject({
    method: 'GET',
    url: `/api/openclaw/gateway/sessions/${session.id}/events`,
    headers: ctx.headers(),
  });
  assert.equal(first.statusCode, 200, first.body);
  assert.equal(((first.json() as { events: unknown[] }).events).length, 1);
  await ctx.app.inject({
    method: 'GET',
    url: `/api/openclaw/gateway/sessions/${session.id}/events`,
    headers: ctx.headers(),
  });
  const handle = openDatabase(ctx.dbPath);
  const rows = handle.sqlite
    .prepare('SELECT kind, run_id AS runId, detail FROM agent_connection_events WHERE connection_id = ? AND run_id = ?')
    .all(session.connectionId, ctx.runId) as Array<{ kind: string; runId: string; detail: string }>;
  assert.equal(rows.length, 1, '重复事件不应重复回写');
  assert.equal(rows[0]?.kind, 'mcp');
  assert.equal(rows[0]?.detail.includes('placeholder-credential'), false);
  closeDatabase(handle);
});

test('C10 路由：撤销后会话不可用，等待事件超时返回空', async (t) => {
  const ctx = fixture(t);
  const session = await authorize(ctx, 'device-a', ['read']);
  const wait = await ctx.app.inject({
    method: 'POST',
    url: `/api/openclaw/gateway/sessions/${session.id}/wait`,
    headers: ctx.headers(),
    payload: { events: ['session.message'], timeoutMs: 15 },
  });
  assert.equal(wait.statusCode, 200, wait.body);
  assert.equal((wait.json() as { event: unknown }).event, null);

  const revoked = await ctx.app.inject({
    method: 'POST',
    url: `/api/openclaw/gateway/sessions/${session.id}/revoke`,
    headers: ctx.headers(),
  });
  assert.equal(revoked.statusCode, 200, revoked.body);
  assert.equal((revoked.json() as { state: string }).state, 'revoked');
  assert.equal(ctx.transports[0]?.closed, true);
  const after = await ctx.app.inject({
    method: 'GET',
    url: `/api/openclaw/gateway/sessions/${session.id}/events`,
    headers: ctx.headers(),
  });
  assert.equal(after.statusCode, 403);
});

test('C10 路由：未登录不能授权，跨团队不能读会话', async (t) => {
  const ctx = fixture(t);
  const denied = await ctx.app.inject({
    method: 'POST',
    url: '/api/openclaw/gateway/sessions',
    headers: { 'x-daex-token': STATIC_TOKEN },
    payload: {
      agentId: AGENT, credentialRef: ctx.accountId, deviceId: 'device-x',
      sessionKey: 'same-session-name', scopes: ['read'],
    },
  });
  assert.equal(denied.statusCode, 401);
  const session = await authorize(ctx, 'device-a', ['read']);
  const cross = await ctx.app.inject({
    method: 'GET',
    url: `/api/openclaw/gateway/sessions/${session.id}`,
    headers: ctx.headers({ 'x-daex-team': 'team-other' }),
  });
  assert.equal(cross.statusCode, 403);
});

test('C10 返修：写权限按操作分别校验，member 可发送不可撤销', async (t) => {
  const ctx = fixture(t, { role: 'member' });
  const session = await authorize(ctx, 'device-member', ['read']);
  const send = await ctx.app.inject({
    method: 'POST',
    url: `/api/openclaw/gateway/sessions/${session.id}/send`,
    headers: ctx.headers(),
    payload: { text: 'member 可发送' },
  });
  assert.equal(send.statusCode, 200, send.body);
  const revoke = await ctx.app.inject({
    method: 'POST',
    url: `/api/openclaw/gateway/sessions/${session.id}/revoke`,
    headers: ctx.headers(),
  });
  assert.equal(revoke.statusCode, 403, revoke.body);

  const viewer = fixture(t, { role: 'viewer' });
  const viewDenied = await authorizeDenied(viewer, 'device-viewer');
  assert.equal(viewDenied.statusCode, 403, viewDenied.body);
});

async function authorizeDenied(ctx: ReturnType<typeof fixture>, deviceId: string) {
  return ctx.app.inject({
    method: 'POST',
    url: '/api/openclaw/gateway/sessions',
    headers: ctx.headers(),
    payload: {
      agentId: AGENT, credentialRef: ctx.accountId, deviceId,
      sessionKey: 'same-session-name', scopes: ['read'],
    },
  });
}

test('C10 返修：credentialRef 只存在不等于已批准（缺连接/跨归属均拒绝）', async (t) => {
  const unapproved = fixture(t, { approved: false });
  assert.equal((await authorizeDenied(unapproved, 'device-unapproved')).statusCode, 403);

  const wrongOwner = fixture(t, { label: 'team:team-other:gateway:c10' });
  assert.equal((await authorizeDenied(wrongOwner, 'device-other-owner')).statusCode, 403);

  const wrongProvider = fixture(t, { provider: 'model-connection' });
  assert.equal((await authorizeDenied(wrongProvider, 'device-wrong-provider')).statusCode, 403);
});

test('C10：拒绝给其它平台的 Agent 创建 Gateway 会话', async (t) => {
  const ctx = fixture(t);
  const handle = openDatabase(ctx.dbPath);
  handle.sqlite.prepare('UPDATE agents SET platform_id = ? WHERE id = ?').run('codex', AGENT);
  closeDatabase(handle);
  const response = await authorizeDenied(ctx, 'not-openclaw');
  assert.equal(response.statusCode, 400, response.body);
  assert.equal(ctx.transports.length, 0);
});

test('C10：凭据被移除后仍可撤销旧 Gateway 会话', async (t) => {
  const ctx = fixture(t);
  const session = await authorize(ctx, 'device-revocable', ['read']);
  const handle = openDatabase(ctx.dbPath);
  new SecretVault(handle, { masterKeyPath: join(ctx.dbPath, '..', 'master.key') }).remove(ctx.accountId);
  closeDatabase(handle);
  const response = await ctx.app.inject({
    method: 'POST',
    url: `/api/openclaw/gateway/sessions/${session.id}/revoke`,
    headers: ctx.headers(),
  });
  assert.equal(response.statusCode, 200, response.body);
  assert.equal(response.json().state, 'revoked');
});

test('C10 返修：握手失败前不迁移历史平台配置，连接与会话回滚', async (t) => {
  const ctx = fixture(t, { failHandshake: true });
  const denied = await authorizeDenied(ctx, 'device-fail');
  assert.equal(denied.statusCode, 500, denied.body);
  const handle = openDatabase(ctx.dbPath);
  const agent = handle.sqlite
    .prepare('SELECT platform_id AS platformId, platform_config AS config FROM agents WHERE id = ?')
    .get(AGENT) as { platformId: string; config: string };
  assert.equal(agent.platformId, 'openclaud', '握手失败不得改写历史平台 ID');
  assert.ok((JSON.parse(agent.config) as Record<string, unknown>)['mcp_server_name'], '旧配置保持不变');
  const sessions = handle.sqlite
    .prepare('SELECT id FROM openclaw_gateway_sessions WHERE device_id = ?')
    .all('device-fail') as unknown[];
  assert.equal(sessions.length, 0);
  const connections = handle.sqlite
    .prepare('SELECT id FROM agent_connections WHERE device_id = ?')
    .all('device-fail') as unknown[];
  assert.equal(connections.length, 0);
  closeDatabase(handle);
});

test('C10 返修：列表只遵守显式团队上下文，不带团队头不暴露团队会话', async (t) => {
  const ctx = fixture(t);
  const session = await authorize(ctx, 'device-list', ['read']);
  const inTeam = await ctx.app.inject({
    method: 'GET',
    url: '/api/openclaw/gateway/sessions',
    headers: ctx.headers(),
  });
  assert.equal(inTeam.statusCode, 200, inTeam.body);
  const items = (inTeam.json() as { items: Array<{ id: string }> }).items;
  assert.deepEqual(items.map((item) => item.id), [session.id]);

  const personal = await ctx.app.inject({
    method: 'GET',
    url: '/api/openclaw/gateway/sessions',
    headers: ctx.headers({ 'x-daex-team': '' }),
  });
  assert.equal(personal.statusCode, 200, personal.body);
  assert.deepEqual((personal.json() as { items: unknown[] }).items, []);
});
