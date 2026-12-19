import assert from 'node:assert/strict';
import test from 'node:test';
import {
  createVisibilityPoller,
  DEFAULT_RESUME_COOLDOWN_MS,
  type VisibilityDocument,
} from './visibility-poll.ts';

class FakeVisibilityDocument implements VisibilityDocument {
  hidden: boolean;
  private readonly listeners = new Set<() => void>();

  constructor(hidden = false) {
    this.hidden = hidden;
  }

  addEventListener(type: 'visibilitychange', listener: () => void): void {
    if (type === 'visibilitychange') this.listeners.add(listener);
  }

  removeEventListener(type: 'visibilitychange', listener: () => void): void {
    if (type === 'visibilitychange') this.listeners.delete(listener);
  }

  setHidden(hidden: boolean): void {
    this.hidden = hidden;
    for (const listener of [...this.listeners]) listener();
  }

  get listenerCount(): number {
    return this.listeners.size;
  }
}

async function flushMicrotasks(): Promise<void> {
  for (let index = 0; index < 4; index += 1) await Promise.resolve();
}

test('可见时立即执行并按 intervalMs 轮询；隐藏时默认完全暂停', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'], now: 0 });
  const doc = new FakeVisibilityDocument();
  let calls = 0;
  const poller = createVisibilityPoller(() => { calls += 1; }, {
    intervalMs: 1000,
    document: doc,
    random: () => 0,
  });
  poller.start();
  assert.equal(calls, 1, 'start 后立即拉取一次');
  t.mock.timers.tick(999);
  assert.equal(calls, 1);
  t.mock.timers.tick(1);
  assert.equal(calls, 2);

  doc.setHidden(true);
  t.mock.timers.tick(60_000);
  assert.equal(calls, 2, '隐藏 60s 不应有任何轮询请求');
  poller.destroy();
});

test('hiddenIntervalMs 提供隐藏期低频保活，回到可见先冷却再恢复常规间隔', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'], now: 0 });
  const doc = new FakeVisibilityDocument(true);
  let calls = 0;
  const poller = createVisibilityPoller(() => { calls += 1; }, {
    intervalMs: 1000,
    hiddenIntervalMs: 5000,
    document: doc,
    random: () => 0,
  });
  poller.start();
  assert.equal(calls, 0, '隐藏时启动不立即请求');
  t.mock.timers.tick(4999);
  assert.equal(calls, 0);
  t.mock.timers.tick(1);
  assert.equal(calls, 1, '隐藏期每 5s 最多一次保活');
  t.mock.timers.tick(5000);
  assert.equal(calls, 2);

  doc.setHidden(false);
  t.mock.timers.tick(DEFAULT_RESUME_COOLDOWN_MS);
  assert.equal(calls, 2, '冷却期内不立即请求');
  t.mock.timers.tick(99);
  assert.equal(calls, 2);
  t.mock.timers.tick(1);
  assert.equal(calls, 3, '冷却 + 最小抖动后触发一次恢复刷新');
  t.mock.timers.tick(999);
  assert.equal(calls, 3);
  t.mock.timers.tick(1);
  assert.equal(calls, 4, '恢复后回到 intervalMs 常规轮询');
  poller.destroy();
});

test('隐藏切回可见按 resumeCooldownMs + 100～400ms 抖动防抖，不快跑', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'], now: 0 });
  const doc = new FakeVisibilityDocument(true);
  let calls = 0;
  const poller = createVisibilityPoller(() => { calls += 1; }, {
    intervalMs: 8000,
    resumeCooldownMs: 3000,
    document: doc,
    random: () => 0.5,
  });
  poller.start();
  doc.setHidden(false);
  // 3000 + (100 + floor(0.5 * 301)) = 3250ms
  t.mock.timers.tick(3249);
  assert.equal(calls, 0);
  t.mock.timers.tick(1);
  assert.equal(calls, 1);
  poller.destroy();
});

test('未派发 visibilitychange 时，refresh 也会先同步 document.hidden 状态', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'], now: 0 });
  const doc = new FakeVisibilityDocument(true);
  let calls = 0;
  const poller = createVisibilityPoller(() => { calls += 1; }, {
    intervalMs: 1000,
    document: doc,
    random: () => 0,
  });
  poller.start();
  assert.equal(calls, 0);
  doc.hidden = false;
  poller.refresh();
  assert.equal(calls, 1);
  t.mock.timers.tick(1000);
  assert.equal(calls, 2);
  poller.destroy();
});

test('request() 合并事件触发的刷新（含焦点/同步通知），多次调用只刷新一次', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'], now: 0 });
  const doc = new FakeVisibilityDocument();
  let calls = 0;
  const poller = createVisibilityPoller(() => { calls += 1; }, {
    intervalMs: 8000,
    runOnStart: false,
    document: doc,
    random: () => 0,
  });
  poller.start();
  assert.equal(calls, 0);
  poller.request();
  poller.request();
  poller.request();
  t.mock.timers.tick(3099);
  assert.equal(calls, 0, '抖动前不请求');
  t.mock.timers.tick(1);
  assert.equal(calls, 1, '多次事件合并为一次刷新');
  t.mock.timers.tick(7999);
  assert.equal(calls, 1);
  t.mock.timers.tick(1);
  assert.equal(calls, 2, '事件刷新后仍按 intervalMs 兜底');
  poller.destroy();
});

