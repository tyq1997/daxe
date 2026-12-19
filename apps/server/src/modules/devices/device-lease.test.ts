/**
 * AND-4：设备配对、在线租约与智能体能力。
 *
 * 覆盖验收点：
 * - 配对码一次性 + 过期（服务层）；
 * - 连接/心跳分开记录，旧连接不能覆盖新租约；
 * - PC 存活但智能体掉线：设备 online、Agent offline 且立即更新；
 * - 旧设备重连/重新配对：旧 token 与旧隧道立即失效；
 * - 设备解绑：隧道 4001、设备 revoked、token 和探测全部拒绝。
 */
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { buildApp } from '../../app.ts';
import { closeDatabase, openDatabase } from '../../db/client.ts';
import { migrateDatabase } from '../../db/migrate.ts';
import { agents } from '../../db/schema.ts';
import { DeviceService } from './service.ts';

const AUTH = 'and4-device-token';
const headers = { 'x-daex-token': AUTH, 'content-type': 'application/json' };
const PUBLIC_KEY = 'and4-device-public-key-0123456789abcdef';

function tempDb(t: TestContext): { dir: string; path: string } {
  const dir = mkdtempSync(join(tmpdir(), 'daex-device-and4-'));
  t.after(() => {
    try {
      rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
    } catch {
      // Windows 句柄
    }
  });
  return { dir, path: join(dir, 'daex.db') };
}

async function pairDevice(
  app: ReturnType<typeof buildApp>,
  publicKey = PUBLIC_KEY,
): Promise<{ id: string; token: string }> {
  const pairing = await app.inject({ method: 'POST', url: '/api/devices/pairing', headers, payload: {} });
  assert.equal(pairing.statusCode, 201, pairing.body);
  const code = (pairing.json() as { code: string }).code;
  const paired = await app.inject({
    method: 'POST',
    url: '/api/devices/pair',
    headers: { 'content-type': 'application/json' },
    payload: { code, name: '办公室 PC', publicKey },
  });
  assert.equal(paired.statusCode, 201, paired.body);
  const body = paired.json() as { device: { id: string }; token: string };
  return { id: body.device.id, token: body.token };
}

