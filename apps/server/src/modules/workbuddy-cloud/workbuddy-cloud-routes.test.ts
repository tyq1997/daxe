import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { buildApp } from '../../app.ts';
import { closeDatabase, openDatabase, type DbHandle } from '../../db/client.ts';
import { migrateDatabase } from '../../db/migrate.ts';
import { signToken } from '../auth/tokens.ts';
import { SecretVault } from '../secrets/vault.ts';
import { createFakeUpstream, type FakeUpstream, type FakeUpstreamOptions } from './fake-upstream.ts';
import { MemoryOAuthStateStore, VaultCloudCredentialStore } from './store.ts';
import { FetchCloudTransport } from './transport.ts';
import type { WorkBuddyCloudConfig } from './contracts.ts';

/** TAN-11085 返修：从零云连接数据出发，用公开 HTTP 入口回放两团队全流程。 */
const AUTH_SECRET = 'f3-auth-secret-0123456789abcdef-32bytes';
const STATIC_TOKEN = 'f3-static-token-placeholder';
const CLIENT_SECRET = 'sk-fake-client-secret-0123456789';

interface RouteFixture {
  app: Awaited<ReturnType<typeof buildApp>>;
  headers: (token?: string, team?: string) => Record<string, string>;
  localHeaders: () => Record<string, string>;
  tokens: { alice: string; charlie: string };
  handle: DbHandle;
  vault: SecretVault;
  fake: FakeUpstream;
}

async function routeFixture(
  t: TestContext,
  config: Partial<WorkBuddyCloudConfig> = {},
  upstream: Partial<FakeUpstreamOptions> = {},
): Promise<RouteFixture> {
  const dir = mkdtempSync(join(tmpdir(), 'daex-f3-cloud-routes-'));
  const dbPath = join(dir, 'cloud.db');
  const masterKeyPath = join(dir, 'master.key');
  const handle = openDatabase(dbPath);
  migrateDatabase(handle);
  // 与 buildApp 内的 getSecretVault() 共用同一主密钥，clientSecretRef 才能真正解析。
  writeFileSync(masterKeyPath, Buffer.alloc(32, 9).toString('hex'), { mode: 0o600 });
  const vault = new SecretVault(handle, { masterKeyPath });
  const clientSecretRef = vault.create({
    provider: 'workbuddy-cloud-test',
    label: 'client-secret',
    secret: CLIENT_SECRET,
  }).id;
  const fake = await createFakeUpstream({ taskStatuses: ['working', 'completed'], ...upstream });

  const now = new Date().toISOString();
  const seedUser = (id: string): string => {
    handle.sqlite
      .prepare(
        `INSERT INTO users (id, email, name, password_hash, email_verified, created_at, updated_at)
         VALUES (?, ?, ?, 'unused', 1, ?, ?)`,
      )
      .run(id, `${id}@example.test`, id, now, now);
    const sessionId = `sess-${randomUUID()}`;
    handle.sqlite
      .prepare(
        `INSERT INTO sessions (id, user_id, refresh_hash, created_at, last_seen_at, expires_at)
         VALUES (?, ?, ?, ?, ?, ?)`,
      )
      .run(sessionId, id, `refresh-${randomUUID()}`, now, now, new Date(Date.now() + 3_600_000).toISOString());
    return signToken({ userId: id, sessionId, type: 'access', ttlSeconds: 3600 }, AUTH_SECRET);
  };
  const seedTeam = (id: string): void => {
    handle.sqlite
      .prepare('INSERT INTO teams (id, name, key, created_at, updated_at, version) VALUES (?, ?, ?, ?, ?, 1)')
      .run(id, id, id.toUpperCase().slice(0, 8), now, now);
  };
  const joinTeam = (teamId: string, userId: string): void => {
    handle.sqlite
      .prepare('INSERT INTO memberships (team_id, user_id, role, created_at, updated_at) VALUES (?, ?, ?, ?, ?)')
      .run(teamId, userId, 'member', now, now);
  };
  const seedAgent = (id: string, teamId: string | null): void => {
    handle.sqlite
      .prepare(
        `INSERT INTO agents (id, name, adapter_type, platform_id, team_id, cwd, created_at, updated_at, version)
         VALUES (?, ?, 'codex', 'codex', ?, '', ?, ?, 1)`,
      )
      .run(id, `agent-${id}`, teamId, now, now);
  };

  const tokens = { alice: seedUser('user-alice'), charlie: seedUser('user-charlie') };
  seedTeam('team-a');
  seedTeam('team-b');
  joinTeam('team-a', 'user-alice');
  joinTeam('team-b', 'user-charlie');
  seedAgent('agent-team-a', 'team-a');
  seedAgent('agent-team-b', 'team-b');
  seedAgent('agent-personal', null);

  const app = buildApp({
    env: {
      AUTH_TOKEN: STATIC_TOKEN,
      DAEX_AUTH_SECRET: AUTH_SECRET,
      DAEX_DB_PATH: dbPath,
      DAEX_MASTER_KEY_PATH: masterKeyPath,
      DAEX_RATE_LIMIT: 'off',
      LOG_LEVEL: 'silent',
    } as NodeJS.ProcessEnv,
    dbHandle: handle,
    workbuddyCloud: {
      config: {
        enabled: true,
        baseUrl: fake.url,
        clientId: 'app-fake-11085',
        clientSecretRef,
        redirectUri: 'http://127.0.0.1:5180/oauth/workbuddy/callback',
        scopes: ['user.task.readable', 'user.task.invokable'],
        ...config,
      },
      transport: new FetchCloudTransport(),
      credentials: new VaultCloudCredentialStore(vault),
      stateStore: new MemoryOAuthStateStore(),
    },
  });
  t.after(async () => {
    await app.close();
    closeDatabase(handle);
    await fake.close().catch(() => undefined);
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });
  return {
    app,
    headers: (token, team) => ({
      'x-daex-token': STATIC_TOKEN,
      ...(token ? { authorization: `Bearer ${token}` } : {}),
      ...(team ? { 'x-daex-team': team } : {}),
    }),
    localHeaders: () => ({ 'x-daex-token': STATIC_TOKEN }),
    tokens,
    handle,
    vault,
    fake,
  };
}

