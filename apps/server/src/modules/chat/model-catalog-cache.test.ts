import assert from 'node:assert/strict';
import test from 'node:test';
import { SwrCache } from './model-catalog-cache.ts';

test('模型目录 SWR：5 分钟内命中缓存不调用加载器，过期后立即返回旧值并后台刷新', async () => {
  let now = 1_000_000;
  let calls = 0;
  const cache = new SwrCache<string>({ ttlMs: 5 * 60_000, max: 8, now: () => now });
  const loadV1 = async () => { calls += 1; return 'v1'; };
  const first = await cache.get('agent|session', loadV1);
  assert.deepEqual(first, { value: 'v1', cached: false, stale: false });
  assert.equal(calls, 1);

  now += 5 * 60_000 - 1;
  const fresh = await cache.get('agent|session', async () => { calls += 1; return 'unexpected'; });
  assert.deepEqual(fresh, { value: 'v1', cached: true, stale: false });
  assert.equal(calls, 1);

  now += 1; // clock is exactly at/after the TTL
  let finishRefresh!: (value: string) => void;
  let refreshFinished = false;
  const loadV2 = () => {
    calls += 1;
    return new Promise<string>((resolve) => {
      finishRefresh = (value) => { refreshFinished = true; resolve(value); };
    });
  };
  const started = performance.now();
  const stale = await cache.get('agent|session', loadV2);
  const elapsed = performance.now() - started;
  assert.deepEqual(stale, { value: 'v1', cached: true, stale: true });
  assert.equal(calls, 2, 'stale hit must start exactly one background refresh');
  assert.equal(refreshFinished, false, 'stale value must return before the background refresh finishes');
  assert.ok(elapsed < 100, `stale hit should return immediately, took ${elapsed.toFixed(1)}ms`);

  const staleAgain = await cache.get('agent|session', async () => { calls += 1; return 'wrong'; });
  assert.equal(staleAgain.value, 'v1');
  assert.equal(staleAgain.stale, true);
  assert.equal(calls, 2, 'an in-flight refresh is shared, not restarted');

  finishRefresh('v2');
  await new Promise<void>((resolve) => setImmediate(resolve));
  const refreshed = await cache.get('agent|session', async () => { calls += 1; return 'wrong'; });
  assert.deepEqual(refreshed, { value: 'v2', cached: true, stale: false });
  assert.equal(calls, 2);
});

test('模型目录 SWR：并发冷启动单飞、失败保留旧值、写入后旧刷新不回写、LRU 有界', async () => {
  let now = 0;
  let calls = 0;
  const cache = new SwrCache<string>({ ttlMs: 100, max: 2, now: () => now });
  let release!: (value: string) => void;
  const pending = new Promise<string>((resolve) => { release = resolve; });
  const first = cache.get('a', () => { calls += 1; return pending; });
  const second = cache.get('a', () => { calls += 1; return pending; });
  release('a1');
  assert.equal((await first).value, 'a1');
  assert.equal((await second).value, 'a1');
  assert.equal(calls, 1, 'concurrent cold misses share one loader');

  // Refresh failure keeps the old value usable and clears pending for a later retry.
  let failures = 0;
  const fail = async (): Promise<string> => { failures += 1; throw new Error('CLI handshake timeout'); };
  now = 200;
  const staleA = await cache.get('a', fail);
  assert.equal(staleA.value, 'a1');
  assert.equal(staleA.stale, true);
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(failures, 1);
  const stillA = await cache.get('a', fail);
  assert.equal(stillA.value, 'a1');
  assert.equal(stillA.stale, true);
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(failures, 2, 'a failed background refresh may be retried by a later stale hit');

  // A PATCH during an older background refresh must win.
  const cache2 = new SwrCache<string>({ ttlMs: 10, max: 2, now: () => now });
  cache2.set('x', 'old');
  now += 10;
  let finishOld!: (value: string) => void;
  const slow = cache2.get('x', () => new Promise<string>((resolve) => { finishOld = resolve; }));
  assert.equal((await slow).value, 'old');
  cache2.set('x', 'patched');
  finishOld('stale-refresh');
  await new Promise<void>((resolve) => setImmediate(resolve));
  now += 1;
  const afterPatch = await cache2.get('x', async () => 'never');
  assert.equal(afterPatch.value, 'patched');

  // LRU touches on read, evicts the least recently used key and stays bounded.
  const cache3 = new SwrCache<string>({ ttlMs: 1_000_000, max: 2, now: () => now });
  cache3.set('one', '1');
  cache3.set('two', '2');
  assert.equal((await cache3.get('one', async () => 'never')).value, '1');
  cache3.set('three', '3');
  assert.equal(cache3.size, 2);
  const reloadedTwo = await cache3.get('two', async () => '2-reloaded');
  assert.deepEqual(reloadedTwo, { value: '2-reloaded', cached: false, stale: false });
  assert.equal(cache3.size, 2);
});