function wait(ms = 150): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function openTunnel(
  base: string,
  token: string,
): Promise<{ ws: WebSocket; closed: Promise<number> }> {
  const ws = new WebSocket(`ws://${base}/api/devices/tunnel`, [`daex.device.${token}`]);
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

test('配对码一次性：同一码第二次 409；过期 410；重新配对轮换 token', (t) => {
  const { path } = tempDb(t);
  const handle = openDatabase(path);
  migrateDatabase(handle);
  let now = Date.UTC(2026, 11, 13, 0, 0, 0);
  t.after(() => closeDatabase(handle));
  const service = new DeviceService(handle, { now: () => now, pairingTtlMs: 60_000 });

  const { code } = service.createPairingCode({ ownerId: 'owner-1', teamId: null });
  const first = service.pair({ code, name: 'PC', publicKey: PUBLIC_KEY });
  assert.throws(
    () => service.pair({ code, name: 'PC', publicKey: PUBLIC_KEY }),
    (error: unknown) => (error as { code?: string }).code === 'CONFLICT',
  );

  const expired = service.createPairingCode({ ownerId: 'owner-1', teamId: null });
  now += 60_001;
  assert.throws(
    () => service.pair({ code: expired.code, name: 'PC', publicKey: `${PUBLIC_KEY}-2` }),
    (error: unknown) => (error as { code?: string }).code === 'PAIR_EXPIRED',
  );

  // 同一公钥重新配对：设备 id 不变，旧 token 立即失效并写入新 token。
  const second = service.createPairingCode({ ownerId: 'owner-1', teamId: null });
  const repaired = service.pair({ code: second.code, name: 'PC 2', publicKey: PUBLIC_KEY });
  assert.equal(repaired.device.id, first.device.id);
  assert.notEqual(repaired.token, first.token);
  assert.equal(service.authenticate(first.token), null);
  assert.ok(service.authenticate(repaired.token));
  assert.equal(service.list({ ownerId: 'owner-1' }).length, 1, '重复指纹不得产生第二台设备');
});

test('租约：连接与心跳分开，旧连接不能续租/结束新连接，过期即离线', (t) => {
  const { path } = tempDb(t);
  const handle = openDatabase(path);
  migrateDatabase(handle);
  let now = Date.UTC(2026, 11, 13, 1, 0, 0);
  t.after(() => closeDatabase(handle));
  const service = new DeviceService(handle, { now: () => now, leaseTtlMs: 1_000 });
  const { code } = service.createPairingCode({ ownerId: 'owner-1', teamId: null });
  const paired = service.pair({ code, name: 'PC', publicKey: PUBLIC_KEY });

  service.connect(paired.device.id, 'cn-1');
  let device = service.get(paired.device.id)!;
  assert.equal(device.status, 'online');
  assert.equal(device.connectionState, 'connected');
  assert.ok(device.leaseExpiresAt);

  now += 400;
  const beat = service.heartbeat(paired.device.id, {
    connectionId: 'cn-1',
    latencyMs: 12.4,
    resources: { cores: 8, totalMiB: 16384, freeMiB: 3072, busy: 0.25 },
    version: '1.2.3',
  });
  assert.equal(beat?.status, 'online');
  assert.equal(beat?.latencyMs, 12);
  const sample = handle.sqlite.prepare('SELECT resource_sample AS sample FROM device_leases WHERE device_id=?')
    .get(paired.device.id) as { sample: string };
  assert.deepEqual(JSON.parse(sample.sample), { cores: 8, totalMiB: 16384, freeMiB: 3072, busy: 0.25, at: now, connection: 'cn-1' });
  assert.equal(beat?.version, '1.2.3');
  const leaseAfterBeat = service.lease(paired.device.id)!;
  assert.equal(leaseAfterBeat.heartbeatAt, new Date(now).toISOString());
  assert.equal(leaseAfterBeat.expiresAt, new Date(now + 1_000).toISOString());

  // 新连接接手；旧连接的心跳和 close 都不能影响新租约。
  service.connect(paired.device.id, 'cn-2');
  assert.equal(service.heartbeat(paired.device.id, { connectionId: 'cn-1' }), null);
  assert.equal(service.disconnect(paired.device.id, 'cn-1'), false);
  assert.equal(service.get(paired.device.id)?.status, 'online');
  assert.equal(service.lease(paired.device.id)?.connectionId, 'cn-2');

  // 超过 TTL 后读接口立即推导离线；显式回收会落库。
  now += 1_001;
  device = service.get(paired.device.id)!;
  assert.equal(device.status, 'offline');
  assert.equal(device.connectionState, 'disconnected');
  assert.equal(service.expireLeases(), 1);
  assert.equal(service.lease(paired.device.id)?.state, 'disconnected');
  assert.equal(
    (handle.sqlite.prepare('SELECT status FROM devices WHERE id = ?').get(paired.device.id) as { status: string })
      .status,
    'offline',
  );

  service.connect(paired.device.id, 'cn-3');
  assert.equal(service.disconnect(paired.device.id, 'cn-3', 1000, 'client stopped'), true);
  assert.equal(service.get(paired.device.id)?.status, 'offline');

  // 解绑后迟到的心跳不能把租约/连接状态改回 online。
  service.connect(paired.device.id, 'cn-4');
  const revoked = service.revoke(paired.device.id);
  assert.equal(revoked.status, 'revoked');
  assert.equal(revoked.connectionState, 'disconnected');
  assert.equal(service.heartbeat(paired.device.id, { connectionId: 'cn-4' }), null);
  assert.equal(service.lease(paired.device.id)?.state, 'disconnected');
});

test('PC 在线但智能体掉线：设备保持 online，Agent 立即 offline；能力快照含模型', (t) => {
  const { path } = tempDb(t);
  const seed = openDatabase(path);
  migrateDatabase(seed);
  closeDatabase(seed);
  const app = buildApp({
    env: { AUTH_TOKEN: AUTH, DAEX_DB_PATH: path, LOG_LEVEL: 'silent' },
  });
  let deviceId = '';
  t.after(async () => {
    await app.close();
  });

  return (async () => {
    await app.listen({ port: 0, host: '127.0.0.1' });
    const address = app.server.address();
    assert.ok(address && typeof address === 'object');
    const base = `127.0.0.1:${address.port}`;
    const paired = await pairDevice(app);
    deviceId = paired.id;
    const { ws } = await openTunnel(base, paired.token);
    t.after(() => ws.close());
    await wait();

    // 设备 online，但绑定 Agent 的最后心跳已过期 → Agent offline。
    const db = openDatabase(path);
    db.db
      .insert(agents)
      .values({
        id: 'agent-remote-dsh',
        name: '远程 DSH',
        status: 'offline',
        adapterType: 'dsh',
        scope: 'remote',
        deviceId,
        health: 'connected',
        lastHeartbeatAt: new Date(Date.now() - 10 * 60_000).toISOString(),
        availableModels: '["configured-model"]',
      })
      .run();
    closeDatabase(db);

    const onlineDevice = await app.inject({ method: 'GET', url: `/api/devices/${deviceId}`, headers });
    assert.equal(onlineDevice.json().status, 'online');
    assert.equal(onlineDevice.json().connectionState, 'connected');

    const agentOffline = await app.inject({
      method: 'GET',
      url: `/api/agents/status?deviceId=${encodeURIComponent(deviceId)}`,
      headers,
    });
    assert.equal(agentOffline.statusCode, 200, agentOffline.body);
    assert.equal(agentOffline.json().items[0]?.status, 'offline');

    // PC 上报“DSH 已连接”，并暴露可选模型：设备心跳不变，Agent 转为 idle。
    ws.send(
      JSON.stringify({
        type: 'heartbeat',
        latencyMs: 8,
        version: '1.0.0',
        agents: [
          {
            kind: 'dsh',
            installed: true,
            version: '0.9.0',
            login: 'logged-in',
            models: ['deepseek-v4.1-flash'],
            concurrency: 4,
            status: 'ok',
          },
        ],
      }),
    );
    await wait();

    const agentIdle = await app.inject({
      method: 'GET',
      url: `/api/agents/status?deviceId=${encodeURIComponent(deviceId)}`,
      headers,
    });
    assert.equal(agentIdle.json().items[0]?.status, 'idle', agentIdle.body);

    const check = openDatabase(path);
    const capabilities = new DeviceService(check).listAgentCapabilities(deviceId);
    closeDatabase(check);
    assert.equal(capabilities.length, 1);
    assert.equal(capabilities[0]?.kind, 'dsh');
    assert.equal(capabilities[0]?.agentId, 'agent-remote-dsh');
    assert.equal(capabilities[0]?.ownerId, 'dashboard');
    assert.deepEqual(capabilities[0]?.models, ['deepseek-v4.1-flash', 'configured-model']);
    assert.equal(capabilities[0]?.connectionState, 'connected');

    // 快照里消失 = 智能体掉线：设备仍 online，但 Agent 立即 offline（不等 120s）。
    ws.send(JSON.stringify({ type: 'heartbeat', agents: [] }));
    await wait();
    const deviceStillOnline = await app.inject({ method: 'GET', url: `/api/devices/${deviceId}`, headers });
    assert.equal(deviceStillOnline.json().status, 'online');
    const agentDropped = await app.inject({
      method: 'GET',
      url: `/api/agents/status?deviceId=${encodeURIComponent(deviceId)}`,
      headers,
    });
    assert.equal(agentDropped.json().items[0]?.status, 'offline', agentDropped.body);

    const check2 = openDatabase(path);
    assert.equal(new DeviceService(check2).listAgentCapabilities(deviceId)[0]?.connectionState, 'offline');
    closeDatabase(check2);

    // 解绑：隧道 4001，设备 revoked，旧 token 不能再鉴权。
    const closed = new Promise<number>((resolve) => {
      ws.addEventListener('close', (event) => resolve((event as unknown as { code: number }).code));
    });
    const revoked = await app.inject({
      method: 'POST',
      url: `/api/devices/${deviceId}/revoke`,
      headers,
      payload: {},
    });
    assert.equal(revoked.statusCode, 200, revoked.body);
    assert.equal(revoked.json().device.status, 'revoked');
    assert.equal(revoked.json().disconnected, true);
    assert.equal(await Promise.race([closed, wait(1000).then(() => -1)]), 4001);
    const reused = new WebSocket(`ws://${base}/api/devices/tunnel`, [`daex.device.${paired.token}`]);
    const reusedCode = await new Promise<number>((resolve) => {
      reused.addEventListener('close', (event) => resolve((event as unknown as { code: number }).code));
    });
    assert.equal(reusedCode, 4001, '吊销后的旧 token 不能再建立隧道');
    const after = await app.inject({ method: 'GET', url: `/api/devices/${deviceId}`, headers });
    assert.equal(after.json().status, 'revoked');
  })();
});

test('旧设备重连：同 fingerprint 重新配对立即关闭旧隧道并轮换 token', async (t) => {  const { path } = tempDb(t);
  const seed = openDatabase(path);
  migrateDatabase(seed);
  closeDatabase(seed);
  const app = buildApp({
    env: { AUTH_TOKEN: AUTH, DAEX_DB_PATH: path, LOG_LEVEL: 'silent' },
  });
  await app.listen({ port: 0, host: '127.0.0.1' });
  const address = app.server.address();
  assert.ok(address && typeof address === 'object');
  const base = `127.0.0.1:${address.port}`;
  t.after(async () => app.close());

  const first = await pairDevice(app);
  const oldTunnel = await openTunnel(base, first.token);
  await wait();
  assert.equal(
    (await app.inject({ method: 'GET', url: `/api/devices/${first.id}`, headers })).json().status,
    'online',
  );

  // 同一公钥 + 新配对码 → 同一设备 id、新 token；旧隧道必须 4001 关闭。
  const second = await pairDevice(app);
  assert.equal(second.id, first.id);
  assert.notEqual(second.token, first.token);
  assert.equal(await Promise.race([oldTunnel.closed, wait(1000).then(() => -1)]), 4001);

  // 旧 token 已不可用；新 token 可重新建立隧道，设备恢复 online。
  const rejectedOld = new WebSocket(`ws://${base}/api/devices/tunnel`, [`daex.device.${first.token}`]);
  const oldCode = await new Promise<number>((resolve) => {
    rejectedOld.addEventListener('close', (event) => resolve((event as unknown as { code: number }).code));
  });
  assert.equal(oldCode, 4001);

  const newTunnel = await openTunnel(base, second.token);
  t.after(() => newTunnel.ws.close());
  await wait();
  const device = await app.inject({ method: 'GET', url: `/api/devices/${first.id}`, headers });
  assert.equal(device.json().status, 'online');
  const list = await app.inject({ method: 'GET', url: '/api/devices', headers });
  assert.equal(list.json().items.length, 1, '重配不得产生第二台设备');
});

test('同 token 重连：新连接替换旧连接，旧连接 4001 停止，设备保持在线', async (t) => {
  const { path } = tempDb(t);
  const seed = openDatabase(path);
  migrateDatabase(seed);
  closeDatabase(seed);
  const app = buildApp({
    env: { AUTH_TOKEN: AUTH, DAEX_DB_PATH: path, LOG_LEVEL: 'silent' },
  });
  await app.listen({ port: 0, host: '127.0.0.1' });
  const address = app.server.address();
  assert.ok(address && typeof address === 'object');
  const base = `127.0.0.1:${address.port}`;
  t.after(async () => app.close());

  const paired = await pairDevice(app);
  const first = await openTunnel(base, paired.token);
  const second = await openTunnel(base, paired.token);
  t.after(() => second.ws.close());
  assert.equal(await Promise.race([first.closed, wait(1000).then(() => -1)]), 4001);
  await wait();
  const device = await app.inject({ method: 'GET', url: `/api/devices/${paired.id}`, headers });
  assert.equal(device.json().status, 'online');
  assert.equal(device.json().connectionState, 'connected');
  const list = await app.inject({ method: 'GET', url: '/api/devices', headers });
  assert.equal(list.json().tunnels, 1, '同一设备只保留一个有效隧道');
});

test('owner/team 归属：未指定团队时可见全部成员团队设备，移除成员后立即不可见', async (t) => {
  const { path } = tempDb(t);
  const seed = openDatabase(path);
  migrateDatabase(seed);
  closeDatabase(seed);
  const app = buildApp({
    env: { AUTH_TOKEN: AUTH, DAEX_DB_PATH: path, LOG_LEVEL: 'silent' },
    auth: { secret: 'and4-test-secret' },
  });
  t.after(async () => app.close());

  const registered = await app.inject({
    method: 'POST',
    url: '/api/auth/register',
    headers: { 'content-type': 'application/json' },
    payload: { email: 'and4-owner@example.com', name: 'Owner', password: 'Passw0rd!1234' },
  });
  assert.equal(registered.statusCode, 201, registered.body);
  const userId = (registered.json() as { user: { id: string } }).user.id;
  const db = openDatabase(path);
  db.sqlite.prepare('UPDATE users SET email_verified = 1 WHERE id = ?').run(userId);
  db.sqlite.prepare("INSERT INTO teams (id, name, key) VALUES ('team-and4', 'AND4', 'AND4')").run();
  db.sqlite
    .prepare("INSERT INTO memberships (team_id, user_id, role, created_at, updated_at) VALUES ('team-and4', ?, 'owner', ?, ?)")
    .run(userId, new Date().toISOString(), new Date().toISOString());
  closeDatabase(db);

  const login = await app.inject({
    method: 'POST',
    url: '/api/auth/login',
    headers: { 'content-type': 'application/json' },
    payload: { email: 'and4-owner@example.com', password: 'Passw0rd!1234' },
  });
  assert.equal(login.statusCode, 200, login.body);
  const bearer = {
    authorization: `Bearer ${(login.json() as { tokens: { accessToken: string } }).tokens.accessToken}`,
    'content-type': 'application/json',
    'x-daex-team': 'team-and4',
  };

  const pairing = await app.inject({ method: 'POST', url: '/api/devices/pairing', headers: bearer, payload: {} });
  assert.equal(pairing.statusCode, 201, pairing.body);
  const code = (pairing.json() as { code: string }).code;
  const paired = await app.inject({
    method: 'POST',
    url: '/api/devices/pair',
    headers: { 'content-type': 'application/json' },
    payload: { code, name: 'Team PC', publicKey: `${PUBLIC_KEY}-team` },
  });
  assert.equal(paired.statusCode, 201, paired.body);
  const deviceId = (paired.json() as { device: { id: string } }).device.id;

  const noTeamHeader = { authorization: bearer.authorization };
  const visible = await app.inject({ method: 'GET', url: '/api/devices', headers: noTeamHeader });
  assert.equal(visible.statusCode, 200, visible.body);
  assert.ok(
    (visible.json() as { items: Array<{ id: string }> }).items.some((item) => item.id === deviceId),
    '未指定团队时应从 membership 推导可见团队',
  );

  const db2 = openDatabase(path);
  db2.sqlite.prepare("DELETE FROM memberships WHERE team_id = 'team-and4' AND user_id = ?").run(userId);
  closeDatabase(db2);
  const hidden = await app.inject({ method: 'GET', url: '/api/devices', headers: noTeamHeader });
  assert.equal(hidden.statusCode, 200, hidden.body);
  assert.equal(
    (hidden.json() as { items: Array<{ id: string }> }).items.some((item) => item.id === deviceId),
    false,
    '移除团队后设备权限立即收回',
  );
});
