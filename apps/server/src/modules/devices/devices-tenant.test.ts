import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { closeDatabase, openDatabase } from '../../db/client.ts';
import { migrateDatabase } from '../../db/migrate.ts';
import { DeviceError, DeviceService, type DeviceScope } from './service.ts';
import { TunnelTicketStore } from './tunnel.ts';

function setup() {
  const handle = openDatabase(':memory:');
  migrateDatabase(handle);
  return { handle, service: new DeviceService(handle) };
}

const PUBLIC_KEY = 'pk_test_0123456789abcdef0123456789abcdef';

test('设备归属隔离：team A 看不到/吊销不了 team B 的设备', () => {
  const { handle, service } = setup();
  try {
    const codeA = service.createPairingCode({ ownerId: 'user-a', teamId: 'team-a' });
    const a = service.pair({ code: codeA.code, name: 'A 设备', publicKey: PUBLIC_KEY });
    const codeB = service.createPairingCode({ ownerId: 'user-b', teamId: 'team-b' });
    const b = service.pair({ code: codeB.code, name: 'B 设备', publicKey: `${PUBLIC_KEY}-b` });

    const scopeA: DeviceScope = { ownerId: 'user-a', teamId: 'team-a' };
    const scopeB: DeviceScope = { ownerId: 'user-b', teamId: 'team-b' };

    assert.deepEqual(
      service.list(scopeA).map((device) => device.id),
      [a.device.id],
    );
    assert.equal(service.get(b.device.id, scopeA), null, '跨团队 get 必须不可见');
    assert.throws(
      () => service.revoke(b.device.id, scopeA),
      (error: unknown) => error instanceof DeviceError && error.status === 404,
      '跨团队吊销必须 404',
    );
    assert.deepEqual(
      service.list(scopeB).map((device) => device.id),
      [b.device.id],
    );
    // dashboard 全局管理员可见全部
    assert.equal(service.list({ ownerId: 'dashboard', teamId: null, global: true }).length, 2);
  } finally {
    closeDatabase(handle);
  }
});

test('重新配对：同一 fingerprint 用 team B 配对码后归属改为 team B', () => {
  const { handle, service } = setup();
  try {
    const first = service.createPairingCode({ ownerId: 'user-a', teamId: 'team-a' });
    const paired = service.pair({ code: first.code, name: '原设备', publicKey: PUBLIC_KEY });
    assert.equal(paired.device.teamId, 'team-a');

    const second = service.createPairingCode({ ownerId: 'user-b', teamId: 'team-b' });
    const repaired = service.pair({ code: second.code, name: '重配', publicKey: PUBLIC_KEY });
    assert.equal(repaired.device.id, paired.device.id, '同一 fingerprint 复用设备记录');
    assert.equal(repaired.device.teamId, 'team-b', '重配后必须更新 team 归属');
    assert.equal(repaired.device.ownerId, 'user-b');
  } finally {
    closeDatabase(handle);
  }
});

test('tunnel ticket：CSPRNG 随机且不重复', () => {
  const store = new TunnelTicketStore();
  const first = store.issue('device-1');
  const second = store.issue('device-1');
  assert.match(first.ticket, /^tk_[A-Za-z0-9_-]{20,}$/);
  assert.notEqual(first.ticket, second.ticket);
  assert.equal(store.consume(first.ticket), 'device-1');
  assert.equal(store.consume(first.ticket), null, 'ticket 一次性');
});
test('API：manager A 列表/吊销不到 team B 设备（404）', async () => {
  const { buildApp } = await import('../../app.ts');
  const dir = mkdtempSync(join(tmpdir(), 'daex-device-'));
  const dbPath = join(dir, 'devices.db');
  const handle = openDatabase(dbPath);
  migrateDatabase(handle);
  const service = new DeviceService(handle);
  const codeA = service.createPairingCode({ ownerId: 'user-a', teamId: 'team-a' });
  const a = service.pair({ code: codeA.code, name: 'A', publicKey: PUBLIC_KEY });
  const codeB = service.createPairingCode({ ownerId: 'user-b', teamId: 'team-b' });
  const b = service.pair({ code: codeB.code, name: 'B', publicKey: `${PUBLIC_KEY}-b` });

  const app = buildApp({
    env: { AUTH_TOKEN: 'dev-token', LOG_LEVEL: 'silent', DB_PATH: dbPath },
    devices: {
      authorize: (request: { headers: Record<string, unknown> }) => {
        const header = request.headers['x-test-manager'];
        if (header === 'a') return { ownerId: 'user-a', teamId: 'team-a' };
        if (header === 'b') return { ownerId: 'user-b', teamId: 'team-b' };
        return null;
      },
    } as never,
  });
  try {
    const headers = { 'x-daex-token': 'dev-token', 'x-test-manager': 'a' };
    const list = await app.inject({ method: 'GET', url: '/api/devices', headers });
    assert.equal(list.statusCode, 200);
    assert.deepEqual(
      (list.json() as { items: Array<{ id: string }> }).items.map((item) => item.id),
      [a.device.id],
    );

    const foreign = await app.inject({ method: 'POST', url: `/api/devices/${b.device.id}/revoke`, headers });
    assert.equal(foreign.statusCode, 404, '跨团队吊销必须 404');
    const mine = await app.inject({ method: 'POST', url: `/api/devices/${a.device.id}/revoke`, headers });
    assert.equal(mine.statusCode, 200);
  } finally {
    await app.close();
    closeDatabase(handle);
  }
});