async function createAuthorizedAccount(
  fixture: RouteFixture,
  input: { agentId: string; label: string; token?: string; team?: string },
): Promise<{ accountRef: string; label: string; connectionId: string; state: string }> {
  const headers = fixture.headers(input.token, input.team);
  const created = await fixture.app.inject({
    method: 'POST',
    url: '/api/workbuddy-cloud/accounts',
    headers,
    payload: { agentId: input.agentId, label: input.label },
  });
  assert.equal(created.statusCode, 201, created.body);
  const account = created.json() as {
    accountRef: string;
    label: string;
    status: string;
    connectionId: string | null;
  };
  assert.equal(account.status, 'pending');
  assert.equal(account.label, input.label);
  assert.ok(account.connectionId, '账号创建必须同时建立可见连接');

  const authorize = await fixture.app.inject({
    method: 'POST',
    url: '/api/workbuddy-cloud/oauth/authorize',
    headers,
    payload: { accountRef: account.accountRef },
  });
  assert.equal(authorize.statusCode, 200, authorize.body);
  const state = (authorize.json() as { state: string }).state;
  const callback = await fixture.app.inject({
    method: 'GET',
    url: `/api/workbuddy-cloud/oauth/callback?state=${encodeURIComponent(state)}&code=fake-code`,
  });
  assert.equal(callback.statusCode, 200, callback.body);
  assert.equal((callback.json() as { status: string }).status, 'authorized');
  return {
    accountRef: account.accountRef,
    label: account.label,
    connectionId: account.connectionId ?? '',
    state,
  };
}

