import assert from 'node:assert/strict';
import test from 'node:test';
import { applyFilters, clearFilters, hasActiveFilters, removeChip, sortIssues, toChips, toggleFilterValue } from '../src/features/issues/filters/model.ts';
import { flattenGroups, groupIssues } from '../src/features/issues/filters/grouping.ts';
import { parseView, toSearchParams } from '../src/features/issues/filters/url-state.ts';
import { DEFAULT_VIEW, EMPTY_FILTERS, type IssueRow } from '../src/features/issues/types.ts';
import { generateSeedIssues } from '../src/features/issues/data.ts';
import {
  clearViewCache,
  currentViewContext,
  extractSharedViewToken,
  loadLocalViews,
  loadViewCache,
  saveLocalViews,
  saveViewCache,
  shareUrl,
  ViewApi,
  ViewRequestGuard,
  viewContextKey,
  type ViewStorage,
} from '../src/features/issues/views.ts';
import { ACCESS_TOKEN_KEY, loadTokens, saveTokens } from '../src/features/auth/session.ts';
import { ApiError, type ApiClient } from '../src/lib/api.ts';

function issue(overrides: Partial<IssueRow> = {}): IssueRow {
  return {
    id: 'i1',
    identifier: 'DAE-1',
    title: 'Fix login',
    state: 'todo',
    priority: 'medium',
    assignee: { type: 'agent', id: 'w1', name: 'W1' },
    labelIds: ['frontend'],
    projectId: 'p1',
    updatedAt: '2026-01-01T00:00:00.000Z',
    createdAt: '2026-01-01T00:00:00.000Z',
    ...overrides,
  };
}

test('applyFilters：维度内 OR、维度间 AND', () => {
  const rows = [
    issue({ id: 'a', state: 'todo', priority: 'high' }),
    issue({ id: 'b', state: 'done', priority: 'high' }),
    issue({ id: 'c', state: 'todo', priority: 'low' }),
    issue({ id: 'd', state: 'todo', priority: 'high', assignee: null }),
  ];

  assert.deepEqual(
    applyFilters(rows, { ...EMPTY_FILTERS, states: ['todo', 'done'] }).map((r) => r.id),
    ['a', 'b', 'c', 'd'],
  );
  assert.deepEqual(
    applyFilters(rows, { ...EMPTY_FILTERS, states: ['todo'], priorities: ['high'] }).map((r) => r.id),
    ['a', 'd'],
  );
  assert.deepEqual(
    applyFilters(rows, { ...EMPTY_FILTERS, assigneeIds: ['w1'] }).map((r) => r.id),
    ['a', 'b', 'c'],
    'null assignee 不应被 assignee 筛选命中',
  );
});

test('applyFilters：搜索匹配 identifier 与 title，忽略大小写', () => {
  const rows = [issue({ id: 'a', title: 'Fix Login' }), issue({ id: 'b', identifier: 'DAE-99', title: 'other' })];
  assert.deepEqual(applyFilters(rows, { ...EMPTY_FILTERS, search: 'login' }).map((r) => r.id), ['a']);
  assert.deepEqual(applyFilters(rows, { ...EMPTY_FILTERS, search: 'dae-99' }).map((r) => r.id), ['b']);
});

test('sortIssues：priority 按紧急度，updated/created 按时间倒序，manual 按 sortOrder', () => {
  const rows = [
    issue({ id: 'low', priority: 'low', updatedAt: '2026-01-01T00:00:00.000Z' }),
    issue({ id: 'urgent', priority: 'urgent', updatedAt: '2026-01-02T00:00:00.000Z' }),
    issue({ id: 'none', priority: 'none', updatedAt: '2026-01-03T00:00:00.000Z' }),
  ];
  assert.deepEqual(sortIssues(rows, 'priority').map((r) => r.id), ['urgent', 'low', 'none']);
  assert.deepEqual(sortIssues(rows, 'updated').map((r) => r.id), ['none', 'urgent', 'low']);
  assert.deepEqual(sortIssues(rows, 'created').map((r) => r.id), ['low', 'urgent', 'none']);

  const manual = [issue({ id: 'b', sortOrder: 2 }), issue({ id: 'a', sortOrder: 1 })];
  assert.deepEqual(sortIssues(manual, 'manual').map((r) => r.id), ['a', 'b']);
});

