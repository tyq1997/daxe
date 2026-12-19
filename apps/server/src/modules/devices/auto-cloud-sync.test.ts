/**
 * TAN-11181 / M7-1：设备自动入云 + 桌面库已配置智能体/模型同步。
 *
 * 覆盖验收点：
 * - 同一 owner + 指纹连续自动注册幂等复用同一设备；吊销后旧 deviceToken 立即 401/4001；
 * - 隧道上报 5 类本机配置智能体后，设备/能力/状态接口返回名称、状态与模型；
 * - 跨团队/跨账号读取设备、智能体与状态分别 403/404；
 * - 智能体停用立即 paused；设备断开立即 offline / 409 DEVICE_OFFLINE。
 */
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { buildApp } from '../../app.ts';
import { closeDatabase, openDatabase } from '../../db/client.ts';
import { migrateDatabase } from '../../db/migrate.ts';
import { DeviceService } from './service.ts';

const AUTH = 'tan11181-device-token';
const SECRET = 'tan11181-auth-secret';

const fakeMailer = {
  async sendPasswordReset(): Promise<void> {},
  async sendEmailVerification(): Promise<void> {},
};

interface UserSession {
  id: string;
  bearer: string;
}

function tempDb(t: TestContext): { dir: string; path: string } {
  const dir = mkdtempSync(join(tmpdir(), 'daex-tan11181-'));
  t.after(() => {
    try {
      rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
    } catch {
      // Windows 句柄
    }
  });
  return { dir, path: join(dir, 'daex.db') };
}

async function createUser(
  app: ReturnType<typeof buildApp>,
  path: string,
  email: string,
): Promise<UserSession> {
  const registered = await app.inject({
    method: 'POST',
    url: '/api/auth/register',
    headers: { 'content-type': 'application/json' },
    payload: { email, name: email, password: 'Passw0rd!1234' },
  });
  assert.equal(registered.statusCode, 201, registered.body);
  const id = (registered.json() as { user: { id: string } }).user.id;
  const db = openDatabase(path);
  db.sqlite.prepare('UPDATE users SET email_verified = 1 WHERE id = ?').run(id);
  closeDatabase(db);
  const login = await app.inject({
    method: 'POST',
    url: '/api/auth/login',
    headers: { 'content-type': 'application/json' },
    payload: { email, password: 'Passw0rd!1234' },
  });
  assert.equal(login.statusCode, 200, login.body);
  return {
    id,
    bearer: `Bearer ${(login.json() as { tokens: { accessToken: string } }).tokens.accessToken}`,
  };
}

function seedTeam(
  path: string,
  teamId: string,
  members: Array<{ userId: string; role?: string }>,
): void {
  const now = new Date().toISOString();
  const db = openDatabase(path);
  db.sqlite
    .prepare('INSERT INTO teams (id, name, key) VALUES (?, ?, ?)')
    .run(teamId, teamId.toUpperCase(), teamId.toUpperCase().slice(0, 8));
  for (const member of members) {
    db.sqlite
      .prepare(
        'INSERT INTO memberships (team_id, user_id, role, created_at, updated_at) VALUES (?, ?, ?, ?, ?)',
      )
      .run(teamId, member.userId, member.role ?? 'member', now, now);
  }
  closeDatabase(db);
}

function wait(ms = 200): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function openTunnel(
  base: string,
  token: string,
  respondToProbe = false,
): Promise<{ ws: WebSocket; closed: Promise<number> }> {
  const ws = new WebSocket(`ws://${base}/api/devices/tunnel`, [`daex.device.${token}`]);
  if (respondToProbe) {
    ws.addEventListener('message', (event) => {
      let message: { type?: string; requestId?: string };
      try {
        message = JSON.parse(String((event as { data: unknown }).data)) as typeof message;
      } catch {
        return;
      }
      if (message.type === 'probe.request' && message.requestId) {
        ws.send(JSON.stringify({ type: 'probe.result', requestId: message.requestId, items: [] }));
      }
    });
  }
  const closed = new Promise<number>((resolve) => {
    ws.addEventListener('close', (event) => resolve((event as unknown as { code: number }).code));
  });
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('WS 连接超时')), 5_000);
    ws.addEventListener('open', () => {
      clearTimeout(timer);
      resolve();
    });
    ws.addEventListener('error', () => {
      clearTimeout(timer);
      reject(new Error('WS 连接失败'));
    });
  });
  return { ws, closed };
}

