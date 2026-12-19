import assert from 'node:assert/strict';
import test from 'node:test';
import { BackgroundQueue, runInBatches } from './background-queue.ts';

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

test('后台队列最大并发度为 1，任务按 FIFO 串行执行', async () => {
  const queue = new BackgroundQueue();
  const events: string[] = [];
  let active = 0;
  let maxActive = 0;
  const task = (name: string, ms: number) => async () => {
    active += 1;
    maxActive = Math.max(maxActive, active);
    events.push(`start:${name}`);
    await sleep(ms);
    events.push(`end:${name}`);
    active -= 1;
    return name;
  };
  const results = await Promise.all([
    queue.enqueue('a', task('a', 15)),
    queue.enqueue('b', task('b', 5)),
    queue.enqueue('c', task('c', 1)),
  ]);
  assert.deepEqual(results, ['a', 'b', 'c']);
  assert.equal(maxActive, 1);
  assert.deepEqual(events, ['start:a', 'end:a', 'start:b', 'end:b', 'start:c', 'end:c']);
  assert.equal(queue.active, 0);
  assert.equal(queue.size, 0);
});

test('同 key 在排队或执行期间重复入队会去重，复用同一个 Promise 与结果', async () => {
  const queue = new BackgroundQueue();
  let runs = 0;
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const first = queue.enqueue('honcho:sync', async () => {
    runs += 1;
    await gate;
    return 'first';
  });
  const duplicate = queue.enqueue('honcho:sync', () => {
    runs += 1;
    return 'duplicate';
  });
  assert.equal(first, duplicate);
  await sleep(5);
  assert.equal(queue.active, 1);
  release();
  assert.equal(await first, 'first');
  assert.equal(await duplicate, 'first');
  assert.equal(runs, 1);

  // 任务结束后同一个 key 可以重新入队。
  const again = queue.enqueue('honcho:sync', () => {
    runs += 1;
    return 'again';
  });
  assert.equal(await again, 'again');
  assert.equal(runs, 2);
});

test('任务失败只拒绝本次 Promise，不阻塞后续任务', async () => {
  const queue = new BackgroundQueue();
  const failing = queue.enqueue('bad', async () => {
    throw new Error('boom');
  });
  const next = queue.enqueue('ok', () => 42);
  await assert.rejects(failing, /boom/);
  assert.equal(await next, 42);
  assert.equal(queue.size, 0);
});

test('同 key 节流：最小间隔内再次入队会延后启动，任务不丢弃', async () => {
  const queue = new BackgroundQueue({ minIntervalMs: 40 });
  const starts: number[] = [];
  assert.equal(await queue.enqueue('archive', () => {
    starts.push(Date.now());
    return 1;
  }), 1);
  const second = queue.enqueue('archive', () => {
    starts.push(Date.now());
    return 2;
  });
  assert.equal(await second, 2);
  assert.equal(starts.length, 2);
  assert.ok((starts[1] ?? 0) - (starts[0] ?? 0) >= 30, '第二次启动应被节流延后');
});

test('coalesceLatest：排队中的同 key 任务被最新任务替换，旧任务不执行', async () => {
  const queue = new BackgroundQueue();
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const blocker = queue.enqueue('blocking-task', async () => {
    await gate;
  });
  const events: string[] = [];
  const first = queue.enqueue('archive', () => {
    events.push('old');
    return 'old';
  }, { coalesceLatest: true });
  const latest = queue.enqueue('archive', () => {
    events.push('new');
    return 'new';
  }, { coalesceLatest: true });
  assert.equal(first, latest, '同 key 去重应复用 Promise');
  release();
  await blocker;
  assert.equal(await first, 'new');
  assert.deepEqual(events, ['new']);
  assert.equal(queue.size, 0);
});

test('coalesceLatest：执行中再次入队会在本轮后补跑最新任务，中间版本合并', async () => {
  const queue = new BackgroundQueue();
  const events: string[] = [];
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const first = queue.enqueue('archive', async () => {
    events.push('run:1');
    await gate;
    return 'first';
  }, { coalesceLatest: true });
  await sleep(5);
  assert.deepEqual(events, ['run:1'], '首轮任务应已开始并等待释放');
  const second = queue.enqueue('archive', () => {
    events.push('run:2');
    return 'second';
  }, { coalesceLatest: true });
  const third = queue.enqueue('archive', () => {
    events.push('run:3');
    return 'third';
  }, { coalesceLatest: true });
  assert.equal(first, second);
  assert.equal(second, third);
  release();
  assert.equal(await first, 'third');
  assert.deepEqual(events, ['run:1', 'run:3']);
  assert.equal(queue.active, 0);
  assert.equal(queue.size, 0);
});

test('runInBatches 按小批次执行，并在批次之间调用让步函数', async () => {
  const batches: number[][] = [];
  let yields = 0;
  await runInBatches([1, 2, 3, 4, 5, 6, 7], 3, (batch) => {
    batches.push([...batch]);
  }, async () => {
    yields += 1;
  });
  assert.deepEqual(batches, [[1, 2, 3], [4, 5, 6], [7]]);
  assert.equal(yields, 2);
});

test('批次间通过 setImmediate 让出事件循环，并行定时器可在任务完成前响应', async () => {
  const queue = new BackgroundQueue();
  const events: string[] = [];
  const values: number[] = [];
  let timerScheduled = false;
  const task = queue.enqueue('bulk', async () => {
    await runInBatches(Array.from({ length: 100 }, (_, index) => index), 20, (batch, batchIndex) => {
      for (const value of batch) values.push(value);
      events.push(`batch:${batchIndex}`);
      // 模拟每批同步写库占用主线程的耗时，让并行定时器在批次间隙到期。
      const until = performance.now() + 2;
      while (performance.now() < until) { /* busy */ }
      if (batchIndex === 0 && !timerScheduled) {
        timerScheduled = true;
        setTimeout(() => events.push('timer'), 0);
      }
    });
    events.push('task:end');
    return values.length;
  });
  assert.equal(await task, 100);
  assert.deepEqual(values, Array.from({ length: 100 }, (_, index) => index));
  const timerIndex = events.indexOf('timer');
  assert.ok(timerIndex > 0, '并行定时器应在任务期间得到执行');
  assert.ok(timerIndex < events.indexOf('task:end'), '定时器应在任务完成前响应，证明批次间已让出事件循环');
  assert.ok(events.indexOf('batch:4') < events.indexOf('task:end'));
});
