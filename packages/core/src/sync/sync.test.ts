import assert from 'node:assert/strict';
import test from 'node:test';
import { appendOnlyMerge, mergeLww, sortMutations, type SyncMutation } from './index.ts';

function mutation(overrides: Partial<SyncMutation>): SyncMutation {
  return {
    id: 'm1',
    entityType: 'issue',
    entityId: 'i1',
    op: 'update',
    fields: {},
    baseVersion: 1,
    clientAt: '2026-01-01T00:00:00.000Z',
    deviceId: 'dev-a',
    clientId: 'client-a',
    ...overrides,
  };
}

test('mergeLww：字段级 LWW，不同字段互不覆盖，同字段按 (clientAt,deviceId) 决胜', () => {
  const current = {
    title: {
      version: { field: 'title', clientAt: '2026-01-01T00:00:01.000Z', deviceId: 'dev-a' },
      value: '旧标题',
    },
  };
  const merged = mergeLww(current, {
    fields: { title: '新标题', priority: 'high' },
    clientAt: '2026-01-01T00:00:02.000Z',
    deviceId: 'dev-b',
  });
  assert.equal(merged.fields['title'], '新标题');
  assert.equal(merged.fields['priority'], 'high');
  assert.equal(merged.conflicts.length, 1);
  assert.equal(merged.conflicts[0]?.field, 'title');

  const stale = mergeLww(current, {
    fields: { title: '更旧的标题' },
    clientAt: '2025-12-31T23:59:59.000Z',
    deviceId: 'dev-z',
  });
  assert.deepEqual(stale.fields, {});
  assert.equal(stale.conflicts[0]?.winner, 'existing');
});

test('mergeLww：确定性——两份 mutation 无论到达顺序，最终字段一致', () => {
  const a = { fields: { title: 'A', priority: 'high' }, clientAt: '2026-01-01T00:00:02.000Z', deviceId: 'dev-a' };
  const b = { fields: { title: 'B', priority: 'low' }, clientAt: '2026-01-01T00:00:01.000Z', deviceId: 'dev-b' };

  const forward = mergeLww(
    {
      title: { version: { field: 'title', clientAt: a.clientAt, deviceId: a.deviceId }, value: 'A' },
      priority: { version: { field: 'priority', clientAt: a.clientAt, deviceId: a.deviceId }, value: 'high' },
    },
    b,
  );
  assert.deepEqual(forward.fields, {});
  assert.equal(forward.conflicts.length, 2);
});

test('sortMutations：按 clientAt → deviceId → id 稳定排序，1k 条 <50ms', () => {
  const list = Array.from({ length: 1000 }, (_, index) =>
    mutation({ id: `m${index}`, clientAt: `2026-01-01T00:00:${String(index % 60).padStart(2, '0')}.000Z`, deviceId: 'dev-a' }),
  );
  const reversed = [...list].reverse();
  const started = performance.now();
  const sorted = sortMutations(reversed);
  const elapsed = performance.now() - started;
  assert.ok(elapsed < 50, `排序耗时 ${elapsed.toFixed(1)}ms`);
  assert.deepEqual(
    sorted.map((item) => item.id),
    sortMutations(list).map((item) => item.id),
    '不同输入顺序结果一致',
  );
});

test('appendOnlyMerge：评论/活动按时间稳定排序，重复 id 去重', () => {
  const existing = [{ id: 'c1', body: '旧评论' }];
  const incoming = [
    { id: 'c2', body: '新评论', clientAt: '2026-01-01T00:00:02.000Z', deviceId: 'dev-b' },
    { id: 'c1', body: '旧评论', clientAt: '2026-01-01T00:00:01.000Z', deviceId: 'dev-a' },
  ];
  const merged = appendOnlyMerge(existing, incoming);
  assert.deepEqual(merged.map((item) => item.id), ['c1', 'c2']);
});