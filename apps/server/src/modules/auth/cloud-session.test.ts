import assert from 'node:assert/strict';
import test from 'node:test';
import {
  CloudSessionError,
  CloudTokenManager,
  MemoryCloudSessionBridge,
  ProcessCloudSessionBridge,
  type CloudTokens,
} from './cloud-session.ts';
import { ProcessDeviceCredentialBridge } from '../cloud/device-credentials.ts';

const CENTRAL = 'https://www.daxe.online';
const BASE_NOW = Date.parse('2026-06-01T00:00:00.000Z');

function tokens(overrides: Partial<CloudTokens> = {}): CloudTokens {
  return {
    accessToken: 'cloud-access-old-0001',
    refreshToken: 'cloud-refresh-old-0001',
    expiresAt: new Date(BASE_NOW + 600_000).toISOString(),
    tokenType: 'Bearer',
    ...overrides,
  };
}

function refreshResponse(accessToken: string, refreshToken: string): Response {
  return Response.json({
    tokens: { accessToken, refreshToken, tokenType: 'Bearer', expiresIn: 900 },
  });
}

test('900 秒临期并发刷新只发出一次 /api/auth/refresh，并原子回写新双令牌', async () => {
  const now = BASE_NOW;
  const bridge = new MemoryCloudSessionBridge();
  bridge.tokens = tokens({ expiresAt: new Date(now + 30_000).toISOString() });
  const calls: string[] = [];
  const manager = new CloudTokenManager({
    centralBase: CENTRAL,
    bridge,
    now: () => now,
    fetchImpl: async (url, init) => {
      calls.push(String(url));
      assert.equal(String(url), `${CENTRAL}/api/auth/refresh`);
      assert.deepEqual(JSON.parse(String(init?.body)), {
        refreshToken: 'cloud-refresh-old-0001',
      });
      await new Promise((resolve) => setTimeout(resolve, 15));
      return refreshResponse('cloud-access-new-0002', 'cloud-refresh-new-0002');
    },
  });

  const results = await Promise.all(
    Array.from({ length: 8 }, () => manager.getAccessToken()),
  );
  assert.deepEqual(new Set(results), new Set(['cloud-access-new-0002']));
  assert.equal(calls.length, 1, '并发调用必须共享同一个刷新请求');
  assert.equal(bridge.saves, 1);
  assert.equal(bridge.tokens?.refreshToken, 'cloud-refresh-new-0002');
  assert.equal(
    bridge.tokens?.expiresAt,
    new Date(BASE_NOW + 900_000).toISOString(),
    '刷新后按 expiresIn=900 计算新的过期时间',
  );
});

test('云端 401 TOKEN_EXPIRED 并发触发时只刷新一次，并各重放一次', async () => {
  const now = BASE_NOW;
  const bridge = new MemoryCloudSessionBridge();
  bridge.tokens = tokens();
  let refreshCalls = 0;
  let oldRequests = 0;
  let newRequests = 0;
  const manager = new CloudTokenManager({
    centralBase: CENTRAL,
    bridge,
    now: () => now,
    fetchImpl: async (url, init) => {
      if (String(url) === `${CENTRAL}/api/auth/refresh`) {
        refreshCalls += 1;
        await new Promise((resolve) => setTimeout(resolve, 10));
        return refreshResponse('cloud-access-new-0002', 'cloud-refresh-new-0002');
      }
      const authorization = new Headers(init?.headers).get('authorization');
      if (authorization === 'Bearer cloud-access-old-0001') {
        oldRequests += 1;
        return Response.json(
          { error: { code: 'TOKEN_EXPIRED', message: 'access token 已过期' } },
          { status: 401 },
        );
      }
      assert.equal(authorization, 'Bearer cloud-access-new-0002');
      newRequests += 1;
      return Response.json({ ok: true });
    },
  });

  const responses = await Promise.all(
    Array.from({ length: 4 }, () => manager.requestWithAuth('/api/sync/push')),
  );
  assert.equal(responses.every((response) => response.status === 200), true);
  assert.equal(refreshCalls, 1);
  assert.equal(oldRequests, 4);
  assert.equal(newRequests, 4);
  assert.equal(bridge.tokens?.refreshToken, 'cloud-refresh-new-0002');
});

test('refreshToken 被撤销时返回 REAUTH_REQUIRED、清空存储且不重试', async () => {
  const now = BASE_NOW;
  const bridge = new MemoryCloudSessionBridge();
  bridge.tokens = tokens({ expiresAt: new Date(now - 1_000).toISOString() });
  const events: string[] = [];
  let refreshCalls = 0;
  const manager = new CloudTokenManager({
    centralBase: CENTRAL,
    bridge,
    now: () => now,
    logger: (event) => events.push(event),
    fetchImpl: async (url) => {
      assert.equal(String(url), `${CENTRAL}/api/auth/refresh`);
      refreshCalls += 1;
      return Response.json(
        { error: { code: 'TOKEN_INVALID', message: 'refresh token 已失效' } },
        { status: 401 },
      );
    },
  });

  await assert.rejects(
    () => manager.getAccessToken(),
    (error: unknown) =>
      error instanceof CloudSessionError &&
      error.code === 'REAUTH_REQUIRED' &&
      !error.message.includes('cloud-refresh-old-0001'),
  );
  assert.equal(bridge.tokens, null);
  assert.equal(bridge.clears, 1);
  assert.equal(refreshCalls, 1);

  // 终态：再次调用直接返回 REAUTH_REQUIRED，不再打官网。
  await assert.rejects(
    () => manager.getAccessToken(),
    (error: unknown) => error instanceof CloudSessionError && error.code === 'REAUTH_REQUIRED',
  );
  assert.equal(refreshCalls, 1, '不得形成刷新死循环');
  assert.deepEqual(await manager.status(), {
    active: false,
    expiresAt: null,
    reauthRequired: true,
  });
  assert.equal(events.join(',').includes('cloud-access'), false);
  assert.equal(events.join(',').includes('cloud-refresh'), false);
});