async function registerDevice(
  app: ReturnType<typeof buildApp>,
  bearer: string,
  teamId: string,
  fingerprint: string,
): Promise<{ id: string; token: string; status: number }> {
  const response = await app.inject({
    method: 'POST',
    url: '/api/devices/register',
    headers: { authorization: bearer, 'x-daex-team': teamId, 'content-type': 'application/json' },
    payload: { fingerprint, name: '台式机 M7', version: '0.2.27' },
  });
  return {
    id: (response.json() as { device: { id: string } }).device.id,
    token: (response.json() as { deviceToken: string }).deviceToken,
    status: response.statusCode,
  };
}

test('自动注册幂等：同一账号+指纹复用设备；吊销后旧 token 立即 401/4001', async (t) => {
  const { path } = tempDb(t);
  const seed = openDatabase(path);
  migrateDatabase(seed);
  closeDatabase(seed);
  const app = buildApp({
    env: { AUTH_TOKEN: AUTH, DAEX_DB_PATH: path, LOG_LEVEL: 'silent' },
    auth: { secret: SECRET, mailer: fakeMailer },
  });
  t.after(async () => app.close());

  await app.listen({ port: 0, host: '127.0.0.1' });
  const address = app.server.address();
  assert.ok(address && typeof address === 'object');
  const base = `127.0.0.1:${address.port}`;
  const owner = await createUser(app, path, 'tan11181-owner@example.com');
  seedTeam(path, 'team-m7', [{ userId: owner.id, role: 'owner' }]);

  const first = await registerDevice(app, owner.bearer, 'team-m7', 'desktop-fingerprint-001');
  assert.equal(first.status, 201);
  const second = await registerDevice(app, owner.bearer, 'team-m7', 'desktop-fingerprint-001');
  assert.ok([200, 201].includes(second.status), `第二次注册应幂等：${second.status}`);
  assert.equal(second.id, first.id, '同一指纹必须复用同一设备');

  const db = openDatabase(path);
  const count = (db.sqlite.prepare('SELECT COUNT(*) AS n FROM devices').get() as { n: number }).n;
  closeDatabase(db);
  assert.equal(count, 1, '自动注册不得重复建行');

  const list = await app.inject({
    method: 'GET',
    url: '/api/devices',
    headers: { authorization: owner.bearer, 'x-daex-team': 'team-m7' },
  });
  assert.equal(list.statusCode, 200, list.body);
  assert.equal((list.json() as { items: unknown[] }).items.length, 1);

  const tunnel = await openTunnel(base, second.token);
  t.after(() => tunnel.ws.close());
  await wait();

  const revoked = await app.inject({
    method: 'POST',
    url: `/api/devices/${first.id}/revoke`,
    headers: {
      authorization: owner.bearer,
      'x-daex-team': 'team-m7',
      'content-type': 'application/json',
    },
    payload: {},
  });
  assert.equal(revoked.statusCode, 200, revoked.body);
  assert.equal(await Promise.race([tunnel.closed, wait(1_000).then(() => -1)]), 4001);

  const ticket = await app.inject({
    method: 'POST',
    url: '/api/devices/tunnel-ticket',
    headers: { authorization: `Bearer ${second.token}` },
  });
  assert.equal(ticket.statusCode, 401, '吊销后的 deviceToken 必须立即 401');

  const reused = new WebSocket(`ws://${base}/api/devices/tunnel`, [`daex.device.${second.token}`]);
  const reusedCode = await new Promise<number>((resolve) => {
    reused.addEventListener('close', (event) =>
      resolve((event as unknown as { code: number }).code),
    );
  });
  assert.equal(reusedCode, 4001, '吊销后的旧 token 不能再建立隧道');
});

