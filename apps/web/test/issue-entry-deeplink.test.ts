/** TAN-11087：深链单项查询、状态区分与项目返回地址的收窄规则。 */

import assert from 'node:assert/strict';
import test from 'node:test';
import { ApiError, type ApiClient, type RequestOptions } from '../src/lib/api.ts';
import {
  captureIssueReturn,
  fetchIssueByReference,
  isIdentifierLike,
  readSafeReturnHash,
} from '../src/features/issues/issue-selection.ts';

type Handler = (path: string, options?: RequestOptions) => Promise<unknown>;

function clientWith(handler: Handler): ApiClient {
  const client = {
    request: handler,
    get: handler,
    post: handler,
    patch: handler,
    put: handler,
    delete: handler,
  };
  return client as unknown as ApiClient;
}

const apiRow = (id: string, identifier: string) => ({
  id,
  identifier,
  title: '测试事项',
  state: 'todo',
  priority: 'none',
  updatedAt: '2026-12-05T00:00:00.000Z',
  createdAt: '2026-12-05T00:00:00.000Z',
});

test('对外编号按 search 精确匹配，并携带原团队参数', async () => {
  // 模拟登录会话：团队头只在 JWT 模式下出现。
  Object.defineProperty(globalThis, 'localStorage', {
    configurable: true,
    value: { getItem: (key: string) => (key === 'daex.accessToken' ? 'jwt' : null) },
  });
  assert.equal(isIdentifierLike('DCL-11087'), true);
  assert.equal(isIdentifierLike('issue-uuid-1'), false);
  const seen: Array<{ path: string; options?: RequestOptions }> = [];
  const result = await fetchIssueByReference('DCL-11087', {
    teamId: 'team-a',
    client: clientWith(async (path, options) => {
      seen.push({ path, options });
      return { items: [apiRow('other', 'DCL-11088'), apiRow('uuid-1', 'DCL-11087')] };
    }),
  });
  assert.equal(result.status, 'ready');
  assert.equal(result.issue?.id, 'uuid-1');
  assert.equal(seen[0]?.path, '/api/issues');
  assert.equal(seen[0]?.options?.query?.['search'], 'DCL-11087');
  assert.equal(seen[0]?.options?.query?.['teamId'], 'team-a');
  assert.equal(seen[0]?.options?.headers?.['x-daex-team'], 'team-a');
  Reflect.deleteProperty(globalThis, 'localStorage');
});

test('内部 ID 走单条查询，403/404/断网各归其位', async () => {
  const ok = await fetchIssueByReference('internal-uuid', {
    client: clientWith(async (path) => {
      assert.equal(path, '/api/issues/internal-uuid');
      return apiRow('internal-uuid', 'DCL-1');
    }),
  });
  assert.equal(ok.status, 'ready');

  const forbidden = await fetchIssueByReference('uuid-1', {
    client: clientWith(async () => {
      throw new ApiError({ status: 403, code: 'HTTP_403', message: 'forbidden', retryable: false });
    }),
  });
  assert.equal(forbidden.status, 'forbidden');

  const notFound = await fetchIssueByReference('uuid-missing', {
    client: clientWith(async () => {
      throw new ApiError({ status: 404, code: 'NOT_FOUND', message: 'missing', retryable: false });
    }),
  });
  assert.equal(notFound.status, 'not-found');

  const offline = await fetchIssueByReference('uuid-1', {
    client: clientWith(async () => {
      throw new ApiError({ status: 0, code: 'NETWORK', message: 'offline', retryable: true });
    }),
  });
  assert.equal(offline.status, 'offline');
});

test('编号不存在时不把分页/筛选后的局部数据当成证据', async () => {
  let searchCalls = 0;
  let getCalls = 0;
  const result = await fetchIssueByReference('DCL-404', {
    client: clientWith(async (path) => {
      if (path === '/api/issues') {
        searchCalls += 1;
        return { items: [apiRow('other', 'DCL-405')] };
      }
      getCalls += 1;
      throw new ApiError({ status: 404, code: 'NOT_FOUND', message: 'missing', retryable: false });
    }),
  });
  assert.equal(result.status, 'not-found');
  assert.equal(searchCalls, 1);
  assert.equal(getCalls, 1);
});

test('第一页 100 条模糊命中、第二页精确命中：沿 nextCursor 打开目标', async () => {
  const seen: Array<{ path: string; options?: RequestOptions }> = [];
  const target = apiRow('uuid-aaa1', 'AAA-1');
  const result = await fetchIssueByReference('AAA-1', {
    teamId: 'team-a',
    client: clientWith(async (path, options) => {
      seen.push({ path, options });
      assert.equal(path, '/api/issues');
      if (options?.query?.['cursor']) {
        return { items: [apiRow('noise-100', 'AAA-101'), target], nextCursor: null };
      }
      return {
        items: Array.from({ length: 100 }, (_, index) => apiRow(`noise-${index}`, `AAA-${index + 2}`)),
        nextCursor: 'page-2',
      };
    }),
  });
  assert.equal(result.status, 'ready');
  assert.equal(result.issue?.id, 'uuid-aaa1');
  assert.equal(seen.length, 2);
  assert.equal(seen[0]?.options?.query?.['limit'], 100);
  assert.equal(seen[0]?.options?.query?.['includeArchived'], true);
  assert.equal(seen[0]?.options?.query?.['teamId'], 'team-a');
  assert.equal(seen[1]?.options?.query?.['cursor'], 'page-2');
});