test('网络/5xx 只返回 REFRESH_UNAVAILABLE 并保留 refreshToken 供下次重试', async () => {
  let now = BASE_NOW;
  const bridge = new MemoryCloudSessionBridge();
  bridge.tokens = tokens({ expiresAt: new Date(now - 1_000).toISOString() });
  let attempt = 0;
  const manager = new CloudTokenManager({
    centralBase: CENTRAL,
    bridge,
    now: () => now,
    fetchImpl: async () => {
      attempt += 1;
      if (attempt === 1) return new Response('upstream busy', { status: 503 });
      return refreshResponse('cloud-access-new-0002', 'cloud-refresh-new-0002');
    },
  });

  await assert.rejects(
    () => manager.getAccessToken(),
    (error: unknown) =>
      error instanceof CloudSessionError && error.code === 'REFRESH_UNAVAILABLE',
  );
  assert.equal(bridge.tokens?.refreshToken, 'cloud-refresh-old-0001');
  now += 1_000;
  assert.equal(await manager.getAccessToken(), 'cloud-access-new-0002');
  assert.equal(attempt, 2);
});

test('saveFromCentral 保留 900 秒过期时间，状态查询不回传 token', async () => {
  const bridge = new MemoryCloudSessionBridge();
  const manager = new CloudTokenManager({
    centralBase: CENTRAL,
    bridge,
    now: () => BASE_NOW,
    fetchImpl: async () => Response.json({}),
  });
  assert.equal(
    await manager.saveFromCentral({
      tokens: {
        accessToken: 'cloud-access-token-1',
        refreshToken: 'cloud-refresh-token-1',
        expiresIn: 900,
      },
    }),
    true,
  );
  const status = await manager.status();
  assert.deepEqual(status, {
    active: true,
    expiresAt: new Date(BASE_NOW + 900_000).toISOString(),
    reauthRequired: false,
  });
  assert.equal(JSON.stringify(status).includes('cloud-access-token-1'), false);
  assert.equal(JSON.stringify(status).includes('cloud-refresh-token-1'), false);
  assert.equal(await manager.saveFromCentral({ user: { id: 'x' } }), false);
});

test('显式退出清空安全存储并尽力吊销云端会话', async () => {
  const bridge = new MemoryCloudSessionBridge();
  bridge.tokens = tokens();
  const calls: Array<{ url: string; body: unknown }> = [];
  const manager = new CloudTokenManager({
    centralBase: CENTRAL,
    bridge,
    now: () => BASE_NOW,
    fetchImpl: async (url, init) => {
      calls.push({ url: String(url), body: JSON.parse(String(init?.body)) });
      return Response.json({ revoked: true });
    },
  });
  await manager.logout();
  assert.equal(bridge.tokens, null);
  assert.equal(bridge.clears, 1);
  assert.deepEqual(calls, [
    {
      url: `${CENTRAL}/api/auth/logout`,
      body: { refreshToken: 'cloud-refresh-old-0001' },
    },
  ]);
});

test('ProcessCloudSessionBridge 与 ProcessDeviceCredentialBridge：主进程回包不含 op 时仍可正确加载凭据', async (t) => {
  const originalSend = process.send;
  const sent: unknown[] = [];
  const fakeSend = ((
    message: Record<string, unknown>,
    callback?: (error: Error | null) => void,
  ) => {
    sent.push(message);
    callback?.(null);
    queueMicrotask(() => {
      if (message['type'] === 'daex:cloud-session' && message['op'] === 'load') {
        // 故意省略 op 字段，验证重启加载不依赖主进程回显 op。
        process.emit('message' as never, {
          type: 'daex:cloud-session-result',
          id: message['id'],
          ok: true,
          tokens: tokens(),
        } as never);
      } else if (message['type'] === 'daex:device-credential' && message['op'] === 'load') {
        process.emit('message' as never, {
          type: 'daex:device-credential-result',
          id: message['id'],
          ok: true,
          credential: {
            deviceId: 'dev_ipc_1',
            deviceToken: 'dev-secret-token-1234',
            teamId: 'team_1',
            cloudOrigin: CENTRAL,
          },
        } as never);
      }
    });
    return true;
  }) as typeof process.send;

  Object.defineProperty(process, 'send', { value: fakeSend, configurable: true, writable: true });
  t.after(() => {
    Object.defineProperty(process, 'send', {
      value: originalSend,
      configurable: true,
      writable: true,
    });
  });

  const cloudBridge = new ProcessCloudSessionBridge(2_000);
  const loadedCloud = await cloudBridge.load();
  assert.equal(loadedCloud?.accessToken, 'cloud-access-old-0001');
  assert.equal(loadedCloud?.refreshToken, 'cloud-refresh-old-0001');

  const deviceBridge = new ProcessDeviceCredentialBridge(2_000);
  const loadedDevice = await deviceBridge.load();
  assert.equal(loadedDevice?.deviceId, 'dev_ipc_1');
  assert.equal(loadedDevice?.deviceToken, 'dev-secret-token-1234');
  assert.equal(sent.length, 2);
});
