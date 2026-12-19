import assert from 'node:assert/strict';
import test from 'node:test';
import { SyncEngine } from '../src/lib/sync/engine.ts';

function memoryStorage(): { getItem(k: string): string | null; setItem(k: string, v: string): void } {
  const map = new Map<string, string>();
  return { getItem: (k) => map.get(k) ?? null, setItem: (k, v) => void map.set(k, v) };
}

function mutation(id: string): {
  id: string;
  entityType: 'issue';
  entityId: string;
  op: 'update';
  fields: Record<string, unknown>;
  baseVersion: number;
  clientAt: string;
  deviceId: string;
  clientId: string;
} {
  return {
    id,
    entityType: 'issue',
    entityId: 'issue-1',
    op: 'update',
    fields: { title: id },
    baseVersion: 1,
    clientAt: `2026-01-01T00:00:0${id.slice(-1)}.000Z`,
    deviceId: 'dev-a',
    clientId: 'client-a',
  };
}

test('离线队列：enqueue 持久化，断网失败保留并退避，恢复后推送且不重复', async () => {
  const storage = memoryStorage();
  let online = false;
  const pushed: string[] = [];
  const api = {
    async push(input: { mutations: Array<{ id: string }> }) {
      if (!online) throw new Error('offline');
      pushed.push(...input.mutations.map((item) => item.id));
      return { applied: input.mutations.length, cursor: 0 };
    },
    async pull() {
      return { changes: [], nextCursor: 0, hasMore: false };
    },
  };
  let now = 1000;
  const engine = new SyncEngine({ api, storage, clientId: 'c1', deviceId: 'd1', now: () => now, baseBackoffMs: 100 });
  engine.enqueue(mutation('m1'));
  engine.enqueue(mutation('m2'));
  assert.equal(engine.pending(), 2);

  const failed = await engine.flush();
  assert.equal(failed.failed, 2);
  assert.equal(engine.pending(), 2, '失败不丢');
  assert.equal(engine.currentStatus(), 'error');

  // 新建 engine 模拟刷新：队列仍在
  const restored = new SyncEngine({ api, storage, clientId: 'c1', deviceId: 'd1', now: () => now });
  assert.equal(restored.pending(), 2);

  online = true;
  now += 1000;
  const ok = await restored.flush();
  assert.equal(ok.pushed, 2);
  assert.equal(restored.pending(), 0);
  assert.deepEqual(pushed.sort(), ['m1', 'm2']);

  // 幂等：再次 flush 不重复推送
  await restored.flush();
  assert.equal(pushed.length, 2);
});

test('pull：按 cursor 增量推进，hasMore 分页拉完', async () => {
  const pages = [
    { changes: [{ seq: 1, entityType: 'issue', entityId: 'i1', fields: {} }], nextCursor: 1, hasMore: true },
    { changes: [{ seq: 2, entityType: 'issue', entityId: 'i2', fields: {} }], nextCursor: 2, hasMore: false },
  ];
  const cursors: number[] = [];
  const api = {
    async push() {
      return { applied: 0, cursor: 0 };
    },
    async pull(cursor: number) {
      cursors.push(cursor);
      return pages.shift()!;
    },
  };
  const engine = new SyncEngine({ api, storage: memoryStorage(), clientId: 'c1', deviceId: 'd1' });
  const changes = await engine.pull();
  assert.deepEqual(changes.map((item) => item.seq), [1, 2]);
  assert.deepEqual(cursors, [0, 1]);
  assert.equal(engine.getCursor(), 2);
});

test('同 mutation id 重复 enqueue 只入队一次', async () => {
  const api = {
    async push() {
      return { applied: 0, cursor: 0 };
    },
    async pull() {
      return { changes: [], nextCursor: 0, hasMore: false };
    },
  };
  const engine = new SyncEngine({ api, storage: memoryStorage(), clientId: 'c1', deviceId: 'd1' });
  engine.enqueue(mutation('m1'));
  engine.enqueue(mutation('m1'));
  assert.equal(engine.pending(), 1);
});

test('逐条结果：一条成功一条失败时只清成功项，失败项保留并退避', async () => {
  const storage = memoryStorage();
  const api = {
    async push(input: { mutations: Array<{ id: string }> }) {
      return {
        applied: 1,
        cursor: 0,
        results: input.mutations.map((item) => ({
          mutationId: item.id,
          ok: item.id !== 'bad',
          ...(item.id === 'bad' ? { error: 'issue 不存在' } : {}),
        })),
      };
    },
    async pull() {
      return { changes: [], nextCursor: 0, hasMore: false };
    },
  };
  let now = 1000;
  const engine = new SyncEngine({
    api,
    storage,
    clientId: 'c1',
    deviceId: 'd1',
    now: () => now,
    baseBackoffMs: 100,
  });
  engine.enqueue(mutation('m1'));
  engine.enqueue(mutation('bad'));
  const result = await engine.flush();
  assert.equal(result.pushed, 1);
  assert.equal(result.failed, 1);
  assert.equal(engine.pending(), 1, '失败项必须保留');
  assert.equal(engine.currentStatus(), 'error');

  // 退避期间不再重试
  const immediate = await engine.flush();
  assert.equal(immediate.failed, 0);
  assert.equal(engine.pending(), 1);

  // 时间推进后重试；服务端修好后清空
  now += 1000;
  const retried = await engine.flush();
  assert.equal(retried.failed, 1, '服务端仍失败时继续保留');
  assert.equal(engine.pending(), 1);
});
