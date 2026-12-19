import assert from 'node:assert/strict';
import test from 'node:test';
import { JSDOM } from 'jsdom';
import { createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { useVisibilityInterval, type VisibilityDocument } from './visibility-poll.ts';

class FakeVisibilityDocument implements VisibilityDocument {
  hidden: boolean;
  private readonly listeners = new Set<() => void>();

  constructor(hidden: boolean) {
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

const delay = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

async function waitFor(check: () => boolean, timeoutMs = 1500): Promise<void> {
  const started = Date.now();
  while (!check()) {
    if (Date.now() - started > timeoutMs) throw new Error('等待超时');
    await delay(10);
  }
}

test('useVisibilityInterval：隐藏暂停、可见冷却后恢复、卸载清理监听与定时器', async (t) => {
  const dom = new JSDOM('<div id="root"></div>', { url: 'http://localhost/' });
  const { window } = dom;
  const previousWindow = Object.getOwnPropertyDescriptor(globalThis, 'window');
  const previousDocument = Object.getOwnPropertyDescriptor(globalThis, 'document');
  Object.defineProperty(globalThis, 'window', { configurable: true, writable: true, value: window });
  Object.defineProperty(globalThis, 'document', { configurable: true, writable: true, value: window.document });
  t.after(() => {
    if (previousWindow) Object.defineProperty(globalThis, 'window', previousWindow);
    else Reflect.deleteProperty(globalThis, 'window');
    if (previousDocument) Object.defineProperty(globalThis, 'document', previousDocument);
    else Reflect.deleteProperty(globalThis, 'document');
    window.close();
  });

  const fakeDocument = new FakeVisibilityDocument(true);
  let calls = 0;
  const random = () => 0;
  const handleRef: { current: ReturnType<typeof useVisibilityInterval> | null } = { current: null };

  function Probe(): null {
    handleRef.current = useVisibilityInterval(() => { calls += 1; }, 40, {
      document: fakeDocument,
      random,
      resumeCooldownMs: 0,
    });
    return null;
  }

  const container = window.document.querySelector<HTMLElement>('#root')!;
  const root = createRoot(container);
  root.render(createElement(Probe));
  t.after(() => root.unmount());

  await delay(120);
  assert.equal(fakeDocument.listenerCount, 1, 'Hook 挂载后注册 visibilitychange');
  assert.equal(calls, 0, '隐藏状态下不发起轮询');

  fakeDocument.setHidden(false);
  await waitFor(() => calls === 1);
  await waitFor(() => calls >= 2);
  const handle = handleRef.current;
  assert.ok(handle, '应返回稳定控制句柄');

  handle.setIntervalMs(10_000);
  await delay(30);
  const afterBackoff = calls;
  await delay(120);
  assert.equal(calls, afterBackoff, '动态退避后不再按 40ms 轮询');

  handle.request();
  await waitFor(() => calls > afterBackoff);

  root.unmount();
  assert.equal(fakeDocument.listenerCount, 0, '卸载后移除 visibilitychange 监听器');
  const afterUnmount = calls;
  await delay(160);
  assert.equal(calls, afterUnmount, '卸载后不再触发任何轮询');
});