test('groupIssues：6 种分组 + 空值组排最后 + 展平成行序列', () => {
  const rows = [
    issue({ id: 'a', state: 'todo', priority: 'high', assignee: null, projectId: null, labelIds: [] }),
    issue({ id: 'b', state: 'done', priority: 'urgent', assignee: { type: 'user', id: 'u1' }, projectId: 'p2', labelIds: ['x'] }),
  ];

  assert.deepEqual(groupIssues(rows, 'status').map((g) => g.key), ['todo', 'done']);
  assert.deepEqual(groupIssues(rows, 'priority').map((g) => g.key), ['urgent', 'high']);
  assert.deepEqual(groupIssues(rows, 'assignee').map((g) => g.key), ['u1', '__none__']);
  assert.deepEqual(groupIssues(rows, 'label').map((g) => g.key), ['x', '__none__']);
  assert.deepEqual(groupIssues(rows, 'project').map((g) => g.key), ['p2', '__none__']);

  const none = groupIssues(rows, 'none');
  assert.equal(none.length, 1);
  assert.equal(none[0]?.items.length, 2);

  const flat = flattenGroups(groupIssues(rows, 'status'));
  // 每个组一条头行 + 组内每条 issue 一行
  assert.equal(flat.length, 4);
  assert.equal(flat[0]?.kind, 'group');
  assert.equal(flat[1]?.kind, 'issue');
});

test('URL 往返：筛选/分组/排序/密度/列 都能从 query 还原', () => {
  const view = {
    groupBy: 'priority' as const,
    sortBy: 'updated' as const,
    density: 'compact' as const,
    columns: ['id', 'title'],
    filters: {
      search: 'login',
      states: ['todo' as const],
      priorities: ['high' as const],
      assigneeIds: ['w1'],
      labelIds: ['frontend'],
      projectIds: ['p1'],
    },
  };

  const params = toSearchParams(view);
  const restored = parseView(params);
  assert.deepEqual(restored, view);

  // 默认视图不写任何参数，URL 干净
  assert.equal(toSearchParams({ ...DEFAULT_VIEW }).toString(), '');

  // 非法值回落到默认，不抛错
  const fallback = parseView(new URLSearchParams('group=bogus&sort=bogus&density=bogus'));
  assert.equal(fallback.groupBy, DEFAULT_VIEW.groupBy);
  assert.equal(fallback.sortBy, DEFAULT_VIEW.sortBy);
  assert.equal(fallback.density, DEFAULT_VIEW.density);
});

test('chips：生成、单条移除、全部清除、活跃判断', () => {
  const filters = {
    ...EMPTY_FILTERS,
    search: 'abc',
    states: ['todo' as const],
    priorities: ['high' as const],
  };
  const chips = toChips(filters);
  assert.equal(chips.length, 3);
  assert.equal(hasActiveFilters(filters), true);
  assert.equal(hasActiveFilters(clearFilters()), false);

  const withoutState = removeChip(filters, chips[1]!);
  assert.deepEqual(withoutState.states, []);
  assert.equal(withoutState.search, 'abc', '移除一个 chip 不应影响其它筛选');

  const searched = removeChip(filters, chips[0]!);
  assert.equal(searched.search, '');

  const toggled = toggleFilterValue(EMPTY_FILTERS, 'states', 'todo');
  assert.deepEqual(toggled.states, ['todo']);
  assert.deepEqual(toggleFilterValue(toggled, 'states', 'todo').states, []);
});

test('generateSeedIssues：1 万条且确定性（同样输入同样输出）', () => {
  const a = generateSeedIssues(10_000);
  const b = generateSeedIssues(10_000);
  assert.equal(a.length, 10_000);
  assert.equal(a[0]?.id, b[0]?.id);
  assert.equal(a[9999]?.identifier, b[9999]?.identifier);
  // 1 万条下分组/排序/筛选都能在合理时间内完成（纯函数，无 DOM）
  const started = Date.now();
  const filtered = applyFilters(a, { ...EMPTY_FILTERS, states: ['todo', 'in_progress'] });
  const sorted = sortIssues(filtered, 'priority');
  const groups = groupIssues(sorted, 'status');
  const elapsed = Date.now() - started;
  assert.ok(groups.length > 0);
  assert.ok(elapsed < 2_000, `10k 条筛选+排序+分组耗时 ${elapsed}ms，应远低于 2s`);
});

