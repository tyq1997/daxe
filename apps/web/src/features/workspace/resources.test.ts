import assert from 'node:assert/strict';
import test from 'node:test';
import { createApiClient } from '../../lib/api.ts';
import { documentIdFromHash, kbDocumentHref } from '../kb/document-link.ts';
import { createTeamResourcesApi, groupResources, resourceHref, type TeamResource } from './resources-api.ts';

const base = (id: string, overrides: Partial<TeamResource> = {}): TeamResource => ({
  id,
  teamId: 'team-a',
  kind: 'link',
  refId: `https://example.com/${id}`,
  title: id,
  url: `https://example.com/${id}`,
  group: '资源',
  sortOrder: 0,
  broken: false,
  brokenReason: null,
  createdAt: '2026-01-01T00:00:00.000Z',
  updatedAt: '2026-01-01T00:00:00.000Z',
  ...overrides,
});

test('groupResources 按 sortOrder 分组排序', () => {
  const groups = groupResources([
    base('b', { sortOrder: 2, group: '链接' }),
    base('a', { sortOrder: 1, group: '链接' }),
    base('d', { sortOrder: 4 }),
    base('c', { sortOrder: 3 }),
  ]);
  assert.deepEqual(groups.map((group) => group.name), ['链接', '资源']);
  assert.deepEqual(groups.map((group) => group.items.map((item) => item.id)), [
    ['a', 'b'],
    ['c', 'd'],
  ]);
});

test('resourceHref 不给断链资源可点击链接', () => {
  assert.equal(resourceHref(base('ok')), 'https://example.com/ok');
  assert.equal(resourceHref(base('bad', { broken: true, brokenReason: '源文档已删除' })), undefined);
  assert.equal(
    resourceHref(base('revoked', { kind: 'kb', url: kbDocumentHref('secret-doc'), broken: true })),
    undefined,
    '撤权后的文档深链不可点击',
  );
});

test('文档深链可往返解析，支持编码后的文档 ID', () => {
  const id = 'doc/团队 A?版本=1';
  const href = kbDocumentHref(id);
  assert.deepEqual(href, `#/kb?doc=${encodeURIComponent(id)}`);
  assert.deepEqual(documentIdFromHash(href), id);
  assert.deepEqual(documentIdFromHash('#/kb'), null);
  assert.deepEqual(documentIdFromHash('#/issues?issue=TAN-1'), null);
  assert.deepEqual(documentIdFromHash('#/kb?doc='), null);
});

test('createTeamResourcesApi 使用编码后的团队路径并透传增删改', async () => {
  const calls: Array<{ url: string; method: string; body?: string }> = [];
  const fetchImpl: typeof fetch = async (input, init) => {
    calls.push({ url: String(input), method: init?.method ?? 'GET', body: init?.body as string | undefined });
    const payload =
      init?.method === 'GET'
        ? { items: [base('listed')] }
        : init?.method === 'DELETE'
          ? { ok: true }
          : { item: base('written') };
    return new Response(JSON.stringify(payload), { status: 200, headers: { 'content-type': 'application/json' } });
  };
  const api = createTeamResourcesApi(createApiClient({ fetchImpl, getToken: () => 'dev-token', retries: 0 }));

  assert.deepEqual((await api.list('team a')).map((item) => item.id), ['listed']);
  assert.equal((await api.add('team a', { kind: 'link', url: 'https://example.com/new', title: '新链接' })).id, 'written');
  assert.equal((await api.update('team a', 'resource-1', { group: '规范', sortOrder: 3 })).id, 'written');
  await api.remove('team a', 'resource-1');

  assert.deepEqual(calls.map((call) => call.method), ['GET', 'POST', 'PATCH', 'DELETE']);
  assert.ok(calls.every((call) => call.url.startsWith('/api/teams/team%20a/resources')));
  assert.deepEqual(JSON.parse(calls[2]?.body ?? '{}'), { group: '规范', sortOrder: 3 });
});
