import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { buildApp } from '../../app.ts';
import { closeDatabase, openDatabase, type DbHandle } from '../../db/client.ts';
import { migrateDatabase } from '../../db/migrate.ts';
import { DeviceService } from './service.ts';

const AUTH = 'device-token';
const headers = { 'x-daex-token': AUTH, 'content-type': 'application/json' };
const PUBLIC_KEY = 'ed25519-public-key-0123456789abcdefghijklmnop';

function tempDb(t: TestContext): { path: string; handle: DbHandle } {
  const dir = mkdtempSync(join(tmpdir(), 'daex-device-'));
  const path = join(dir, 'daex.db');
  const handle = openDatabase(path);
  migrateDatabase(handle);
  handle.sqlite.prepare("INSERT INTO teams (id, name, key) VALUES ('team-1','Daex','DCL')").run();
  t.after(() => {
    try {
      closeDatabase(handle);
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    } catch {
      // Windows 句柄延迟
    }
  });
  return { path, handle };
}

function appWith(t: TestContext, extra: Parameters<typeof buildApp>[0] = {}) {
  const { path } = tempDb(t);
  return buildApp({
    env: { AUTH_TOKEN: AUTH, DAEX_DB_PATH: path, LOG_LEVEL: 'silent' },
    ...extra,
  });
}

async function pairDevice(
  app: ReturnType<typeof buildApp>,
): Promise<{ deviceId: string; token: string; code: string }> {
  const pairing = await app.inject({ method: 'POST', url: '/api/devices/pairing', headers, payload: {} });
  assert.equal(pairing.statusCode, 201, pairing.body);
  const code = (pairing.json() as { code: string }).code;
  const paired = await app.inject({
    method: 'POST',
    url: '/api/devices/pair',
    headers: { 'content-type': 'application/json' },
    payload: { code, name: '书房 Mac', publicKey: PUBLIC_KEY },
  });
  assert.equal(paired.statusCode, 201, paired.body);
  const body = paired.json() as { device: { id: string }; token: string };
  return { deviceId: body.device.id, token: body.token, code };
}

test('配对码：5 分钟过期、一次性；配对后设备 offline，token 可鉴权', (t) => {
  const { path } = tempDb(t);
  let now = Date.UTC(2026, 0, 1, 0, 0, 0);
  const handle = openDatabase(path);
  t.after(() => closeDatabase(handle));
  const service = new DeviceService(handle, { now: () => now, pairingTtlMs: 5 * 60_000 });

  const { code, expiresAt } = service.createPairingCode();
  assert.equal(code.length, 8);
  assert.equal(new Date(expiresAt).getTime() - now, 5 * 60_000);

  // 4:59 仍可用
  now += 4 * 60_000 + 59_000;
  const paired = service.pair({ code, name: '设备 A', publicKey: PUBLIC_KEY });
  assert.equal(paired.device.status, 'offline');
  assert.equal(service.list().length, 1);

  // 同一配对码再次使用 → 409
  assert.throws(
    () => service.pair({ code, name: '设备 A', publicKey: PUBLIC_KEY }),
    (error: unknown) => (error as { code?: string }).code === 'CONFLICT',
  );

  // token 可用于隧道鉴权；吊销后不可
  assert.ok(service.authenticate(paired.token));
  service.revoke(paired.device.id);
  assert.equal(service.authenticate(paired.token), null);
  assert.equal(service.get(paired.device.id)?.status, 'revoked');
});

test('配对码过期（>5 分钟）→ 410 PAIR_EXPIRED', (t) => {
  const { path } = tempDb(t);
  let now = Date.UTC(2026, 0, 1, 0, 0, 0);
  const handle = openDatabase(path);
  t.after(() => closeDatabase(handle));
  const service = new DeviceService(handle, { now: () => now, pairingTtlMs: 5 * 60_000 });
  const { code } = service.createPairingCode();
  now += 5 * 60_000 + 1;
  assert.throws(
    () => service.pair({ code, name: '设备 B', publicKey: PUBLIC_KEY }),
    (error: unknown) => (error as { code?: string }).code === 'PAIR_EXPIRED',
  );
});