test('JWT + x-daex-team：只能管理所属 team 的设备（真实 HTTP）', async () => {
  const { buildApp } = await import('../../app.ts');
  const { mkdtempSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const dir = mkdtempSync(join(tmpdir(), 'daex-jwt-device-'));
  const dbPath = join(dir, 'jwt.db');
  const handle = openDatabase(dbPath);
  migrateDatabase(handle);

  const app = buildApp({
    env: { AUTH_TOKEN: 'dev-token', LOG_LEVEL: 'silent', DB_PATH: dbPath },
    auth: { secret: 'test-secret' },
  });
  try {
    const register = async (email: string, name: string) => {
      const created = await app.inject({
        method: 'POST',
        url: '/api/auth/register',
        headers: { 'content-type': 'application/json' },
        payload: { email, name, password: 'Passw0rd!1234' },
      });
      assert.equal(created.statusCode, 201, created.body);
      const userId = (created.json() as { user: { id: string } }).user.id;
      handle.sqlite.prepare('UPDATE users SET email_verified = 1 WHERE id = ?').run(userId);
      const login = await app.inject({
        method: 'POST',
        url: '/api/auth/login',
        headers: { 'content-type': 'application/json' },
        payload: { email, password: 'Passw0rd!1234' },
      });
      assert.equal(login.statusCode, 200, login.body);
      const token = (login.json() as { tokens: { accessToken: string } }).tokens.accessToken;
      return { userId, token };
    };

    const userA = await register('a@example.com', 'A');
    const userB = await register('b@example.com', 'B');

    for (const [tid, uid] of ([
      ['team-a', userA.userId],
      ['team-b', userB.userId],
    ] as Array<[string, string]>)) {
      handle.sqlite.prepare("insert into teams (id, name, key) values (?, ?, ?)").run(tid, tid, tid.toUpperCase());
      handle.sqlite
        .prepare("insert into memberships (team_id, user_id, role, created_at, updated_at) values (?, ?, 'owner', ?, ?)")
        .run(tid, uid, new Date().toISOString(), new Date().toISOString());
    }

    const service = new DeviceService(handle);
    const codeA = service.createPairingCode({ ownerId: userA.userId, teamId: 'team-a' });
    const devA = service.pair({ code: codeA.code, name: 'A 设备', publicKey: PUBLIC_KEY });
    const codeB = service.createPairingCode({ ownerId: userB.userId, teamId: 'team-b' });
    const devB = service.pair({ code: codeB.code, name: 'B 设备', publicKey: `${PUBLIC_KEY}-b` });

    const headersA = { authorization: `Bearer ${userA.token}`, 'x-daex-team': 'team-a' };
    const listA = await app.inject({ method: 'GET', url: '/api/devices', headers: headersA });
    assert.equal(listA.statusCode, 200, listA.body);
    assert.deepEqual(
      (listA.json() as { items: Array<{ id: string }> }).items.map((item) => item.id),
      [devA.device.id],
      'team A 成员应看到 team A 设备，且看不到 team B',
    );

    const spoofB = await app.inject({
      method: 'GET',
      url: '/api/devices',
      headers: { ...headersA, 'x-daex-team': 'team-b' },
    });
    // 非成员：要么直接 403，要么退回个人 scope（列表里绝不能出现 B 设备）。
    assert.ok([200, 403].includes(spoofB.statusCode), `unexpected ${spoofB.statusCode}`);
    if (spoofB.statusCode === 200) {
      assert.equal(
        (spoofB.json() as { items: Array<{ id: string }> }).items.some((item) => item.id === devB.device.id),
        false,
        '非 team B 成员不能靠伪造 header 看到 B 设备',
      );
    }

    const revokeB = await app.inject({
      method: 'POST',
      url: `/api/devices/${devB.device.id}/revoke`,
      headers: { ...headersA, 'x-daex-team': 'team-b' },
    });
    assert.ok([403, 404].includes(revokeB.statusCode), `跨团队吊销必须 403/404，实际 ${revokeB.statusCode}`);
  } finally {
    await app.close();
    closeDatabase(handle);
  }
});
