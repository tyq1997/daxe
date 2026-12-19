import assert from 'node:assert/strict';
import test from 'node:test';
import {
  ACCESS_TOKEN_KEY,
  REFRESH_TOKEN_KEY,
  REMEMBER_SESSION_KEY,
  clearTokens,
  createSessionApiClient,
  createSessionClient,
  createSharedTokenStorage,
  loadTokens,
  saveTokens,
} from '../src/features/auth/session.ts';
import { ApiError, createApiClient } from '../src/lib/api.ts';

function memoryStorage(): { getItem(k: string): string | null; setItem(k: string, v: string): void; removeItem(k: string): void } {
  const map = new Map<string, string>();
  return {
    getItem: (k) => map.get(k) ?? null,
    setItem: (k, v) => void map.set(k, v),
    removeItem: (k) => void map.delete(k),
  };
}

test('邮箱验证码注册：验证后登录保存 token，restore 带 Bearer 访问 /me，logout 清空', async () => {
  const storage = memoryStorage();
  const calls: Array<{ url: string; auth?: string }> = [];
  const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const auth = (init?.headers as Record<string, string> | undefined)?.['authorization'];
    calls.push({ url, ...(auth ? { auth } : {}) });
    if (url.endsWith('/api/auth/register')) {
      return new Response(JSON.stringify({ verificationRequired: true }), { status: 201, headers: { 'content-type': 'application/json' } });
    }
    if (url.endsWith('/api/auth/email/verify')) {
      return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    if (url.endsWith('/api/auth/login')) {
      return new Response(JSON.stringify({ tokens: { accessToken: 'access-1', refreshToken: 'refresh-1' } }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    if (url.endsWith('/api/auth/me')) {
      return new Response(JSON.stringify({ user: { id: 'u1' }, sessionId: 's1' }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }
    if (url.endsWith('/api/auth/logout')) {
      return new Response(JSON.stringify({ revoked: true }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }
    return new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } });
  }) as typeof fetch;

  const session = createSessionClient({ storage, fetchImpl });
  await session.register('a@example.com', 'Alice', 'password-123');
  assert.equal(storage.getItem(ACCESS_TOKEN_KEY), null, '注册本身不创建登录会话');
  await session.verifyEmail('a@example.com', '123456');
  await session.login('a@example.com', 'password-123');
  assert.equal(storage.getItem(ACCESS_TOKEN_KEY), 'access-1');
  assert.equal(storage.getItem(REFRESH_TOKEN_KEY), 'refresh-1');

  assert.equal(await session.restore(), true);
  assert.equal(calls.find((call) => call.url.endsWith('/api/auth/me'))?.auth, 'Bearer access-1');

  await session.logout();
  assert.equal(storage.getItem(ACCESS_TOKEN_KEY), null);
  assert.equal(storage.getItem(REFRESH_TOKEN_KEY), null);
  assert.equal(session.hasSession(), false);
});
test('共享 storage：未勾选只写 session，主应用/刷新仍能读到；勾选写 local；logout 双清', () => {
  const local = memoryStorage();
  const session = memoryStorage();
  const g = globalThis as unknown as Record<string, unknown>;
  const previous = { local: g['localStorage'], session: g['sessionStorage'] };
  g['localStorage'] = local;
  g['sessionStorage'] = session;
  try {
    local.setItem(REMEMBER_SESSION_KEY, 'false');
    const shared = createSharedTokenStorage();
    saveTokens(shared, { accessToken: 'off', refreshToken: 'off-r' });
    assert.equal(session.getItem(ACCESS_TOKEN_KEY), 'off');
    assert.equal(local.getItem(ACCESS_TOKEN_KEY), null);

    // 模拟 main.ts 新建 client + 刷新：读取 local+session 两处。
    assert.equal(loadTokens(createSharedTokenStorage())?.accessToken, 'off');

    local.setItem(REMEMBER_SESSION_KEY, 'true');
    saveTokens(shared, { accessToken: 'on', refreshToken: 'on-r' });
    assert.equal(local.getItem(ACCESS_TOKEN_KEY), 'on');
    assert.equal(session.getItem(ACCESS_TOKEN_KEY), null, '切到 local 时清 session');

    clearTokens(shared);
    assert.equal(local.getItem(ACCESS_TOKEN_KEY), null);
    assert.equal(session.getItem(ACCESS_TOKEN_KEY), null);
  } finally {
    g['localStorage'] = previous.local;
    g['sessionStorage'] = previous.session;
  }
});

test('目标存储优先：旧 local token 不覆盖 session；反向 local 优先', () => {
  const local = memoryStorage();
  const session = memoryStorage();
  const g = globalThis as unknown as Record<string, unknown>;
  const previous = { local: g['localStorage'], session: g['sessionStorage'] };
  g['localStorage'] = local;
  g['sessionStorage'] = session;
  try {
    const shared = createSharedTokenStorage();
    local.setItem(ACCESS_TOKEN_KEY, 'old-local');
    local.setItem(REFRESH_TOKEN_KEY, 'old-local-r');
    session.setItem(ACCESS_TOKEN_KEY, 'new-session');
    session.setItem(REFRESH_TOKEN_KEY, 'new-session-r');
    local.setItem(REMEMBER_SESSION_KEY, 'false');
    assert.equal(loadTokens(shared)?.accessToken, 'new-session', '取消记住时 session 优先');
    assert.equal(local.getItem(ACCESS_TOKEN_KEY), 'old-local', '读取不擅自删除旧 local');

    // AuthPage 不勾选登录（shared.setItem）→ 只留 session，清掉旧 local。
    saveTokens(shared, { accessToken: 'off', refreshToken: 'off-r' });
    assert.equal(session.getItem(ACCESS_TOKEN_KEY), 'off');
    assert.equal(local.getItem(ACCESS_TOKEN_KEY), null);

    // 反向：勾选后写 local，清 session。
    local.setItem(REMEMBER_SESSION_KEY, 'true');
    session.setItem(ACCESS_TOKEN_KEY, 'old-session');
    saveTokens(shared, { accessToken: 'on', refreshToken: 'on-r' });
    assert.equal(local.getItem(ACCESS_TOKEN_KEY), 'on');
    assert.equal(session.getItem(ACCESS_TOKEN_KEY), null);
  } finally {
    g['localStorage'] = previous.local;
    g['sessionStorage'] = previous.session;
  }
});

test('TAN-11008 返修③：详情会话客户端带 Bearer + 事项实际归属团队头，团队上下文可动态更新', async () => {
  const local = memoryStorage();
  const session = memoryStorage();
  const g = globalThis as unknown as Record<string, unknown>;
  const previous = { local: g['localStorage'], session: g['sessionStorage'] };
  g['localStorage'] = local;
  g['sessionStorage'] = session;
  try {
    const shared = createSharedTokenStorage();
    saveTokens(shared, { accessToken: 'detail-access', refreshToken: 'detail-refresh' });

    let teamId: string | null = 'team-a';
    const calls: Array<{ url: string; headers: Record<string, string> }> = [];
    const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const headers = (init?.headers ?? {}) as Record<string, string>;
      calls.push({ url: String(input), headers });
      return new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } });
    }) as typeof fetch;

    const client = createSessionApiClient(() => teamId, { fetchImpl });
    await client.get('/api/issues/a1');
    await client.post('/api/issues', { teamId: 'team-a', title: '子事项' });

    assert.equal(calls[0]?.headers['authorization'], 'Bearer detail-access');
    assert.equal(calls[0]?.headers['x-daex-team'], 'team-a');
    assert.equal(calls[1]?.headers['authorization'], 'Bearer detail-access');
    assert.equal(calls[1]?.headers['x-daex-team'], 'team-a');

    // 我的事项跨团队：同一个详情实例切到另一团队的事项，后续请求按新归属团队走。
    teamId = 'team-b';
    await client.get('/api/issues/b1/relations');
    assert.equal(calls[2]?.headers['x-daex-team'], 'team-b');
    assert.equal(calls[2]?.headers['authorization'], 'Bearer detail-access');
  } finally {
    g['localStorage'] = previous.local;
    g['sessionStorage'] = previous.session;
  }
});