test('本地视图持久化：写入后可读回，坏数据不抛错', () => {
  const map = new Map<string, string>();
  const storage: ViewStorage = {
    getItem: (k) => map.get(k) ?? null,
    setItem: (k, v) => {
      map.set(k, v);
    },
  };

  assert.deepEqual(loadLocalViews(storage), []);
  const view = { id: 'v1', name: '我的视图', config: DEFAULT_VIEW, updatedAt: '2026-01-01T00:00:00.000Z' };
  saveLocalViews([view], storage);
  assert.deepEqual(loadLocalViews(storage), [view]);

  map.set('daex.issues.views', '{not json');
  assert.deepEqual(loadLocalViews(storage), []);

  map.set('daex.issues.views', JSON.stringify([{ id: 1 }]));
  assert.deepEqual(loadLocalViews(storage), []);
});
test('ApiIssueSource：limit=100 并按 nextCursor 翻完所有页；映射 assignee 与 sortOrder', async () => {
  const { createApiClient } = await import('../src/lib/api.ts');
  const { ApiIssueSource, mapApiIssue, API_PAGE_LIMIT } = await import('../src/features/issues/data.ts');

  // 纯映射：服务端扁平字段 → 视图行
  const mapped = mapApiIssue({
    id: 'i-1',
    identifier: 'DCL-7',
    title: '真实接口的行',
    state: 'in_progress',
    priority: 'high',
    assigneeType: 'agent',
    assigneeId: 'agent-w3',
    labelIds: ['backend'],
    projectId: 'p-1',
    updatedAt: '2026-02-01T00:00:00.000Z',
    createdAt: '2026-01-01T00:00:00.000Z',
  });
  assert.deepEqual(mapped.assignee, { type: 'agent', id: 'agent-w3' });
  assert.deepEqual(mapped.labelIds, ['backend']);
  assert.equal(mapped.sortOrder, 7, 'manual 排序用编号序号（服务端未暴露 sortOrder）');

  // 分页：3 页（100 + 100 + 1），最后一页 nextCursor=null
  const calls: string[] = [];
  let pageNo = 0;
  const client = createApiClient({
    getToken: () => null,
    onError: () => {},
    fetchImpl: async (url) => {
      calls.push(String(url));
      pageNo += 1;
      const count = pageNo < 3 ? 100 : 1;
      const items = Array.from({ length: count }, (_, i) => ({
        id: `i-${pageNo}-${i}`,
        identifier: `DCL-${pageNo * 1000 + i}`,
        title: `第 ${pageNo} 页第 ${i} 条`,
        state: 'todo',
        priority: 'low',
        assigneeType: null,
        assigneeId: null,
        labelIds: [],
        projectId: null,
        updatedAt: '2026-02-02T00:00:00.000Z',
        createdAt: '2026-01-02T00:00:00.000Z',
      }));
      return new Response(JSON.stringify({ items, nextCursor: pageNo < 3 ? `c-${pageNo}` : null }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    },
  });

  const rows = await new ApiIssueSource(client).load();
  assert.equal(rows.length, 201, '必须翻完 3 页而不是只取第一页');
  assert.equal(rows[0]?.identifier, 'DCL-1000');
  assert.equal(rows.at(-1)?.identifier, 'DCL-3000');
  assert.equal(rows[0]?.assignee, null);

  assert.equal(calls.length, 3, '应按 nextCursor 请求 3 次');
  assert.match(calls[0] ?? '', new RegExp(`limit=${API_PAGE_LIMIT}`), 'limit 必须是服务端上限 100');
  assert.ok(!(calls[0] ?? '').includes('cursor='), '第一页不带 cursor');
  assert.match(calls[1] ?? '', /cursor=c-1/, '第二页带上一页的 nextCursor');
  assert.match(calls[2] ?? '', /cursor=c-2/);
});

test('manual 排序：真实行按编号序号升序，不是全退化到 state 排序', async () => {
  const { mapApiIssue } = await import('../src/features/issues/data.ts');
  const base = {
    title: 't',
    state: 'todo',
    priority: 'low',
    labelIds: [],
    projectId: null,
    updatedAt: '2026-02-02T00:00:00.000Z',
    createdAt: '2026-01-02T00:00:00.000Z',
  };
  const rows = [
    mapApiIssue({ ...base, id: 'i3', identifier: 'DCL-3', state: 'done', priority: 'low' }),
    mapApiIssue({ ...base, id: 'i1', identifier: 'DCL-1', state: 'todo', priority: 'high' }),
    mapApiIssue({ ...base, id: 'i2', identifier: 'DCL-2', state: 'in_progress', priority: 'medium' }),
  ];
  assert.deepEqual(sortIssues(rows, 'manual').map((r) => r.identifier), ['DCL-1', 'DCL-2', 'DCL-3']);
});

test('分享链接：search/hash 两种路由都能还原 token，链接格式一致', () => {
  assert.equal(extractSharedViewToken('?view=abc%2B1'), 'abc+1');
  assert.equal(extractSharedViewToken('', '#/issues?view=shared-token'), 'shared-token');
  assert.equal(extractSharedViewToken('?q=x', '#/issues'), null);
  assert.equal(shareUrl('a b'), '#/issues?view=a%20b');
});

test('ViewApi：403 原样抛出以便 UI 明确提示；网络失败回退空列表', async () => {
  const forbidden = new ApiError({
    status: 403,
    code: 'FORBIDDEN',
    message: '无权编辑该视图：只有所有者或团队管理员可以修改',
    retryable: false,
  });
  const client = {
    get: async () => { throw forbidden; },
    post: async () => { throw forbidden; },
    patch: async () => { throw forbidden; },
    delete: async () => { throw forbidden; },
    request: async () => { throw forbidden; },
  } as unknown as ApiClient;
  const api = new ViewApi(client);
  await assert.rejects(
    () => api.update('v1', { name: '改名' }),
    (error: unknown) => error instanceof ApiError && error.message.includes('无权编辑'),
  );
  assert.deepEqual(await api.list('team-a'), []);
});

function memoryStorage(): ViewStorage & { data: Map<string, string> } {
  const data = new Map<string, string>();
  return {
    data,
    getItem: (key) => data.get(key) ?? null,
    setItem: (key, value) => {
      data.set(key, value);
    },
    removeItem: (key) => {
      data.delete(key);
    },
  };
}

function fakeJwt(sub: string, version = 'v1'): string {
  const encode = (value: unknown) => Buffer.from(JSON.stringify(value)).toString('base64url');
  return `${encode({ alg: 'HS256' })}.${encode({ sub, ver: version })}.sig`;
}

const cachedView = (id: string) => ({
  id,
  name: id,
  config: DEFAULT_VIEW,
  updatedAt: '2026-12-02T00:00:00.000Z',
  favorite: true,
});

test('同浏览器切换账号/团队：缓存、收藏与选中项按上下文隔离，旧全局缓存不导入', () => {
  const storage = memoryStorage();
  const aToken = fakeJwt('u-a');
  storage.setItem(ACCESS_TOKEN_KEY, aToken);
  const aTeam = currentViewContext('team-a', storage);
  saveViewCache(aTeam, { views: [cachedView('a-private')], activeViewId: 'a-private' }, storage);
  assert.deepEqual(loadViewCache(aTeam, storage).views.map((v) => v.id), ['a-private']);
  assert.equal(loadViewCache(aTeam, storage).activeViewId, 'a-private');

  // 退出 A、登录 B：同一浏览器、同一 storage，B 的列表为空且看不到 A 的收藏/选中项。
  storage.setItem(ACCESS_TOKEN_KEY, fakeJwt('u-b'));
  const b = currentViewContext(null, storage);
  assert.notEqual(viewContextKey(aTeam), viewContextKey(b));
  assert.deepEqual(loadViewCache(b, storage), { views: [], activeViewId: null });
  saveViewCache(b, { views: [], activeViewId: null }, storage);
  assert.deepEqual(loadViewCache(b, storage), { views: [], activeViewId: null });

  // A 重新登录仍可读自己的缓存；切团队后又是独立上下文。
  storage.setItem(ACCESS_TOKEN_KEY, aToken);
  assert.deepEqual(loadViewCache(aTeam, storage).views.map((v) => v.id), ['a-private']);
  const aWorkspace = currentViewContext(null, storage);
  assert.deepEqual(loadViewCache(aWorkspace, storage).views, []);

  // 旧版全局缓存没有账号归属，登录账号不读取。
  saveLocalViews([cachedView('legacy-global')], storage);
  assert.deepEqual(loadViewCache(aTeam, storage).views.map((v) => v.id), ['a-private']);
  clearViewCache(aTeam, storage);
  assert.deepEqual(loadViewCache(aTeam, storage), { views: [], activeViewId: null });
});

test('ViewApi 默认发送登录 Bearer；401 刷新轮换后重试并写回新 token', async () => {
  const storage = memoryStorage();
  saveTokens(storage, { accessToken: fakeJwt('u-a', 'old'), refreshToken: 'refresh-1' });
  const calls: Array<{ url: string; authorization?: string }> = [];
  const fetchImpl = (async (url: string | URL | Request, init?: RequestInit) => {
    const target = String(url);
    if (target.includes('/api/auth/refresh')) {
      const body = JSON.parse(String(init?.body ?? '{}')) as { refreshToken: string };
      assert.equal(body.refreshToken, 'refresh-1');
      return new Response(
        JSON.stringify({
          tokens: { accessToken: fakeJwt('u-a', 'rotated'), refreshToken: 'refresh-2' },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    }
    calls.push({
      url: target,
      authorization: (init?.headers as Record<string, string> | undefined)?.['authorization'],
    });
    if (calls.length === 1) {
      return new Response(JSON.stringify({ error: { message: 'token expired' } }), {
        status: 401,
        headers: { 'content-type': 'application/json' },
      });
    }
    return new Response(JSON.stringify({ views: [cachedView('remote')] }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
  }) as typeof fetch;

  const api = new ViewApi({ storage, fetchImpl });
  const result = await api.listViews(null);
  assert.equal(result.ok, true);
  assert.equal(calls.length, 2, '401 后只重试一次');
  assert.equal(calls[0]?.authorization, 'Bearer ' + fakeJwt('u-a', 'old'));
  assert.equal(calls[1]?.authorization, 'Bearer ' + fakeJwt('u-a', 'rotated'));
  assert.equal(loadTokens(storage)?.refreshToken, 'refresh-2');
});

test('ViewApi listViews 区分成功空列表、403 与断网；403 后由页面清空缓存', async () => {
  const makeApi = (fetchImpl: typeof fetch) =>
    new ViewApi({ storage: memoryStorage(), fetchImpl });
  const ok = makeApi((async () =>
    new Response(JSON.stringify({ views: [] }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    })) as typeof fetch);
  assert.deepEqual(await ok.listViews(null), { ok: true, views: [] });

  const forbidden = makeApi((async () =>
    new Response(JSON.stringify({ error: { code: 'FORBIDDEN', message: '无权' } }), {
      status: 403,
      headers: { 'content-type': 'application/json' },
    })) as typeof fetch);
  const denied = await forbidden.listViews('team-a');
  assert.equal(denied.ok, false);
  if (!denied.ok) assert.equal(denied.reason, 'forbidden');

  const offline = makeApi((async () => {
    throw new Error('offline');
  }) as typeof fetch);
  const failed = await offline.listViews(null);
  assert.equal(failed.ok, false);
  if (!failed.ok) assert.equal(failed.reason, 'offline');

  const storage = memoryStorage();
  const context = currentViewContext(null, storage);
  saveViewCache(context, { views: [cachedView('stale')], activeViewId: 'stale' }, storage);
  clearViewCache(context, storage);
  assert.deepEqual(loadViewCache(context, storage), { views: [], activeViewId: null });
});

test('迟到请求守卫：上下文切换后旧请求结果作废', () => {
  const guard = new ViewRequestGuard();
  const first = guard.begin('user:u-a:workspace');
  const second = guard.begin('user:u-b:workspace');
  assert.equal(first.isCurrent(), false);
  assert.equal(second.isCurrent(), true);
  guard.invalidate();
  assert.equal(second.isCurrent(), false);
});
