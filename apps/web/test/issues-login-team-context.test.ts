/**
 * TAN-11008 返修④：团队事项 / 我的事项两个正常登录入口。
 *
 * 这两个入口共用会话客户端访问 `/api/issues`；JWT 下必须带当前团队头，
 * 切换团队后下一次请求立刻使用新团队，不沿用旧 ref。
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { ACCESS_TOKEN_KEY, createSessionApiClient } from '../src/features/auth/session.ts';
import { createIssueApi } from '../src/features/issues/issues-api.ts';
import { ApiIssueSource } from '../src/features/issues/data.ts';

interface HeadersCapture {
  url: string;
  headers: Record<string, string>;
}

function mockStorage(accessToken: string | null): () => void {
  const g = globalThis as unknown as { localStorage?: Storage; sessionStorage?: Storage };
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

async function listIssuesAs(accessToken: string | null, teams: Array<string | null>): Promise<HeadersCapture[]> {
  const restore = mockStorage(accessToken);
  const calls: HeadersCapture[] = [];
  let teamIndex = 0;
  try {
    const client = createSessionApiClient(() => teams[Math.min(teamIndex, teams.length - 1)] ?? null, {
      fetchImpl: (async (input: RequestInfo | URL, init?: RequestInit) => {
        calls.push({ url: String(input), headers: (init?.headers ?? {}) as Record<string, string> });
        return new Response('{"items":[],"nextCursor":null}', {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }) as typeof fetch,
      retries: 0,
    });
    const source = new ApiIssueSource(client);
    await source.load();
    teamIndex = 1;
    await source.load();

    // 团队事项入口：issuesApi.listAll() 同样走 createIssueApi({ client })。
    const issuesApi = createIssueApi({ client });
    teamIndex = 0;
    await issuesApi.listAll();
    return calls;
  } finally {
    restore();
  }
}

test('两个登录列表入口：JWT 下 /api/issues 带 Bearer 与当前团队，切团队后立即更新', async () => {
  const calls = await listIssuesAs('jwt-token', ['team-a', 'team-b']);
  assert.ok(calls.length >= 3, '应覆盖两次列表读取与一次 ApiIssueSource/issueApi');
  for (const call of calls) {
    assert.equal(call.headers['authorization'], 'Bearer jwt-token');
    assert.ok(call.url.startsWith('/api/issues'), `请求应命中 /api/issues: ${call.url}`);
  }
  assert.equal(calls[0]?.headers['x-daex-team'], 'team-a', '首轮读取带 team-a');
  assert.equal(calls[1]?.headers['x-daex-team'], 'team-b', '切团队后读取带 team-b，不带旧团队');
  assert.ok(calls.slice(2).every((call) => call.headers['x-daex-team'] === 'team-a'));
});

test('两个登录列表入口：未登录保持本地模式，不带 Bearer/团队头', async () => {
  const calls = await listIssuesAs(null, ['team-a', 'team-b']);
  assert.ok(calls.length >= 3);
  for (const call of calls) {
    assert.equal(call.headers['authorization'], undefined);
    assert.equal(call.headers['x-daex-team'], undefined);
    assert.equal(call.headers['x-daex-token'], 'static-token');
  }
});