test('事项写请求和其他页面共用一次续期，重放时保留团队头及原请求体', async (t) => {
  const storage = memoryStorage();
  t.mock.property(globalThis, 'localStorage', storage);
  t.mock.property(globalThis, 'sessionStorage', memoryStorage());
  saveTokens(storage, { accessToken: 'expired-access', refreshToken: 'original-refresh' });
  let refreshCount = 0;
  const acceptedWrites: unknown[] = [];
  const fetchImpl: typeof fetch = async (url, init) => {
    const path = String(url);
    if (path === '/api/auth/refresh') {
      refreshCount++;
      assert.deepEqual(JSON.parse(String(init?.body)), { refreshToken: 'original-refresh' });
      await new Promise((resolve) => setTimeout(resolve, 15));
      return Response.json({ tokens: { accessToken: 'renewed-access', refreshToken: 'next-refresh' } });
    }
    const headers = new Headers(init?.headers);
    if (headers.get('authorization') !== 'Bearer renewed-access') return new Response(null, { status: 401 });
    if (path === '/api/issues') {
      assert.equal(headers.get('x-daex-team'), 'team-actual');
      acceptedWrites.push(JSON.parse(String(init?.body)));
    }
    return Response.json({ path });
  };
  const issues = createSessionApiClient('team-actual', { fetchImpl });
  const projects = createApiClient({ fetchImpl });
  const account = createSessionClient({ storage: createSharedTokenStorage(), fetchImpl });
  const result = await Promise.all([
    issues.post('/api/issues', { title: '续期后创建' }),
    projects.get('/api/projects'),
    account.get('/api/auth/me'),
  ]);
  assert.deepEqual(result, [{ path: '/api/issues' }, { path: '/api/projects' }, { path: '/api/auth/me' }]);
  assert.equal(refreshCount, 1);
  assert.deepEqual(acceptedWrites, [{ title: '续期后创建' }]);
  assert.equal(loadTokens(storage)?.refreshToken, 'next-refresh');
});