test('同一轮询器单飞：异步任务未结束不叠加，settle 后才接受下一次 tick', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'], now: 0 });
  const doc = new FakeVisibilityDocument();
  let calls = 0;
  let finishFirst!: () => void;
  const poller = createVisibilityPoller(() => {
    calls += 1;
    if (calls === 1) return new Promise<void>((resolve) => { finishFirst = resolve; });
    return Promise.resolve();
  }, { intervalMs: 100, document: doc, random: () => 0 });
  poller.start();
  assert.equal(calls, 1);
  assert.equal(poller.isInFlight(), true);
  t.mock.timers.tick(1000);
  assert.equal(calls, 1, '请求未完成时 tick 被跳过');
  poller.refresh();
  assert.equal(calls, 1, '请求未完成时显式 refresh 也不重入');
  finishFirst();
  await flushMicrotasks();
  assert.equal(poller.isInFlight(), false);
  t.mock.timers.tick(100);
  assert.equal(calls, 2);
  await flushMicrotasks();
  assert.equal(poller.isInFlight(), false);
  poller.destroy();
});

test('异步失败不会卡死单飞状态，下一轮仍会继续轮询', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'], now: 0 });
  const doc = new FakeVisibilityDocument();
  let calls = 0;
  const poller = createVisibilityPoller(() => {
    calls += 1;
    return calls === 1 ? Promise.reject(new Error('network')) : Promise.resolve();
  }, { intervalMs: 100, document: doc, random: () => 0 });
  poller.start();
  await flushMicrotasks();
  assert.equal(poller.isInFlight(), false);
  t.mock.timers.tick(100);
  assert.equal(calls, 2);
  await flushMicrotasks();
  poller.destroy();
});

test('destroy() 移除 visibility 监听器并清理全部定时器，之后不再触发', (t) => {
  const originalSetInterval = globalThis.setInterval;
  const originalClearInterval = globalThis.clearInterval;
  const originalSetTimeout = globalThis.setTimeout;
  const originalClearTimeout = globalThis.clearTimeout;
  const active = new Map<number, 'timeout' | 'interval'>();
  let nextId = 1;
  globalThis.setInterval = ((_callback: () => void, _ms?: number) => {
    const id = nextId++;
    active.set(id, 'interval');
    return id as unknown as ReturnType<typeof setInterval>;
  }) as unknown as typeof setInterval;
  globalThis.clearInterval = ((id: ReturnType<typeof setInterval>) => {
    active.delete(id as unknown as number);
  }) as unknown as typeof clearInterval;
  globalThis.setTimeout = ((_callback: () => void, _ms?: number) => {
    const id = nextId++;
    active.set(id, 'timeout');
    return id as unknown as ReturnType<typeof setTimeout>;
  }) as unknown as typeof setTimeout;
  globalThis.clearTimeout = ((id: ReturnType<typeof setTimeout>) => {
    active.delete(id as unknown as number);
  }) as unknown as typeof clearTimeout;
  t.after(() => {
    globalThis.setInterval = originalSetInterval;
    globalThis.clearInterval = originalClearInterval;
    globalThis.setTimeout = originalSetTimeout;
    globalThis.clearTimeout = originalClearTimeout;
  });

  const doc = new FakeVisibilityDocument();
  let calls = 0;
  const poller = createVisibilityPoller(() => { calls += 1; }, {
    intervalMs: 1000,
    document: doc,
    random: () => 0,
  });
  poller.start();
  assert.equal(doc.listenerCount, 1);
  assert.equal(active.size, 1, '可见期有一个周期定时器');
  doc.setHidden(true);
  assert.equal(active.size, 0, '隐藏后周期定时器被清理');
  doc.setHidden(false);
  assert.equal(active.size, 1, '仅保留一个恢复冷却定时器');
  poller.destroy();
  assert.equal(doc.listenerCount, 0, 'visibilitychange 监听器被移除');
  assert.equal(active.size, 0, '冷却与周期定时器全部清理');
  poller.refresh();
  poller.request();
  poller.setIntervalMs(100);
  poller.start();
  assert.equal(calls, 1, '销毁后任何入口都不再调用');
  assert.equal(active.size, 0, '销毁后不会重新创建定时器');

  const hiddenDoc = new FakeVisibilityDocument(true);
  const hiddenPoller = createVisibilityPoller(() => { calls += 1; }, {
    intervalMs: 1000,
    hiddenIntervalMs: 5000,
    document: hiddenDoc,
    random: () => 0,
  });
  hiddenPoller.start();
  assert.equal(active.size, 1, '隐藏期低频保活定时器生效');
  hiddenPoller.destroy();
  assert.equal(active.size, 0, '隐藏期定时器也被清理');
  assert.equal(hiddenDoc.listenerCount, 0);
});

test('setIntervalMs() 动态退避/恢复：缩短或延长都以新间隔重新计时', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'], now: 0 });
  const doc = new FakeVisibilityDocument();
  let calls = 0;
  const poller = createVisibilityPoller(() => { calls += 1; }, {
    intervalMs: 100,
    document: doc,
    random: () => 0,
  });
  poller.start();
  assert.equal(calls, 1);
  poller.setIntervalMs(10_000);
  t.mock.timers.tick(5000);
  assert.equal(calls, 1);
  t.mock.timers.tick(5000);
  assert.equal(calls, 2);
  poller.setIntervalMs(300);
  t.mock.timers.tick(300);
  assert.equal(calls, 3);
  poller.destroy();
});

test('start() 可重复调用不会重复叠加监听器或定时器', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'], now: 0 });
  const doc = new FakeVisibilityDocument();
  let calls = 0;
  const poller = createVisibilityPoller(() => { calls += 1; }, {
    intervalMs: 100,
    document: doc,
    random: () => 0,
  });
  poller.start();
  poller.start();
  poller.start();
  assert.equal(doc.listenerCount, 1);
  assert.equal(calls, 1);
  t.mock.timers.tick(100);
  assert.equal(calls, 2);
  poller.destroy();
});
