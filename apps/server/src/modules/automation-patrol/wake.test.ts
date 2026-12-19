import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';
import { PatrolWakeQueue, percentile, type PatrolWakeBatch } from './wake.ts';

test('轮巡唤醒按团队合并突发事件，窗口内重复事件只保留一次', async () => {
  const batches: PatrolWakeBatch[] = [];
  const queue = new PatrolWakeQueue(async (batch) => { batches.push(batch); }, { coalesceMs: 25 });
  try {
    assert.equal(queue.notify({ teamId: 'team-a', kind: 'issue', issueId: 'one', at: 1_000 }), true);
    assert.equal(queue.notify({ teamId: 'team-a', kind: 'issue', issueId: 'one', at: 1_010 }), false, '重复投递应去重');
    assert.equal(queue.notify({ teamId: 'team-a', kind: 'dependency', issueId: 'two', at: 900 }), true);
    assert.equal(queue.notify({ teamId: 'team-b', kind: 'merge', issueId: 'three', at: 1_020 }), true);
    assert.equal(queue.pending('team-a'), 2);
    await delay(60);
    assert.deepEqual(batches.map(({ teamId }) => teamId).sort(), ['team-a', 'team-b'], '团队之间不合并');
    const first = batches.find(({ teamId }) => teamId === 'team-a')!;
    assert.equal(first.events.length, 2);
    assert.equal(first.startedAt, 900, '取本批最早事件时间用于延迟统计');
  } finally {
    await queue.close();
  }
});

test('扫描进行期间到达的事件进入下一批，结束后自动补扫', async () => {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const batches: PatrolWakeBatch[] = [];
  let running = 0;
  const queue = new PatrolWakeQueue(async (batch) => {
    batches.push(batch);
    running += 1;
    if (batches.length === 1) await gate;
    running -= 1;
  }, { coalesceMs: 10 });
  try {
    queue.notify({ teamId: 'team', kind: 'delivery', issueId: 'one' });
    await delay(40);
    assert.equal(batches.length, 1);
    queue.notify({ teamId: 'team', kind: 'slot', issueId: 'two' });
    await delay(40);
    assert.equal(batches.length, 1, '同一团队串行执行，第二事件必须等上一批结束');
    assert.equal(running, 1);
    release();
    await delay(80);
    assert.equal(batches.length, 2, '上一批结束后必须补处理新事件');
    assert.deepEqual(batches[1]!.events.map(({ kind }) => kind), ['slot']);
  } finally {
    release();
    await queue.close();
  }
});

test('关闭时丢弃未结算事件并等待当前批次结束', async () => {
  let runs = 0;
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const queue = new PatrolWakeQueue(async () => { runs += 1; await gate; }, { coalesceMs: 5 });
  queue.notify({ teamId: 'team', kind: 'issue' });
  await delay(20);
  const closing = queue.close();
  queue.notify({ teamId: 'team', kind: 'issue' });
  release();
  await closing;
  assert.equal(runs, 1, '关闭后不再接受新事件');
  await delay(30);
  assert.equal(runs, 1);
});

test('延迟百分位使用最近秩且空样本返回 null', () => {
  assert.equal(percentile([], 50), null);
  assert.equal(percentile([5], 95), 5);
  assert.equal(percentile([10, 30, 20, 40], 50), 20);
  assert.equal(percentile([10, 30, 20, 40], 95), 40);
});
