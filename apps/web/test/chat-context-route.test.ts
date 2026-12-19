import assert from 'node:assert/strict';
import test from 'node:test';
import { hydrateRouteContext, parseRouteTarget } from '../src/features/chat/context.ts';

test('parseRouteTarget：真实列表路由 #/issues?issue=、旧深链、项目路由两种写法', () => {
  // 真实路由（应用实际跳转）
  assert.deepEqual(parseRouteTarget('#/issues?issue=DCL-1'), { kind: 'issue', identifier: 'DCL-1' });
  assert.deepEqual(parseRouteTarget('#/?issue=DCL-2'), { kind: 'issue', identifier: 'DCL-2' });
  assert.deepEqual(parseRouteTarget('#/issues?issue=A%20b%26c'), {
    kind: 'issue',
    identifier: 'A b&c',
  });

  // 旧深链仍兼容
  assert.deepEqual(parseRouteTarget('#/issue/DCL-3'), { kind: 'issue', identifier: 'DCL-3' });

  // 项目：实际 #/project/:id 与 #/projects/:id 都认
  assert.deepEqual(parseRouteTarget('#/project/p1'), { kind: 'project', id: 'p1' });
  assert.deepEqual(parseRouteTarget('#/projects/p2'), { kind: 'project', id: 'p2' });

  // 无关路由/空值
  assert.equal(parseRouteTarget('#/runs'), null);
  assert.equal(parseRouteTarget('#/issues'), null);
  assert.equal(parseRouteTarget(''), null);
  assert.equal(parseRouteTarget(undefined), null);
});

test('hydrateRouteContext：真实路由按 DCL 标识搜索 → 详情 → 评论，正文进 selection', async () => {
  const calls: string[] = [];
  const client = {
    async get<T>(path: string, options?: { query?: Record<string, unknown> }): Promise<T> {
      calls.push(path + (options?.query ? '?' + new URLSearchParams(options.query as never).toString() : ''));
      if (path === '/api/search') {
        return { items: [{ id: 'i1', identifier: 'DCL-1', title: '拆分登录改造' }] } as T;
      }
      if (path === '/api/issues/i1/comments') {
        return { items: [{ body: '评论：先拆接口' }] } as T;
      }
      if (path === '/api/issues/i1') {
        return { id: 'i1', identifier: 'DCL-1', title: '拆分登录改造', description: '登录拆三步' } as T;
      }
      throw new Error('unexpected ' + path);
    },
  };

  const hydrated = await hydrateRouteContext(client, '#/issues?issue=DCL-1');
  assert.equal(hydrated.selection?.type, 'issue');
  assert.equal(hydrated.selection?.identifier, 'DCL-1');
  assert.equal(hydrated.selection?.title, '拆分登录改造');
  assert.match(hydrated.selection?.body ?? '', /登录拆三步/);
  assert.match(hydrated.selection?.body ?? '', /评论：先拆接口/);
  assert.deepEqual(calls, ['/api/search?q=DCL-1', '/api/issues/i1', '/api/issues/i1/comments']);
});

test('hydrateRouteContext：真实路由带数据库 id 时直接取详情（跳过搜索）', async () => {
  const calls: string[] = [];
  const client = {
    async get<T>(path: string): Promise<T> {
      calls.push(path);
      if (path === '/api/issues/11111111-2222-3333-4444-555555555555') {
        return {
          id: '11111111-2222-3333-4444-555555555555',
          identifier: 'DCL-9',
          title: '按 id 命中',
          description: '正文',
        } as T;
      }
      if (path.endsWith('/comments')) return { items: [] } as T;
      throw new Error('unexpected ' + path);
    },
  };

  const hydrated = await hydrateRouteContext(client, '#/issues?issue=11111111-2222-3333-4444-555555555555');
  assert.equal(hydrated.selection?.identifier, 'DCL-9');
  assert.equal(hydrated.selection?.title, '按 id 命中');
  assert.equal(calls[0], '/api/issues/11111111-2222-3333-4444-555555555555', '不应先打 /api/search');
});

test('hydrateRouteContext：项目路由 #/project/:id 与 #/projects/:id 都取名称', async () => {
  const client = {
    async get<T>(path: string): Promise<T> {
      if (path === '/api/projects/p1') return { id: 'p1', name: '项目一' } as T;
      if (path === '/api/projects/p2') return { id: 'p2', name: '项目二' } as T;
      throw new Error('unexpected ' + path);
    },
  };

  assert.equal((await hydrateRouteContext(client, '#/project/p1')).selection?.title, '项目一');
  assert.equal((await hydrateRouteContext(client, '#/projects/p2')).selection?.title, '项目二');
});