test('能力路由区分云任务与 PC 助理，禁用时也返回清晰处理方式', async (t) => {
  const fixture = await routeFixture(t, { enabled: false });
  const response = await fixture.app.inject({ method: 'GET', url: '/api/workbuddy-cloud/capabilities' });
  assert.equal(response.statusCode, 200);
  const body = response.json() as { modes: Array<{ label: string; limitation: string }>; config: { enabled: boolean } };
  assert.equal(body.config.enabled, false);
  assert.deepEqual(body.modes.map((item) => item.label), ['云端任务', 'PC 助理']);
  assert.match(body.modes[1]?.limitation ?? '', /不能承诺精准续接/);

  const account = await fixture.app.inject({
    method: 'POST',
    url: '/api/workbuddy-cloud/accounts',
    headers: fixture.localHeaders(),
    payload: { agentId: 'agent-personal', label: 'disabled-check' },
  });
  assert.equal(account.statusCode, 503);
  assert.match(account.json().error.message, /DAEX_WORKBUDDY_CLOUD_ENABLED=1/);
});

test('从零数据库：两团队 accounts→authorize→callback→task 可回放且相互隔离', async (t) => {
  const fixture = await routeFixture(t);
  const accountA = await createAuthorizedAccount(fixture, {
    agentId: 'agent-team-a',
    label: 'team-a-account',
    token: fixture.tokens.alice,
    team: 'team-a',
  });
  const accountB = await createAuthorizedAccount(fixture, {
    agentId: 'agent-team-b',
    label: 'team-b-account',
    token: fixture.tokens.charlie,
    team: 'team-b',
  });
  assert.notEqual(accountA.accountRef, accountB.accountRef);
  assert.notEqual(accountA.connectionId, accountB.connectionId);
  assert.notEqual(accountA.state, accountB.state);

  const headersA = fixture.headers(fixture.tokens.alice, 'team-a');
  const headersB = fixture.headers(fixture.tokens.charlie, 'team-b');
  const taskA = await fixture.app.inject({
    method: 'POST',
    url: '/api/workbuddy-cloud/tasks',
    headers: headersA,
    payload: { accountRef: accountA.accountRef, prompt: 'team A task' },
  });
  assert.equal(taskA.statusCode, 201, taskA.body);
  const taskB = await fixture.app.inject({
    method: 'POST',
    url: '/api/workbuddy-cloud/tasks',
    headers: headersB,
    payload: { accountRef: accountB.accountRef, prompt: 'team B task' },
  });
  assert.equal(taskB.statusCode, 201, taskB.body);
  const taskIdA = (taskA.json() as { taskId: string }).taskId;
  const taskIdB = (taskB.json() as { taskId: string }).taskId;
  assert.notEqual(taskIdA, taskIdB);

  const crossAuthorize = await fixture.app.inject({
    method: 'POST',
    url: '/api/workbuddy-cloud/oauth/authorize',
    headers: headersB,
    payload: { accountRef: accountA.accountRef },
  });
  assert.equal(crossAuthorize.statusCode, 404);
  const crossTask = await fixture.app.inject({
    method: 'GET',
    url: `/api/workbuddy-cloud/tasks/${taskIdA}?accountRef=${encodeURIComponent(accountA.accountRef)}`,
    headers: headersB,
  });
  assert.equal(crossTask.statusCode, 404);
  const localAccess = await fixture.app.inject({
    method: 'POST',
    url: '/api/workbuddy-cloud/oauth/authorize',
    headers: fixture.localHeaders(),
    payload: { accountRef: accountA.accountRef },
  });
  assert.equal(localAccess.statusCode, 404);
  const wrongTeam = await fixture.app.inject({
    method: 'POST',
    url: '/api/workbuddy-cloud/oauth/authorize',
    headers: fixture.headers(fixture.tokens.alice, 'team-b'),
    payload: { accountRef: accountA.accountRef },
  });
  assert.equal(wrongTeam.statusCode, 403);
});