test('租约超时：能力快照与绑定 Agent 立即离线，设备读接口推导 offline', (t) => {
  const { path } = tempDb(t);
  const handle = openDatabase(path);
  migrateDatabase(handle);
  let now = Date.UTC(2026, 11, 17, 1, 0, 0);
  const service = new DeviceService(handle, { now: () => now, leaseTtlMs: 1_000 });
  t.after(() => closeDatabase(handle));

  const registered = service.register(
    { fingerprint: 'lease-timeout-device', name: '超时设备' },
    { ownerId: 'dashboard', teamId: null },
  );
  service.connect(registered.device.id, 'cn-timeout');
  service.recordLocalAgentReport(registered.device.id, [
    {
      localAgentId: 'local-timeout-dsh',
      name: '超时 DSH',
      adapterType: 'dsh',
      enabled: true,
      status: 'ok',
      models: ['deepseek-v4.1-flash'],
    },
  ]);
  assert.equal(service.listAgentCapabilities(registered.device.id)[0]?.connectionState, 'connected');

  now += 1_001;
  assert.equal(service.get(registered.device.id)?.status, 'offline');
  assert.equal(service.expireLeases(), 1);
  const capability = service.listAgentCapabilities(registered.device.id)[0];
  assert.equal(capability?.connectionState, 'offline');
  const agent = handle.sqlite
    .prepare(
      "SELECT health, connection_state AS connectionState FROM agents WHERE local_agent_id = 'local-timeout-dsh'",
    )
    .get() as { health: string; connectionState: string };
  assert.equal(agent.health, 'offline');
  assert.equal(agent.connectionState, 'offline');
});

