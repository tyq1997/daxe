import assert from 'node:assert/strict';
import { test } from 'node:test';
import { JSDOM } from 'jsdom';
import { createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { emptyChatState, newSession, type ChatStorage } from '../src/features/chat/chatStore.ts';
import { useChatDock, type ChatTransport, type UseChatDockResult } from '../src/features/chat/useChatDock.ts';

const dom = new JSDOM('<!doctype html><html><body><div id="app"></div></body></html>', {
  pretendToBeVisual: true,
});
const { window } = dom;
globalThis.window = window as unknown as Window & typeof globalThis;
globalThis.document = window.document as unknown as Document;
globalThis.HTMLElement = window.HTMLElement as unknown as typeof HTMLElement;
globalThis.Event = window.Event as unknown as typeof Event;

function memoryStorage(): ChatStorage {
  const map = new Map<string, string>();
  return {
    getItem: (key) => map.get(key) ?? null,
    setItem: (key, value) => void map.set(key, value),
  };
}

async function waitFor(predicate: () => boolean, timeoutMs = 1500): Promise<void> {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error('waitFor 超时');
}

function Harness({ transport, storage }: { transport: ChatTransport; storage: ChatStorage }) {
  const dock = useChatDock({ transport, storage });
  // 暴露给测试调用（只读诊断用，不影响渲染）
  (globalThis as unknown as { __dock?: UseChatDockResult }).__dock = dock;
  const messages = dock.state.sessions.flatMap((session) => session.messages);
  return createElement(
    'div',
    null,
    messages.map((message) =>
      createElement('div', { key: message.id, 'data-status': message.status }, message.content),
    ),
  );
}

test('真实 transport 被 abort：最终状态保持 canceled，且可再次发送（重试入口）', async () => {
  const storage = memoryStorage();
  // 预置一个会话，避免 hook 初始为空导致 beginExchange 无 activeId。
  const seeded = newSession(emptyChatState(), '测试会话');
  storage.setItem('daex.chat.dock.v1', JSON.stringify(seeded));

  const transport: ChatTransport = {
    send: (_prompt, { onDelta, signal }) =>
      new Promise((_resolve, reject) => {
        onDelta('第一段');
        signal.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')));
      }),
  };

  const container = window.document.querySelector<HTMLElement>('#app')!;
  let root: Root | null = createRoot(container);
  root.render(createElement(Harness, { transport, storage }));
  await waitFor(() => Boolean((globalThis as unknown as { __dock?: UseChatDockResult }).__dock));

  const dock = (globalThis as unknown as { __dock: UseChatDockResult }).__dock;
  dock.send('你好');
  await waitFor(() => Boolean(container.querySelector('[data-status="streaming"]')));
  assert.match(container.textContent ?? '', /第一段/);

  dock.stop();
  await waitFor(() => Boolean(container.querySelector('[data-status="canceled"]')));
  assert.equal(
    container.querySelector('[data-status="error"]'),
    null,
    'abort 后不能被 error 覆盖',
  );
  assert.match(container.textContent ?? '', /第一段/, '已生成内容保留');

  // 重试入口仍可用：再次发送应进入 streaming（cancelled 之后可重试）。
  dock.send('再试一次');
  await waitFor(() => Boolean(container.querySelector('[data-status="streaming"]')));
  dock.stop();
  await waitFor(() => {
    const statuses = [...container.querySelectorAll('[data-status]')].map((el) =>
      el.getAttribute('data-status'),
    );
    return statuses.filter((status) => status === 'canceled').length >= 2;
  });

  root.unmount();
  root = null;
});