test('续期暂时不可用时保留登录态，服务端明确拒绝后清理凭据', async () => {
  const storage = memoryStorage();
  saveTokens(storage, { accessToken: 'expired', refreshToken: 'refresh' });
  let refreshStatus = 503;
  let requests = 0;
  const client = createApiClient({
    sessionStorage: storage, retries: 0, onError: () => {},
    fetchImpl: async (url) => {
      requests++;
      return new Response(null, { status: String(url) === '/api/auth/refresh' ? refreshStatus : 401 });
    },
  });
  await assert.rejects(client.get('/api/issues'), /暂时无法续期/);
  assert.deepEqual(loadTokens(storage), { accessToken: 'expired', refreshToken: 'refresh' });
  refreshStatus = 401;
  await assert.rejects(client.get('/api/projects'), (error) =>
    error instanceof ApiError && error.code === 'REAUTH_REQUIRED' && /重新登录/.test(error.message));
  assert.equal(loadTokens(storage), null);
  assert.equal(requests, 4);
});

test('启动首次请求发现凭据已过期时先续期，再加载团队', async () => {
  const storage = memoryStorage();
  const payload = Buffer.from(JSON.stringify({ sid: 'test', exp: 1 })).toString('base64url');
  saveTokens(storage, { accessToken: `test.${payload}.signature`, refreshToken: 'refresh' });
  const calls: string[] = [];
  const client = createSessionClient({
    storage,
    fetchImpl: async (url, init) => {
      calls.push(String(url));
      if (String(url) === '/api/auth/refresh') {
        return Response.json({ tokens: { accessToken: 'new-access', refreshToken: 'new-refresh' } });
      }
      assert.equal(new Headers(init?.headers).get('authorization'), 'Bearer new-access');
      return Response.json({ items: [] });
    },
  });
  assert.deepEqual(await client.get('/api/teams'), { items: [] });
  assert.deepEqual(calls, ['/api/auth/refresh', '/api/teams']);
});