test('重复创建同 Agent/标签不冲突，分别生成独立账号与云连接', async (t) => {
  const fixture = await routeFixture(t);
  const first = await fixture.app.inject({
    method: 'POST',
    url: '/api/workbuddy-cloud/accounts',
    headers: fixture.localHeaders(),
    payload: { agentId: 'agent-personal', label: 'duplicate-label' },
  });
  const second = await fixture.app.inject({
    method: 'POST',
    url: '/api/workbuddy-cloud/accounts',
    headers: fixture.localHeaders(),
    payload: { agentId: 'agent-personal', label: 'duplicate-label' },
  });
  assert.equal(first.statusCode, 201, first.body);
  assert.equal(second.statusCode, 201, second.body);
  const a = first.json() as { accountRef: string; connectionId: string };
  const b = second.json() as { accountRef: string; connectionId: string };
  assert.notEqual(a.accountRef, b.accountRef);
  assert.notEqual(a.connectionId, b.connectionId);

  const secrets = fixture.vault.list('workbuddy-cloud-oauth');
  assert.equal(secrets.length, 2);
  const connections = fixture.handle.sqlite
    .prepare("SELECT account_ref AS accountRef, session_key AS sessionKey FROM agent_connections WHERE platform_id = 'workbuddy-cloud'")
    .all() as Array<{ accountRef: string; sessionKey: string }>;
  assert.deepEqual(
    connections.map((row) => row.accountRef).sort(),
    [a.accountRef, b.accountRef].sort(),
  );
  assert.equal(new Set(connections.map((row) => row.sessionKey)).size, 2);
});

test('用户标签与内部保险库标识分离：40/120 字可用，121 字被拒绝', async (t) => {
  const fixture = await routeFixture(t);
  const label40 = 'A'.repeat(40);
  const label120 = 'B'.repeat(120);
  const account40 = await createAuthorizedAccount(fixture, {
    agentId: 'agent-personal',
    label: label40,
  });
  const account120 = await createAuthorizedAccount(fixture, {
    agentId: 'agent-personal',
    label: label120,
  });
  assert.equal(account40.label, label40);
  assert.equal(account120.label, label120);
  assert.ok(account40.connectionId);
  assert.ok(account120.connectionId);

  // 授权入口对两个账号都可执行。
  for (const accountRef of [account40.accountRef, account120.accountRef]) {
    const authorize = await fixture.app.inject({
      method: 'POST',
      url: '/api/workbuddy-cloud/oauth/authorize',
      headers: fixture.localHeaders(),
      payload: { accountRef },
    });
    assert.equal(authorize.statusCode, 200, authorize.body);
  }

  const secrets = fixture.vault.list('workbuddy-cloud-oauth');
  assert.equal(secrets.length, 2);
  for (const secret of secrets) {
    assert.ok(secret.label.length <= 80, '保险库内部标签不能超过 80 字');
    assert.ok(secret.label.startsWith('workbuddy-cloud:'));
    assert.equal(secret.label.includes(label40), false);
    assert.equal(secret.label.includes(label120), false);
  }

  const tooLong = await fixture.app.inject({
    method: 'POST',
    url: '/api/workbuddy-cloud/accounts',
    headers: fixture.localHeaders(),
    payload: { agentId: 'agent-personal', label: 'C'.repeat(121) },
  });
  assert.equal(tooLong.statusCode, 400);
  assert.equal(fixture.vault.list('workbuddy-cloud-oauth').length, 2, '超限输入不得创建凭据');
});

