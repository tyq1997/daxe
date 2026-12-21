import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { buildApp } from '../../app.ts';
import { closeDatabase, openDatabase } from '../../db/client.ts';
import { migrateDatabase } from '../../db/migrate.ts';
import { signToken } from '../auth/tokens.ts';

const DESKTOP_TOKEN = 'desktop-device-switch-token-0123456789';
const AUTH_SECRET = 'desktop-device-switch-secret-0123456789';

function createFixture(t: TestContext, desktop: boolean) {
  const dir = mkdtempSync(join(tmpdir(), 'daex-device-switch-'));
  const dbPath = join(dir, 'daex.db');
  const profilesDir = join(dir, 'account-profiles');
  mkdirSync(profilesDir, { recursive: true });

  const handle = openDatabase(dbPath);
  migrateDatabase(handle);
  const now = new Date().toISOString();
  handle.sqlite
    .prepare('INSERT INTO users (id, email, name, password_hash, email_verified, created_at, updated_at) VALUES (?, ?, ?, ?, 1, ?, ?)')
    .run('user-a', 'a@example.com', 'User A', 'hash-a', now, now);
  handle.sqlite
    .prepare('INSERT INTO users (id, email, name, password_hash, email_verified, created_at, updated_at) VALUES (?, ?, ?, ?, 1, ?, ?)')
    .run('user-b', 'b@example.com', 'User B', 'hash-b', now, now);
  handle.sqlite.prepare('INSERT INTO teams (id, name, key) VALUES (?, ?, ?)').run('team-a', 'Team A', 'TA');
  handle.sqlite.prepare('INSERT INTO teams (id, name, key) VALUES (?, ?, ?)').run('team-b', 'Team B', 'TB');
  handle.sqlite
    .prepare('INSERT INTO memberships (team_id, user_id, role, created_at, updated_at) VALUES (?, ?, ?, ?, ?)')
    .run('team-a', 'user-a', 'owner', now, now);
  handle.sqlite
    .prepare('INSERT INTO memberships (team_id, user_id, role, created_at, updated_at) VALUES (?, ?, ?, ?, ?)')
    .run('team-b', 'user-b', 'owner', now, now);
  handle.sqlite
    .prepare("INSERT INTO sessions (id, user_id, refresh_hash, created_at, last_seen_at, expires_at) VALUES (?, ?, ?, ?, ?, datetime('now', '+7 days'))")
    .run('sess-a', 'user-a', 'rh-a', now, now);
  handle.sqlite
    .prepare("INSERT INTO sessions (id, user_id, refresh_hash, created_at, last_seen_at, expires_at) VALUES (?, ?, ?, ?, ?, datetime('now', '+7 days'))")
    .run('sess-b', 'user-b', 'rh-b', now, now);
  closeDatabase(handle);

  const app = buildApp({
    env: {
      NODE_ENV: 'production',
      LOG_LEVEL: 'silent',
      AUTH_TOKEN: DESKTOP_TOKEN,
      DAEX_AUTH_SECRET: AUTH_SECRET,
      DAEX_DB_PATH: dbPath,
      DAEX_ACCOUNT_PROFILES_DIR: profilesDir,
      ELECTRON_RUN_AS_NODE: desktop ? '1' : '0',
      DAEX_AUTO_SYNC: '0',
      DAEX_PATROL_LOOP: '0',
      DAEX_MCP_PATROL: '0',
      DAEX_MODEL_CONNECTION_TRUSTED_HOSTS: '127.0.0.1,localhost',
    },
  });

  const tokenA = signToken({ userId: 'user-a', sessionId: 'sess-a', type: 'access', ttlSeconds: 3600 }, AUTH_SECRET);
  const tokenB = signToken({ userId: 'user-b', sessionId: 'sess-b', type: 'access', ttlSeconds: 3600 }, AUTH_SECRET);

  const headersA = {
    'x-daex-token': DESKTOP_TOKEN,
    authorization: `Bearer ${tokenA}`,
    'x-daex-team': 'team-a',
  };
  const headersB = {
    'x-daex-token': DESKTOP_TOKEN,
    authorization: `Bearer ${tokenB}`,
    'x-daex-team': 'team-b',
  };

  t.after(async () => {
    await app.close();
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });

  return { app, headersA, headersB };
}

