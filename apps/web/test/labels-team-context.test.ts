import assert from 'node:assert/strict';
import test from 'node:test';
import { ACCESS_TOKEN_KEY } from '../src/features/auth/session.ts';
import { labelTeamHeaders } from '../src/features/labels/team-auth.ts';
import { createApiClient } from '../src/lib/api.ts';

interface HeadersCapture {
  url: string;
  headers: Record<string, string>;
}

function mockStorage(accessToken: string | null): () => void {
  const g = globalThis as unknown as {
    localStorage?: Storage;
    sessionStorage?: Storage;
  };
  const previous = { localStorage: g.localStorage, sessionStorage: g.sessionStorage };
  const map = new Map<string, string>();
  if (accessToken) map.set(ACCESS_TOKEN_KEY, accessToken);
  map.set('daex.token', 'static-token');
  const storage = {
    getItem: (key: string) => map.get(key) ?? null,
    setItem: (key: string, value: string) => void map.set(key, value),
    removeItem: (key: string) => void map.delete(key),
    clear: () => map.clear(),
    key: (index: number) => [...map.keys()][index] ?? null,
    get length() {
      return map.size;
    },
  } as unknown as Storage;
  g.localStorage = storage;
  g.sessionStorage = storage;
  return () => {
    g.localStorage = previous.localStorage;
    g.sessionStorage = previous.sessionStorage;
  };
}

async function readLabelsAs(accessToken: string | null, teamId: string): Promise<HeadersCapture> {
  const restore = mockStorage(accessToken);
  let capture: HeadersCapture | undefined;
  const client = createApiClient({
    getToken: () => 'static-token',
    fetchImpl: (async (url: string | URL | Request, init?: RequestInit) => {
      capture = {
        url: String(url),
        headers: (init?.headers ?? {}) as Record<string, string>,
      };
      return new Response(JSON.stringify({ items: [] }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }) as unknown as typeof fetch,
  });
  try {
    // 快速建事项与 Agent 列表都走这一条读取路径。
    await client.get('/api/labels', { headers: labelTeamHeaders(teamId) });
    assert.ok(capture, '应发出 /api/labels 请求');
    return capture;
  } finally {
    restore();
  }
}

test('标签团队头：桌面静态令牌不传团队上下文，保持旧版兼容', async () => {
  const capture = await readLabelsAs(null, 'team-a');
  assert.equal(capture.headers['x-daex-token'], 'static-token');
  assert.equal(capture.headers.authorization, undefined);
  assert.equal(capture.headers['x-daex-team'], undefined);
});

test('标签团队头：登录后携带 Bearer 与真实团队（快速建事项 / Agent 标签读取）', async () => {
  const capture = await readLabelsAs('jwt-token', 'team-a');
  assert.equal(capture.headers['x-daex-token'], 'static-token');
  assert.equal(capture.headers.authorization, 'Bearer jwt-token');
  assert.equal(capture.headers['x-daex-team'], 'team-a');
});

test('labelTeamHeaders：登录但没有团队时只带 Bearer，避免伪造团队上下文', () => {
  const restore = mockStorage('jwt-token');
  try {
    assert.deepEqual(labelTeamHeaders(null), { authorization: 'Bearer jwt-token' });
  } finally {
    restore();
  }
});
