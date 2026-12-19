import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { buildApp } from '../../app.ts';
import { closeDatabase, openDatabase } from '../../db/client.ts';
import { migrateDatabase } from '../../db/migrate.ts';

const AUTH = 'device-token';
const headers = { 'x-daex-token': AUTH, 'content-type': 'application/json' };
const PUBLIC_KEY = 'security-device-key-0123456789abcdef';

function appWith(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'daex-device-sec-'));
  const path = join(dir, 'daex.db');
  const handle = openDatabase(path);
  migrateDatabase(handle);
  closeDatabase(handle);
  const app = buildApp({ env: { AUTH_TOKEN: AUTH, DAEX_DB_PATH: path, LOG_LEVEL: 'silent' } });
  t.after(async () => {
    await app.close();
    try {
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    } catch {
      // Windows 句柄
    }
  });
  return { app, path };
}

async function pairDevice(app: ReturnType<typeof buildApp>): Promise<{ deviceId: string; token: string }> {
  const pairing = await app.inject({ method: 'POST', url: '/api/devices/pairing', headers, payload: {} });
  assert.equal(pairing.statusCode, 201, pairing.body);
  const code = (pairing.json() as { code: string }).code;
  const paired = await app.inject({
    method: 'POST',
    url: '/api/devices/pair',
    headers: { 'content-type': 'application/json' },
    payload: { code, name: '安全测试设备', publicKey: PUBLIC_KEY },
  });
  assert.equal(paired.statusCode, 201, paired.body);
  const body = paired.json() as { device: { id: string }; token: string };
  return { deviceId: body.device.id, token: body.token };
}

test('管理接口未鉴权 → 401；用户 JWT 可访问且设备归属用户', async (t) => {
  const { app, path } = appWith(t);

  for (const request of [
    { method: 'GET' as const, url: '/api/devices' },
    { method: 'GET' as const, url: '/api/devices/whatever' },
    { method: 'POST' as const, url: '/api/devices/whatever/revoke', payload: {} },
    { method: 'POST' as const, url: '/api/devices/pairing', payload: {} },
  ]) {
    const res = await app.inject(request);
    assert.equal(res.statusCode, 401, `${request.method} ${request.url}: ${res.body}`);
    assert.equal(res.json().error.code, 'UNAUTHORIZED');
  }

  const registered = await app.inject({
    method: 'POST',
    url: '/api/auth/register',
    headers: { 'content-type': 'application/json' },
    payload: { email: 'device-owner@example.com', name: 'Owner', password: 'Passw0rd!' },
  });
  assert.equal(registered.statusCode, 201, registered.body);
  const user = registered.json() as { user: { id: string } };
  const db = openDatabase(path);
  db.sqlite.prepare('UPDATE users SET email_verified = 1 WHERE id = ?').run(user.user.id);
  closeDatabase(db);
  const login = await app.inject({
    method: 'POST',
    url: '/api/auth/login',
    headers: { 'content-type': 'application/json' },
    payload: { email: 'device-owner@example.com', password: 'Passw0rd!' },
  });
  assert.equal(login.statusCode, 200, login.body);
  const tokens = login.json() as { tokens: { accessToken: string } };
  const bearer = { authorization: `Bearer ${tokens.tokens.accessToken}`, 'content-type': 'application/json' };

  const list = await app.inject({ method: 'GET', url: '/api/devices', headers: bearer });
  assert.equal(list.statusCode, 200, list.body);

  const pairing = await app.inject({ method: 'POST', url: '/api/devices/pairing', headers: bearer, payload: {} });
  assert.equal(pairing.statusCode, 201, pairing.body);
  const code = (pairing.json() as { code: string }).code;
  const paired = await app.inject({
    method: 'POST',
    url: '/api/devices/pair',
    headers: { 'content-type': 'application/json' },
    payload: { code, name: '用户设备', publicKey: PUBLIC_KEY },
  });
  const device = paired.json().device as { ownerId: string; teamId: string | null };
  assert.equal(device.ownerId, user.user.id);
  assert.equal(device.teamId, null);

  const staticPairing = await app.inject({ method: 'POST', url: '/api/devices/pairing', headers, payload: {} });
  assert.equal((staticPairing.json() as { code: string }).code.length, 8);
  const staticCode = (staticPairing.json() as { code: string }).code;
  const staticPaired = await app.inject({
    method: 'POST',
    url: '/api/devices/pair',
    headers: { 'content-type': 'application/json' },
    payload: { code: staticCode, name: 'Dashboard 设备', publicKey: 'dashboard-key-0123456789abcdefgh' },
  });
  assert.equal((staticPaired.json().device as { ownerId: string }).ownerId, 'dashboard');
});

test('URL 带 device token 被拒；无凭证 4001；短时 ticket 一次性', async (t) => {
  const { app } = appWith(t);
  await app.listen({ port: 0, host: '127.0.0.1' });
  const address = app.server.address();
  assert.ok(address && typeof address === 'object');
  const base = `127.0.0.1:${address.port}`;
  const { token } = await pairDevice(app);

  const closeCode = (url: string): Promise<number> =>
    new Promise((resolve, reject) => {
      const ws = new WebSocket(url);
      const timer = setTimeout(() => reject(new Error('等待关闭超时')), 5_000);
      ws.addEventListener('close', (event) => {
        clearTimeout(timer);
        resolve((event as unknown as { code: number }).code);
      });
      ws.addEventListener('error', () => undefined);
    });

  assert.equal(await closeCode(`ws://${base}/api/devices/tunnel?token=${token}`), 4001);
  assert.equal(await closeCode(`ws://${base}/api/devices/tunnel`), 4001);

  const ticketRes = await app.inject({
    method: 'POST',
    url: '/api/devices/tunnel-ticket',
    headers: { authorization: `Bearer ${token}` },
    payload: {},
  });
  assert.equal(ticketRes.statusCode, 201, ticketRes.body);
  const issued = ticketRes.json() as { ticket: string; expiresAt: string };
  assert.ok(issued.ticket.length > 8);
  assert.ok(issued.expiresAt);

  const opened = new Promise<boolean>((resolve, reject) => {
    const ws = new WebSocket(`ws://${base}/api/devices/tunnel?ticket=${encodeURIComponent(issued.ticket)}`);
    const timer = setTimeout(() => reject(new Error('ticket 连接超时')), 5_000);
    ws.addEventListener('open', () => {
      clearTimeout(timer);
      resolve(true);
      ws.close();
    });
    ws.addEventListener('error', () => {
      clearTimeout(timer);
      reject(new Error('ticket 连接失败'));
    });
  });
  assert.equal(await opened, true);

  assert.equal(
    await closeCode(`ws://${base}/api/devices/tunnel?ticket=${encodeURIComponent(issued.ticket)}`),
    4001,
  );
});