test('同设备切换账号登录：桌面端智能体、我的设备、账号池、接力策略与模型连接全部保持不变', async (t) => {
  const { app, headersA, headersB } = createFixture(t, true);

  // 1. 账号 A 创建本机个人智能体、团队智能体与远端智能体
  const personalAgentRes = await app.inject({
    method: 'POST',
    url: '/api/agents',
    headers: headersA,
    payload: { name: '个人 Codex', adapterType: 'custom', command: 'node', enabled: true },
  });
  assert.equal(personalAgentRes.statusCode, 201, personalAgentRes.body);
  const personalAgentId = (personalAgentRes.json() as { id: string }).id;

  const teamAgentRes = await app.inject({
    method: 'POST',
    url: '/api/agents',
    headers: headersA,
    payload: { name: '团队 Codex', teamId: 'team-a', adapterType: 'custom', command: 'node', enabled: true },
  });
  assert.equal(teamAgentRes.statusCode, 201, teamAgentRes.body);
  const teamAgentId = (teamAgentRes.json() as { id: string }).id;

  const remoteAgentRes = await app.inject({
    method: 'POST',
    url: '/api/agents',
    headers: headersA,
    payload: { name: '远端桥接', teamId: 'team-a', adapterType: 'external', scope: 'remote', enabled: true },
  });
  assert.equal(remoteAgentRes.statusCode, 201, remoteAgentRes.body);
  const remoteAgentId = (remoteAgentRes.json() as { id: string }).id;

  // 命名本机设备
  const renameRes = await app.inject({
    method: 'PATCH',
    url: '/api/agents/my-devices/local',
    headers: headersA,
    payload: { name: '主力开发机' },
  });
  assert.equal(renameRes.statusCode, 200, renameRes.body);

  // 账号 A 添加账号池 Profile 与接力策略
  const profileARes = await app.inject({
    method: 'POST',
    url: '/api/account-profiles',
    headers: headersA,
    payload: {
      teamId: 'team-a',
      agentId: teamAgentId,
      provider: 'codex',
      label: 'Codex 主账号',
      profileDir: 'codex/main-a',
    },
  });
  assert.equal(profileARes.statusCode, 201, profileARes.body);
  const profileAId = (profileARes.json() as { id: string }).id;

  const policyARes = await app.inject({
    method: 'POST',
    url: '/api/relay-policies',
    headers: headersA,
    payload: {
      teamId: 'team-a',
      orderingStrategy: 'same-tool-first',
      candidates: [profileAId],
      maxConcurrentPerVendor: 1,
      maxRelaysPerTask: 3,
      enabled: true,
    },
  });
  assert.equal(policyARes.statusCode, 201, policyARes.body);
  const policyAId = (policyARes.json() as { id: string }).id;

  // 账号 A 添加模型连接（BYOK）
  const connARes = await app.inject({
    method: 'POST',
    url: '/api/model-connections',
    headers: headersA,
    payload: {
      scope: 'personal',
      name: '本机 Ollama',
      protocol: 'ollama',
      baseUrl: 'http://127.0.0.1:11434',
    },
  });
  assert.equal(connARes.statusCode, 201, connARes.body);
  const connAId = (connARes.json() as { id: string }).id;

  // 2. 切换为完全无关的账号 B（team-b），验证所有设备级智能体与账号资源均保持可见且可管理
  const agentsB = await app.inject({ method: 'GET', url: '/api/agents', headers: headersB });
  assert.equal(agentsB.statusCode, 200, agentsB.body);
  const agentIdsB = new Set((agentsB.json() as { items: Array<{ id: string }> }).items.map((item) => item.id));
  assert.equal(agentIdsB.has(personalAgentId), true);
  assert.equal(agentIdsB.has(teamAgentId), true);
  assert.equal(agentIdsB.has(remoteAgentId), true);

  const statusB = await app.inject({ method: 'GET', url: '/api/agents/status', headers: headersB });
  assert.equal(statusB.statusCode, 200, statusB.body);
  const statusIdsB = new Set((statusB.json() as { items: Array<{ agentId: string }> }).items.map((item) => item.agentId));
  assert.equal(statusIdsB.has(personalAgentId), true);
  assert.equal(statusIdsB.has(teamAgentId), true);
  assert.equal(statusIdsB.has(remoteAgentId), true);

  const devicesB = await app.inject({ method: 'GET', url: '/api/agents/my-devices', headers: headersB });
  assert.equal(devicesB.statusCode, 200, devicesB.body);
  const localDevB = (devicesB.json() as { items: Array<{ key: string; name: string; agents: Array<{ id: string }> }> }).items.find(
    (item) => item.key === 'local',
  );
  assert.equal(localDevB?.name, '主力开发机');
  assert.ok(localDevB?.agents.some((item) => item.id === personalAgentId));

  // 账号 B 可以启停账号 A 创建的远端智能体
  const toggleRemoteB = await app.inject({
    method: 'POST',
    url: `/api/agents/${remoteAgentId}/enabled`,
    headers: headersB,
    payload: { enabled: false },
  });
  assert.equal(toggleRemoteB.statusCode, 200, toggleRemoteB.body);
  assert.equal((toggleRemoteB.json() as { enabled: boolean }).enabled, false);

  // 账号 B 可见账号 A 的账号池（即便前端附带 team-b 参数）
  const profilesB = await app.inject({
    method: 'GET',
    url: `/api/account-profiles?teamId=team-b&agentId=${teamAgentId}`,
    headers: headersB,
  });
  assert.equal(profilesB.statusCode, 200, profilesB.body);
  assert.deepEqual(
    (profilesB.json() as { items: Array<{ id: string }> }).items.map((item) => item.id),
    [profileAId],
  );

  // 账号 B 可以修改/启停账号 A 的账号 Profile，也可以给账号 A 的智能体新增账号
  const patchProfileB = await app.inject({
    method: 'PATCH',
    url: `/api/account-profiles/${profileAId}`,
    headers: headersB,
    payload: { label: 'Codex 主账号（B 调整）' },
  });
  assert.equal(patchProfileB.statusCode, 200, patchProfileB.body);
  assert.equal((patchProfileB.json() as { label: string }).label, 'Codex 主账号（B 调整）');

  const profileBRes = await app.inject({
    method: 'POST',
    url: '/api/account-profiles',
    headers: headersB,
    payload: {
      teamId: 'team-b',
      agentId: personalAgentId,
      provider: 'codex',
      label: 'Codex 备用账号',
      profileDir: 'codex/backup-b',
    },
  });
  assert.equal(profileBRes.statusCode, 201, profileBRes.body);
  const profileBId = (profileBRes.json() as { id: string }).id;

  // 账号 B 可见并可更新包含账号 A Profile 的接力策略
  const policiesB = await app.inject({ method: 'GET', url: '/api/relay-policies', headers: headersB });
  assert.equal(policiesB.statusCode, 200, policiesB.body);
  assert.ok((policiesB.json() as { items: Array<{ id: string }> }).items.some((item) => item.id === policyAId));

  const patchPolicyB = await app.inject({
    method: 'PATCH',
    url: `/api/relay-policies/${policyAId}`,
    headers: headersB,
    payload: { candidates: [profileAId, profileBId] },
  });
  assert.equal(patchPolicyB.statusCode, 200, patchPolicyB.body);

  // 账号 B 可见并可操作账号 A 的模型连接与密钥列表
  const connsB = await app.inject({ method: 'GET', url: '/api/model-connections', headers: headersB });
  assert.equal(connsB.statusCode, 200, connsB.body);
  assert.ok((connsB.json() as { items: Array<{ id: string }> }).items.some((item) => item.id === connAId));

  const connDetailB = await app.inject({
    method: 'GET',
    url: `/api/model-connections/${connAId}`,
    headers: headersB,
  });
  assert.equal(connDetailB.statusCode, 200, connDetailB.body);

  const keysB = await app.inject({ method: 'GET', url: '/api/keys', headers: headersB });
  assert.equal(keysB.statusCode, 200, keysB.body);
  const keyListB = keysB.json() as Array<{ provider: string }>;
  assert.ok(Array.isArray(keyListB) && keyListB.some((k) => k.provider === 'model-connection'), keysB.body);

  // 账号 B 在 MCP 面板也能看到所有启用的设备智能体
  const mcpAgentsB = await app.inject({ method: 'GET', url: '/api/mcp/agents', headers: headersB });
  assert.equal(mcpAgentsB.statusCode, 200, mcpAgentsB.body);
  const mcpIdsB = new Set((mcpAgentsB.json() as { items: Array<{ id: string }> }).items.map((item) => item.id));
  assert.equal(mcpIdsB.has(personalAgentId), true);
  assert.equal(mcpIdsB.has(teamAgentId), true);
});