test('ACP stopReason 对外 HTTP 状态：正常/取消/拒绝/达限/未知逐级区分', async (t) => {
  const cases: Array<{
    reason: string;
    status: number;
    bodyStatus?: 'succeeded' | 'canceled';
    code?: string;
  }> = [
    { reason: 'end_turn', status: 200, bodyStatus: 'succeeded' },
    { reason: 'cancelled', status: 200, bodyStatus: 'canceled' },
    { reason: 'canceled', status: 200, bodyStatus: 'canceled' },
    { reason: 'refusal', status: 403, code: 'FORBIDDEN' },
    { reason: 'max_tokens', status: 409, code: 'CONFLICT' },
    { reason: 'max_turn_requests', status: 409, code: 'CONFLICT' },
    { reason: 'future_reason', status: 503, code: 'SERVICE_UNAVAILABLE' },
  ];
  // 共用一个应用实例：切换假上游控件即可，避免每个子用例都新建完整 Fastify/SQLite 实例。
  const fixture = await routeFixture(t);
  for (const item of cases) {
    await t.test(`HTTP stopReason=${item.reason}`, async () => {
      fixture.fake.controls.setStopReason(item.reason);
      const account = await createAuthorizedAccount(fixture, {
        agentId: 'agent-personal',
        label: `http-${item.reason}`,
      });
      const created = await fixture.app.inject({
        method: 'POST',
        url: '/api/workbuddy-cloud/tasks',
        headers: fixture.localHeaders(),
        payload: { accountRef: account.accountRef, prompt: 'stop reason http' },
      });
      assert.equal(created.statusCode, 201, created.body);
      const taskId = (created.json() as { taskId: string }).taskId;
      const continued = await fixture.app.inject({
        method: 'POST',
        url: `/api/workbuddy-cloud/tasks/${taskId}/continue`,
        headers: fixture.localHeaders(),
        payload: { accountRef: account.accountRef, prompt: 'again' },
      });
      assert.equal(continued.statusCode, item.status, continued.body);
      const body = continued.json() as {
        status: string;
        stopReason: string;
        output: string;
        error: { code: string; details: { stopReason: string; output: string } };
      };
      if (item.bodyStatus) {
        assert.equal(body.status, item.bodyStatus);
        assert.equal(body.stopReason, item.reason);
        assert.equal(body.output, 'fake-answer');
      } else {
        assert.equal(body.error.code, item.code);
        assert.equal(body.error.details.stopReason, item.reason, 'HTTP 错误必须回传 stopReason');
        assert.equal(body.error.details.output, 'fake-answer', 'HTTP 错误必须回传部分输出');
      }
    });
  }
});

test('HTTP 层：expire_at 非必填可继续，缺 token 返回明确 401', async (t) => {
  const cases = [
    { name: 'omit-expire', omitExpireAt: true, omitTaskToken: false, status: 200, success: true },
    { name: 'omit-token', omitExpireAt: false, omitTaskToken: true, status: 401, success: false },
  ] as const;
  const fixture = await routeFixture(t);
  for (const item of cases) {
    await t.test(item.name, async () => {
      fixture.fake.controls.setOmitExpireAt(item.omitExpireAt);
      fixture.fake.controls.setOmitTaskToken(item.omitTaskToken);
      const account = await createAuthorizedAccount(fixture, {
        agentId: 'agent-personal',
        label: item.name,
      });
      const created = await fixture.app.inject({
        method: 'POST',
        url: '/api/workbuddy-cloud/tasks',
        headers: fixture.localHeaders(),
        payload: { accountRef: account.accountRef, prompt: 'ticket compatibility' },
      });
      assert.equal(created.statusCode, 201, created.body);
      const taskId = (created.json() as { taskId: string }).taskId;
      const continued = await fixture.app.inject({
        method: 'POST',
        url: `/api/workbuddy-cloud/tasks/${taskId}/continue`,
        headers: fixture.localHeaders(),
        payload: { accountRef: account.accountRef, prompt: 'again' },
      });
      assert.equal(continued.statusCode, item.status, continued.body);
      const body = continued.json() as {
        status: string;
        output: string;
        error: { code: string; message: string };
      };
      if (item.success) {
        assert.equal(body.status, 'succeeded');
        assert.equal(body.output, 'fake-answer');
      } else {
        assert.equal(body.error.code, 'UNAUTHORIZED');
        assert.match(body.error.message, /task_id/);
      }
    });
  }
});

test('创建失败不残留凭据或连接：未知 Agent 在创建入口被拒绝', async (t) => {
  const fixture = await routeFixture(t);
  const response = await fixture.app.inject({
    method: 'POST',
    url: '/api/workbuddy-cloud/accounts',
    headers: fixture.localHeaders(),
    payload: { agentId: 'missing-agent', label: 'orphan-check' },
  });
  assert.equal(response.statusCode, 404);
  assert.equal(fixture.vault.list('workbuddy-cloud-oauth').length, 0);
  const count = fixture.handle.sqlite
    .prepare('SELECT COUNT(*) AS count FROM agent_connections')
    .get() as { count: number };
  assert.equal(count.count, 0);
});