test('归档目标在第二页命中；后续页 403/取消不会被覆盖成不存在', async () => {
  const archived = apiRow('uuid-archived', 'AAA-2');
  const ok = await fetchIssueByReference('AAA-2', {
    client: clientWith(async (_path, options) =>
      options?.query?.['cursor']
        ? { items: [archived], nextCursor: null }
        : { items: Array.from({ length: 100 }, (_, index) => apiRow(`noise-${index}`, `AAA-${index + 9}`)), nextCursor: 'page-2' },
    ),
  });
  assert.equal(ok.status, 'ready');
  assert.equal(ok.issue?.id, 'uuid-archived');

  const forbidden = await fetchIssueByReference('AAA-3', {
    client: clientWith(async (_path, options) => {
      if (!options?.query?.['cursor']) return { items: [], nextCursor: 'page-2' };
      throw new ApiError({ status: 403, code: 'HTTP_403', message: 'forbidden', retryable: false });
    }),
  });
  assert.equal(forbidden.status, 'forbidden');

  const controller = new AbortController();
  const seen: string[] = [];
  const aborted = await fetchIssueByReference('AAA-4', {
    signal: controller.signal,
    client: clientWith(async (_path, options) => {
      seen.push(String(options?.query?.['cursor'] ?? 'first'));
      controller.abort();
      return { items: [], nextCursor: 'page-2' };
    }),
  });
  assert.equal(aborted.status, 'error');
  assert.deepEqual(seen, ['first']);
});

test('编号真的不存在：游标正常耗尽后才判定 not-found', async () => {
  let searchCalls = 0;
  let getCalls = 0;
  const result = await fetchIssueByReference('AAA-404', {
    client: clientWith(async (path, options) => {
      if (path === '/api/issues') {
        searchCalls += 1;
        return {
          items: [apiRow('other', 'AAA-405')],
          nextCursor: options?.query?.['cursor'] ? null : 'page-2',
        };
      }
      getCalls += 1;
      throw new ApiError({ status: 404, code: 'NOT_FOUND', message: 'missing', retryable: false });
    }),
  });
  assert.equal(result.status, 'not-found');
  assert.match(result.detail ?? '', /逐页核对/);
  assert.equal(searchCalls, 2);
  assert.equal(getCalls, 1);
});

test('游标重复时返回可重试的 unverified，不误告事项不存在', async () => {
  let searchCalls = 0;
  let getCalls = 0;
  const result = await fetchIssueByReference('AAA-500', {
    client: clientWith(async (path) => {
      if (path === '/api/issues') {
        searchCalls += 1;
        return { items: [apiRow('other', 'AAA-501')], nextCursor: 'same-cursor' };
      }
      getCalls += 1;
      throw new ApiError({ status: 404, code: 'NOT_FOUND', message: 'missing', retryable: false });
    }),
  });
  assert.equal(result.status, 'unverified');
  assert.match(result.detail ?? '', /游标重复/);
  assert.equal(searchCalls, 2);
  assert.equal(getCalls, 0);
});

test('有 nextCursor 但触及 MAX_PAGES 时返回 unverified', async () => {
  let searchCalls = 0;
  const result = await fetchIssueByReference('AAA-600', {
    client: clientWith(async (path, _options) => {
      assert.equal(path, '/api/issues');
      searchCalls += 1;
      return {
        items: [apiRow('other', `AAA-${600 + searchCalls}`)],
        nextCursor: `cursor-${searchCalls}`,
      };
    }),
  });
  assert.equal(result.status, 'unverified');
  assert.match(result.detail ?? '', /分页上限/);
  assert.equal(searchCalls, 100);
});

test('后续页 403 不会被兜底查询覆盖成不存在', async () => {
  let getCalls = 0;
  const result = await fetchIssueByReference('AAA-403', {
    client: clientWith(async (path, options) => {
      if (path === '/api/issues' && !options?.query?.['cursor']) {
        return { items: [], nextCursor: 'page-2' };
      }
      if (path === '/api/issues') {
        throw new ApiError({ status: 403, code: 'HTTP_403', message: 'denied', retryable: false });
      }
      getCalls += 1;
      throw new ApiError({ status: 404, code: 'NOT_FOUND', message: 'missing', retryable: false });
    }),
  });
  assert.equal(result.status, 'forbidden');
  assert.equal(getCalls, 0);
});

test('返回地址只接受应用写入 history.state 的项目路由', () => {
  const from = '#/project/proj-1?tab=issues&milestone=m1';
  const to = '#/issues?issue=DCL-1&teamId=team-a';
  const state = captureIssueReturn(from, to, { keep: 1 });
  assert.deepEqual(state, { keep: 1, daexIssueReturn: from });
  assert.equal(readSafeReturnHash(state), from);

  assert.equal(captureIssueReturn('#/issues', to, null), null);
  assert.equal(captureIssueReturn('https://evil.example/#/project/x', to, null), null);
  assert.equal(captureIssueReturn(from, '#/issues?view=all', null), null);
  assert.equal(readSafeReturnHash({ daexIssueReturn: 'https://evil.example/' }), null);
  assert.equal(readSafeReturnHash({ daexIssueReturn: '#/project/x?issue=DCL-1' }), null);
  assert.equal(readSafeReturnHash('#/project/x'), null);
});

test('收件箱通知仅接受准确的站内返回地址，并保留已有历史状态', () => {
  const target = '#/issues?issue=issue-123&team=team-a';
  const state = captureIssueReturn('#/inbox', target, { other: 1 });
  assert.deepEqual(state, { other: 1, daexIssueReturn: '#/inbox' });
  assert.equal(readSafeReturnHash(state), '#/inbox');
  assert.equal(captureIssueReturn('#/inbox', '#/issues?view=all', null), null);
  for (const origin of ['#/inbox-extra', '#/inbox?issue=other', 'https://other.example/#/inbox']) {
    assert.equal(readSafeReturnHash({ daexIssueReturn: origin }), null);
    assert.equal(captureIssueReturn(origin, target, null), null);
  }
});