test('本机配置智能体同步：5 类清单/模型可查，停用 paused，断开 offline 且跨团队越权被拒', async (t) => {
  const { path } = tempDb(t);
  const seed = openDatabase(path);
  migrateDatabase(seed);
  closeDatabase(seed);
  const app = buildApp({
    env: { AUTH_TOKEN: AUTH, DAEX_DB_PATH: path, LOG_LEVEL: 'silent' },
    auth: { secret: SECRET, mailer: fakeMailer },
  });
  t.after(async () => app.close());

  await app.listen({ port: 0, host: '127.0.0.1' });
  const address = app.server.address();
  assert.ok(address && typeof address === 'object');
  const base = `127.0.0.1:${address.port}`;
  const owner = await createUser(app, path, 'tan11181-sync-owner@example.com');
  const outsider = await createUser(app, path, 'tan11181-outsider@example.com');
  seedTeam(path, 'team-m7', [{ userId: owner.id, role: 'owner' }]);
  seedTeam(path, 'team-other', [{ userId: owner.id, role: 'member' }]);
  seedTeam(path, 'team-outsider', [{ userId: outsider.id, role: 'owner' }]);

  const registered = await registerDevice(app, owner.bearer, 'team-m7', 'desktop-fingerprint-sync');
  assert.equal(registered.status, 201);
  const tunnel = await openTunnel(base, registered.token, true);
  t.after(() => tunnel.ws.close());
  await wait();

  const localAgents = [
    {
      localAgentId: 'local-dsh-1',
      name: '本机 DSH',
      adapterType: 'dsh',
      teamId: 'team-m7',
      enabled: true,
      status: 'ok',
      models: ['deepseek-v4.1-flash', 'deepseek-v4.1'],
      defaultModel: 'deepseek-v4.1-flash',
      chatBridgeReady: false,
    },
    {
      localAgentId: 'local-workbuddy-1',
      name: 'WorkBuddy 桌面',
      adapterType: 'workbuddy',
      teamId: 'team-m7',
      enabled: true,
      status: 'ok',
      models: ['wb-hy4-flash'],
      defaultModel: 'wb-hy4-flash',
      chatBridgeReady: true,
    },
    {
      localAgentId: 'local-codex-1',
      name: 'Codex CLI',
      adapterType: 'codex',
      teamId: 'team-m7',
      enabled: true,
      status: 'ok',
      models: ['gpt-5-codex'],
      defaultModel: 'gpt-5-codex',
      chatBridgeReady: false,
    },
    {
      localAgentId: 'local-antigravity-1',
      name: '反重力',
      adapterType: 'antigravity',
      teamId: 'team-m7',
      enabled: true,
      status: 'ok',
      models: ['gemini-2.5-pro'],
      defaultModel: 'gemini-2.5-pro',
      chatBridgeReady: false,
    },
    {
      localAgentId: 'local-external-1',
      name: '远程 DSH',
      adapterType: 'external',
      teamId: 'team-m7',
      enabled: true,
      status: 'ok',
      models: ['remote-dsh-model'],
      defaultModel: 'remote-dsh-model',
      chatBridgeReady: true,
    },
  ];
  tunnel.ws.send(JSON.stringify({ type: 'heartbeat', localAgents }));
  await wait();

  const synced = openDatabase(path);
  const syncedCount = (
    synced.sqlite
      .prepare('SELECT COUNT(*) AS n FROM agents WHERE device_id = ?')
      .get(registered.id) as { n: number }
  ).n;
  const capabilityCount = (
    synced.sqlite
      .prepare(
        "SELECT COUNT(*) AS n FROM device_agent_capabilities WHERE device_id = ? AND source = 'local'",
      )
      .get(registered.id) as { n: number }
  ).n;
  closeDatabase(synced);
  assert.equal(syncedCount, 5, '5 类本机配置智能体应各落一行');
  assert.equal(capabilityCount, 5, '能力快照应按 localAgentId 落 5 行');

  const authHeaders = { authorization: owner.bearer, 'x-daex-team': 'team-m7' };
  const deviceAgents = await app.inject({
    method: 'GET',
    url: `/api/devices/${registered.id}/agents`,
    headers: authHeaders,
  });
  assert.equal(deviceAgents.statusCode, 200, deviceAgents.body);
  const items = (deviceAgents.json() as { items: Array<Record<string, unknown>> }).items;
  assert.equal(items.length, 5, deviceAgents.body);
  const byLocalId = new Map(items.map((item) => [item['localAgentId'], item]));
  assert.equal(byLocalId.get('local-dsh-1')?.['name'], '本机 DSH');
  assert.deepEqual(byLocalId.get('local-dsh-1')?.['models'], [
    'deepseek-v4.1-flash',
    'deepseek-v4.1',
  ]);
  for (const agent of localAgents) {
    const item = byLocalId.get(agent.localAgentId);
    assert.ok(item, `缺少 ${agent.localAgentId}`);
    assert.equal(item?.['adapterType'], agent.adapterType);
    assert.equal(item?.['status'], 'ok');
    assert.equal(item?.['enabled'], true);
    assert.deepEqual(item?.['models'], agent.models);
    assert.equal(item?.['defaultModel'], agent.defaultModel);
  }
  assert.equal(byLocalId.get('local-external-1')?.['chatBridgeReady'], true);

  const status = await app.inject({
    method: 'GET',
    url: `/api/agents/status?deviceId=${encodeURIComponent(registered.id)}&teamId=team-m7`,
    headers: authHeaders,
  });
  assert.equal(status.statusCode, 200, status.body);
  const statusItems = (status.json() as { items: Array<Record<string, unknown>> }).items;
  assert.equal(statusItems.length, 5, status.body);
  const statusByName = new Map(statusItems.map((item) => [item['name'], item]));
  assert.equal(statusByName.get('本机 DSH')?.['status'], 'idle');
  assert.deepEqual(statusByName.get('本机 DSH')?.['models'], [
    'deepseek-v4.1-flash',
    'deepseek-v4.1',
  ]);
  assert.equal(statusByName.get('本机 DSH')?.['defaultModel'], 'deepseek-v4.1-flash');
  assert.equal(statusByName.get('远程 DSH')?.['status'], 'idle');
  assert.equal(statusByName.get('远程 DSH')?.['chatBridgeReady'], true);

  // 跨团队/跨账号：设备详情与能力 404；状态按设备查询 404、按其他团队查询 403。
  const crossTeamDevice = await app.inject({
    method: 'GET',
    url: `/api/devices/${registered.id}`,
    headers: { authorization: owner.bearer, 'x-daex-team': 'team-other' },
  });
  assert.equal(crossTeamDevice.statusCode, 404, crossTeamDevice.body);

  const crossTeamAgents = await app.inject({
    method: 'GET',
    url: `/api/devices/${registered.id}/agents`,
    headers: { authorization: owner.bearer, 'x-daex-team': 'team-other' },
  });
  assert.equal(crossTeamAgents.statusCode, 404, crossTeamAgents.body);

  const crossTeamStatus = await app.inject({
    method: 'GET',
    url: `/api/agents/status?deviceId=${encodeURIComponent(registered.id)}&teamId=team-other`,
    headers: { authorization: owner.bearer, 'x-daex-team': 'team-other' },
  });
  assert.ok([403, 404].includes(crossTeamStatus.statusCode), crossTeamStatus.body);

  // 同一身份可访问两个团队，但设备只属于 team-m7：按 team-other 查询设备状态必须 403。
  const mismatchedStatus = await app.inject({
    method: 'GET',
    url: `/api/agents/status?deviceId=${encodeURIComponent(registered.id)}&teamId=team-other`,
    headers: { authorization: owner.bearer, 'x-daex-team': 'team-m7' },
  });
  assert.equal(mismatchedStatus.statusCode, 403, mismatchedStatus.body);

  const outsiderDevice = await app.inject({
    method: 'GET',
    url: `/api/devices/${registered.id}`,
    headers: { authorization: outsider.bearer, 'x-daex-team': 'team-outsider' },
  });
  assert.equal(outsiderDevice.statusCode, 404, outsiderDevice.body);

  const outsiderStatus = await app.inject({
    method: 'GET',
    url: `/api/agents/status?deviceId=${encodeURIComponent(registered.id)}`,
    headers: { authorization: outsider.bearer, 'x-daex-team': 'team-outsider' },
  });
  assert.equal(outsiderStatus.statusCode, 404, outsiderStatus.body);

  // 停用 WorkBuddy：状态立即 paused，不能继续显示可用。
  const disabled = localAgents.map((agent) =>
    agent.localAgentId === 'local-workbuddy-1' ? { ...agent, enabled: false } : agent,
  );
  tunnel.ws.send(JSON.stringify({ type: 'heartbeat', localAgents: disabled }));
  await wait();
  const afterDisable = openDatabase(path);
  const afterDisableCount = (
    afterDisable.sqlite
      .prepare('SELECT COUNT(*) AS n FROM agents WHERE device_id = ?')
      .get(registered.id) as { n: number }
  ).n;
  closeDatabase(afterDisable);
  assert.equal(afterDisableCount, 5, '周期同步必须幂等 upsert，不得重复建行');
  const paused = await app.inject({
    method: 'GET',
    url: `/api/agents/status?deviceId=${encodeURIComponent(registered.id)}&teamId=team-m7`,
    headers: authHeaders,
  });
  const pausedItems = (paused.json() as { items: Array<Record<string, unknown>> }).items;
  assert.equal(
    pausedItems.find((item) => item['name'] === 'WorkBuddy 桌面')?.['status'],
    'paused',
    paused.body,
  );

  const pausedDeviceAgents = await app.inject({
    method: 'GET',
    url: `/api/devices/${registered.id}/agents`,
    headers: authHeaders,
  });
  const pausedCapability = (
    pausedDeviceAgents.json() as { items: Array<Record<string, unknown>> }
  ).items.find((item) => item['localAgentId'] === 'local-workbuddy-1');
  assert.equal(pausedCapability?.['enabled'], false);
  assert.equal(pausedCapability?.['status'], 'paused');

  // 跨团队快照必须整批拒绝：设备属于 team-m7，不能借 team-other 写入。
  tunnel.ws.send(
    JSON.stringify({
      type: 'heartbeat',
      localAgents: [
        {
          localAgentId: 'local-cross-team',
          name: '越权智能体',
          adapterType: 'codex',
          teamId: 'team-other',
          enabled: true,
          status: 'ok',
        },
      ],
    }),
  );
  await wait();
  const db = openDatabase(path);
  const crossTeamRow = db.sqlite
    .prepare("SELECT id FROM agents WHERE local_agent_id = 'local-cross-team'")
    .get();
  closeDatabase(db);
  assert.equal(crossTeamRow, undefined, '跨团队快照不得落库');

  // 设备断开：设备离线、能力接口 409，状态全部 offline（停用项保持 paused）。
  tunnel.ws.close();
  await wait(400);
  const offlineDevice = await app.inject({
    method: 'GET',
    url: `/api/devices/${registered.id}`,
    headers: authHeaders,
  });
  assert.equal(offlineDevice.json().status, 'offline', offlineDevice.body);
  const offlineAgents = await app.inject({
    method: 'GET',
    url: `/api/devices/${registered.id}/agents`,
    headers: authHeaders,
  });
  assert.equal(offlineAgents.statusCode, 409, offlineAgents.body);
  assert.equal(offlineAgents.json().error.code, 'DEVICE_OFFLINE');

  const offlineStatus = await app.inject({
    method: 'GET',
    url: `/api/agents/status?deviceId=${encodeURIComponent(registered.id)}&teamId=team-m7`,
    headers: authHeaders,
  });
  const offlineItems = (offlineStatus.json() as { items: Array<Record<string, unknown>> }).items;
  assert.equal(offlineItems.length, 5, offlineStatus.body);
  for (const item of offlineItems) {
    assert.ok(
      ['offline', 'paused'].includes(String(item['status'])),
      `${String(item['name'])} 仍显示 ${String(item['status'])}`,
    );
  }
});