test('云端多租户模式不受影响：非桌面端不同账号仍严格隔离智能体、账号池与模型连接', async (t) => {
  const { app, headersA, headersB } = createFixture(t, false);

  const agentA = await app.inject({
    method: 'POST',
    url: '/api/agents',
    headers: headersA,
    payload: { name: '云端团队 Worker', teamId: 'team-a', adapterType: 'external', scope: 'remote', enabled: true },
  });
  assert.equal(agentA.statusCode, 201, agentA.body);
  const agentAId = (agentA.json() as { id: string }).id;

  const profileA = await app.inject({
    method: 'POST',
    url: '/api/account-profiles',
    headers: headersA,
    payload: {
      teamId: 'team-a',
      agentId: agentAId,
      provider: 'codex',
      label: 'A 团队账号',
      profileDir: 'codex/cloud-a',
    },
  });
  assert.equal(profileA.statusCode, 201, profileA.body);

  const connA = await app.inject({
    method: 'POST',
    url: '/api/model-connections',
    headers: headersA,
    payload: {
      scope: 'personal',
      name: 'A 私有连接',
      protocol: 'ollama',
      baseUrl: 'http://127.0.0.1:11434',
    },
  });
  assert.equal(connA.statusCode, 201, connA.body);

  // 非桌面端账号 B 看不到账号 A 的任何智能体、账号池或模型连接
  const agentsB = await app.inject({ method: 'GET', url: '/api/agents', headers: headersB });
  assert.equal(agentsB.statusCode, 200, agentsB.body);
  assert.deepEqual((agentsB.json() as { items: unknown[] }).items, []);

  const profilesB = await app.inject({ method: 'GET', url: '/api/account-profiles', headers: headersB });
  assert.equal(profilesB.statusCode, 200, profilesB.body);
  assert.deepEqual((profilesB.json() as { items: unknown[] }).items, []);

  const connsB = await app.inject({ method: 'GET', url: '/api/model-connections', headers: headersB });
  assert.equal(connsB.statusCode, 200, connsB.body);
  assert.deepEqual((connsB.json() as { items: unknown[] }).items, []);
});