test('REST：配对（无需 dashboard token）→ 列表 → 吊销', async (t) => {
  const app = appWith(t);
  t.after(async () => app.close());

  const pairing = await app.inject({ method: 'POST', url: '/api/devices/pairing', headers, payload: {} });
  assert.equal(pairing.statusCode, 201, pairing.body);
  const code = (pairing.json() as { code: string }).code;

  // 设备侧没有 x-daex-token，仅凭配对码
  const paired = await app.inject({
    method: 'POST',
    url: '/api/devices/pair',
    headers: { 'content-type': 'application/json' },
    payload: { code, name: '远程设备', publicKey: PUBLIC_KEY },
  });
  assert.equal(paired.statusCode, 201, paired.body);
  const body = paired.json() as { device: { id: string; status: string }; token: string };
  assert.equal(body.device.status, 'offline');
  assert.ok(body.token.length >= 32);

  const list = await app.inject({ method: 'GET', url: '/api/devices', headers });
  assert.equal(list.statusCode, 200);
  assert.equal(list.json().items.length, 1);
  assert.equal(list.json().tunnels, 0);

  const revoked = await app.inject({
    method: 'POST',
    url: `/api/devices/${body.device.id}/revoke`,
    headers,
    payload: {},
  });
  assert.equal(revoked.statusCode, 200, revoked.body);
  assert.equal(revoked.json().device.status, 'revoked');
  assert.equal(revoked.json().disconnected, false, '没有隧道连接时 disconnected=false');

  const expired = await app.inject({
    method: 'POST',
    url: '/api/devices/pair',
    headers: { 'content-type': 'application/json' },
    payload: { code, name: '再次', publicKey: PUBLIC_KEY },
  });
  assert.equal(expired.statusCode, 409, expired.body);
});

test('WSS 隧道：上线/心跳（延迟+版本）/吊销立即 4001 断开', async (t) => {
  const app = appWith(t, { devices: { pairingTtlMs: 5 * 60_000 } });
  await app.listen({ port: 0, host: '127.0.0.1' });
  t.after(async () => app.close());
  const address = app.server.address();
  assert.ok(address && typeof address === 'object');
  const base = `127.0.0.1:${address.port}`;

  const { deviceId, token } = await pairDevice(app);
  // device token 不进 URL；凭证走 Sec-WebSocket-Protocol
  const ws = new WebSocket(`ws://${base}/api/devices/tunnel`, [`daex.device.${token}`]);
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

  // 200ms 内设备应在线
  await new Promise((resolve) => setTimeout(resolve, 200));
  const online = await app.inject({ method: 'GET', url: `/api/devices/${deviceId}`, headers });
  assert.equal(online.json().status, 'online');

  // 心跳上报延迟与版本
  ws.send(JSON.stringify({ type: 'heartbeat', latencyMs: 12, version: '0.1.0' }));
  await new Promise((resolve) => setTimeout(resolve, 200));
  const beat = await app.inject({ method: 'GET', url: `/api/devices/${deviceId}`, headers });
  assert.equal(beat.json().latencyMs, 12);
  assert.equal(beat.json().version, '0.1.0');
  assert.equal(beat.json().status, 'online');

  // 吊销 → 4001 立即断开，状态 revoked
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
  const code = await Promise.race([
    closed,
    new Promise<number>((_, reject) => setTimeout(() => reject(new Error('吊销未断开')), 2_000)),
  ]);
  assert.equal(code, 4001);
  const after = await app.inject({ method: 'GET', url: `/api/devices/${deviceId}`, headers });
  assert.equal(after.json().status, 'revoked');

  // 吊销后的 token（子协议）不能建立隧道
  const rejected = new WebSocket(`ws://${base}/api/devices/tunnel`, [`daex.device.${token}`]);
  const rejectCode = await new Promise<number>((resolve) => {
    rejected.addEventListener('close', (event) => resolve((event as unknown as { code: number }).code));
  });
  assert.equal(rejectCode, 4001);
});