import { emitWeb } from './emit-web.ts';
/** ChatDock 渲染知识库引用（TAN-9899 验收 4：真实 DOM）。 */
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import test from 'node:test';
import { JSDOM } from 'jsdom';
import ts from 'typescript';

/** 每个用例独立编译（临时目录用完即删，避免缓存指向已删除目录）。 */
async function compileWeb(): Promise<string> {
  const outDir = mkdtempSync(join(process.cwd(), 'apps/web', '.tmp-rag-cite-'));
  const configPath = join(process.cwd(), 'apps/web/tsconfig.json');
  const configFile = ts.readConfigFile(configPath, ts.sys.readFile);
  const parsed = ts.parseJsonConfigFileContent(configFile.config, ts.sys, join(process.cwd(), 'apps/web'));
  emitWeb(parsed, outDir);
  return outDir;
}

test('DOM：发送消息后渲染 /api/chat/prompt 返回的引用', async (t) => {
  const outDir = await compileWeb();
  t.after(() => rmSync(outDir, { recursive: true, force: true }));

  const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', {
    url: 'http://localhost/',
    pretendToBeVisual: true,
  });
  const { window } = dom;
  globalThis.window = window as unknown as Window & typeof globalThis;
  globalThis.document = window.document as unknown as Document;
  globalThis.HTMLElement = window.HTMLElement as unknown as typeof HTMLElement;
  globalThis.Event = window.Event as unknown as typeof Event;
  globalThis.Node = window.Node as unknown as typeof Node;
  globalThis.IS_REACT_ACT_ENVIRONMENT = false;
  window.localStorage.setItem('daex.accessToken', 'access-1');

  const calls: Array<{ url: string; body?: unknown }> = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    calls.push({ url, body: init?.body ? JSON.parse(String(init.body)) : undefined });
    if (url.includes('/api/chat/prompt')) {
      return new Response(
        JSON.stringify({
          system: 'SYSTEM with kb',
          references: [
            { title: '部署手册', citation: '/docs/deploy.md#c1' },
            { title: '发布流程', citation: '/docs/release.md#c2' },
          ],
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    }
    return new Response(JSON.stringify({ items: [] }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
  }) as unknown as typeof fetch;

  try {
    const { createRoot } = await import('react-dom/client');
    const { ChatDock } = await import(pathToFileURL(join(outDir, 'features/chat/ChatDock.js')).href);
    const sent: string[] = [];
    const transport = {
      send: async (prompt: string) => {
        sent.push(prompt);
      },
      stop: () => undefined,
    };
    const storage = (() => {
      const map = new Map<string, string>();
      return {
        getItem: (k: string) => map.get(k) ?? null,
        setItem: (k: string, v: string) => void map.set(k, v),
        removeItem: (k: string) => void map.delete(k),
      };
    })();

    const { createElement } = await import('react');
    const container = window.document.querySelector<HTMLElement>('#root')!;
    const root = createRoot(container);
    root.render(createElement(ChatDock, { transport, storage }));
    await new Promise((resolve) => setTimeout(resolve, 400));

    const textarea = container.querySelector<HTMLTextAreaElement>('textarea[aria-label="输入消息"]')!;
    Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, 'value')!.set!.call(
      textarea,
      '发布流程是什么',
    );
    textarea.dispatchEvent(new window.Event('input', { bubbles: true }));
    await new Promise((resolve) => setTimeout(resolve, 150));
    textarea.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    await new Promise((resolve) => setTimeout(resolve, 1000));

    assert.ok(calls.some((call) => call.url.includes('/api/chat/prompt')), '应请求 /api/chat/prompt');
    const section = container.querySelector('[data-testid="rag-references"]');
    assert.ok(section, '应渲染知识库引用区');
    assert.match(section!.textContent ?? '', /部署手册/);
    assert.match(section!.textContent ?? '', /\/docs\/deploy\.md#c1/);
    assert.equal(sent.length, 1);

    root.unmount();
  } finally {
    globalThis.fetch = originalFetch;
    window.close();
  }
});

test('DOM：助手消息内容内渲染 [n] 引用（MessageList）', async (t) => {
  const outDir = await compileWeb();
  t.after(() => rmSync(outDir, { recursive: true, force: true }));

  const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', {
    url: 'http://localhost/',
    pretendToBeVisual: true,
  });
  const { window } = dom;
  globalThis.window = window as unknown as Window & typeof globalThis;
  globalThis.document = window.document as unknown as Document;
  globalThis.HTMLElement = window.HTMLElement as unknown as typeof HTMLElement;
  globalThis.Node = window.Node as unknown as typeof Node;
  globalThis.IS_REACT_ACT_ENVIRONMENT = false;

  try {
    const { createRoot } = await import('react-dom/client');
    const { createElement } = await import('react');
    const { MessageList } = await import(pathToFileURL(join(outDir, 'features/chat/MessageList.js')).href);

    const container = window.document.querySelector<HTMLElement>('#root')!;
    const root = createRoot(container);
    root.render(
      createElement(MessageList, {
        messages: [
          {
            id: 'm1',
            role: 'assistant',
            status: 'done',
            content: '按发布流程执行：先跑 pnpm verify [1]。',
            createdAt: '2026-01-01T00:00:00.000Z',
          },
        ],
        references: [{ title: '部署手册', citation: '/docs/deploy.md#c1' }],
      }),
    );
    await new Promise((resolve) => setTimeout(resolve, 300));

    const assistant = container.querySelector('.chat-message--assistant');
    assert.ok(assistant, '应有助手消息');
    const citations = assistant!.querySelector('[data-testid="message-citations"]');
    assert.ok(citations, '引用应渲染在助手消息内容内');
    assert.match(citations!.textContent ?? '', /\[1\]/);
    assert.match(citations!.textContent ?? '', /部署手册/);

    root.unmount();
  } finally {
    window.close();
  }
});

// JSDOM/React 可能留下定时器导致进程不退出（verify 的 spawnSync 会一直等）：
// 所有用例结束后按当前 exitCode 强制退出（失败仍为 1）。
test.after(() => {
  // FORCE_EXIT disabled for debug
});
