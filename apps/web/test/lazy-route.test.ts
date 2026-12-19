import assert from 'node:assert/strict';
import { test } from 'node:test';
import { JSDOM } from 'jsdom';
import { createRouteAttemptController, loadLazyRoute } from '../src/lib/lazy-route.ts';

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function setup() {
  const dom = new JSDOM('<!doctype html><div id="content"></div>');
  const host = dom.window.document.querySelector<HTMLElement>('#content')!;
  return { dom, host, attempts: createRouteAttemptController() };
}

test('快速连续切换 6 个路由：乱序返回的旧 chunk 不覆盖最后路由', async () => {
  const { host, attempts } = setup();
  const loads = Array.from({ length: 6 }, () => deferred<string>());
  const runs = loads.map((load, index) =>
    loadLazyRoute({
      attempt: attempts.begin(),
      host,
      label: `页面${index + 1}`,
      load: () => load.promise,
      mount: (text) => {
        host.dataset.mounted = `page-${index}`;
        host.textContent = text;
      },
      onRetry: () => {
        throw new Error('过期 loading 不应触发重试');
      },
    }),
  );

  assert.equal(host.querySelector('[data-route-lazy-state="loading"]') !== null, true);
  assert.match(host.textContent ?? '', /正在加载页面6/);
  assert.equal(host.getAttribute('aria-busy'), 'true');

  for (const index of [1, 3]) {
    loads[index]!.resolve(`stale-${index}`);
    await Promise.resolve();
    await Promise.resolve();
    assert.equal(host.dataset.mounted, undefined);
    assert.match(host.textContent ?? '', /正在加载页面6/);
  }
  loads[5]!.resolve('current-6');
  assert.equal(await runs[5], true);
  assert.equal(host.dataset.mounted, 'page-5');
  assert.equal(host.textContent, 'current-6');
  assert.equal(host.getAttribute('aria-busy'), null);

  for (const index of [0, 2, 4]) {
    loads[index]!.resolve(`stale-${index}`);
    await Promise.resolve();
    await Promise.resolve();
  }
  assert.deepEqual(await Promise.all(runs), [false, false, false, false, false, true]);
  assert.equal(host.dataset.mounted, 'page-5');
  assert.equal(host.textContent, 'current-6');
});

test('加载失败显示重试按钮；过期路由的失败不弹错也不覆盖当前内容', async () => {
  const { host, attempts } = setup();
  const staleLoad = deferred<string>();
  const staleAttempt = attempts.begin();
  let staleErrors = 0;
  let staleRetries = 0;
  const staleRun = loadLazyRoute({
    attempt: staleAttempt,
    host,
    label: '旧页面',
    load: () => staleLoad.promise,
    mount: () => undefined,
    onRetry: () => {
      staleRetries += 1;
    },
    onError: () => {
      staleErrors += 1;
    },
  });

  const currentLoad = deferred<string>();
  const currentAttempt = attempts.begin();
  let errors = 0;
  let retries = 0;
  const currentRun = loadLazyRoute({
    attempt: currentAttempt,
    host,
    label: '知识库',
    load: () => currentLoad.promise,
    mount: (text) => {
      host.textContent = text;
    },
    onRetry: () => {
      retries += 1;
    },
    onError: () => {
      errors += 1;
    },
  });
  currentLoad.reject(new Error('chunk offline'));
  assert.equal(await currentRun, false);
  assert.equal(errors, 1);
  assert.equal(host.querySelector('[data-route-lazy-state="error"]') !== null, true);
  assert.equal(host.querySelector('[role="alert"]') !== null, true);
  assert.match(host.textContent ?? '', /知识库加载失败/);
  const retry = host.querySelector<HTMLButtonElement>('[data-route-retry]')!;
  assert.equal(retry.textContent, '重试');
  retry.click();
  assert.equal(retries, 1);

  staleLoad.reject(new Error('stale chunk offline'));
  assert.equal(await staleRun, false);
  assert.equal(staleErrors, 0);
  assert.equal(staleRetries, 0);
  assert.match(host.textContent ?? '', /知识库加载失败/);
});

test('挂载阶段异常也转成当前路由的重试提示', async () => {
  const { host, attempts } = setup();
  let errors = 0;
  const run = loadLazyRoute({
    attempt: attempts.begin(),
    host,
    label: '统一工作台',
    load: async () => 'loaded',
    mount: () => {
      throw new Error('mount failed');
    },
    onRetry: () => undefined,
    onError: () => {
      errors += 1;
    },
  });
  assert.equal(await run, false);
  assert.equal(errors, 1);
  assert.match(host.textContent ?? '', /统一工作台加载失败/);
  assert.equal(host.querySelector('[data-route-retry]') !== null, true);
});
