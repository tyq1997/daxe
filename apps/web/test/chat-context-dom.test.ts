import { emitWeb } from './emit-web.ts';
/**
 * ChatDock 上下文注入 DOM 测试（TAN-9856 返工）：
 * - 真实 API 补全当前 issue 的标题/正文，进入实际发送文本；
 * - 导航（hashchange）后上下文切换；
 * - 关闭隐私开关后不发送正文；
 * - 服务端 prompt 端点可用时优先使用其 system。
 */
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, rmSync, symlinkSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import test from 'node:test';
import { JSDOM } from 'jsdom';
import ts from 'typescript';

let outDirPromise: Promise<string> | null = null;
async function compileWeb(): Promise<string> {
  outDirPromise ??= (async () => {
    const outDir = mkdtempSync(join(process.cwd(), '.tmp-chat-context-'));
    // 让编译产物能解析 workspace 依赖（如 @daex/core）：链到 apps/web/node_modules。
    const webModules = join(process.cwd(), 'apps/web/node_modules');
    const rootModules = join(process.cwd(), 'node_modules');
    const modules = existsSync(join(webModules, '@daex/core')) ? webModules : rootModules;
    if (existsSync(modules)) symlinkSync(modules, join(outDir, 'node_modules'), 'junction');
    const configPath = join(process.cwd(), 'apps/web/tsconfig.json');
    const configFile = ts.readConfigFile(configPath, ts.sys.readFile);
    const parsed = ts.parseJsonConfigFileContent(configFile.config, ts.sys, join(process.cwd(), 'apps/web'));
    emitWeb(parsed, outDir);
    return outDir;
  })();
  return outDirPromise;
}

test('DOM：上下文随 issue 导航更新、正文可隐私关闭、发送文本含标题正文', async (t) => {
  const outDir = await compileWeb();
  t.after(() => rmSync(outDir, { recursive: true, force: true }));

  const jsdom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', {
    url: 'http://localhost/#/issues?issue=DCL-1',
    pretendToBeVisual: true,
  });
  const { window } = jsdom;
  globalThis.window = window as unknown as Window & typeof globalThis;
  globalThis.document = window.document as unknown as Document;
  globalThis.HTMLElement = window.HTMLElement as unknown as typeof HTMLElement;
  globalThis.Event = window.Event as unknown as typeof Event;
  globalThis.Node = window.Node as unknown as typeof Node;
  globalThis.localStorage = window.localStorage;
  globalThis.location = window.location as unknown as Location;
  globalThis.IS_REACT_ACT_ENVIRONMENT = false;

  const { createRoot } = await import('react-dom/client');
  const { ChatDock } = await import(pathToFileURL(join(outDir, 'features/chat/ChatDock.js')).href);
  const { createElement } = await import('react');

  const issues: Record<string, { id: string; identifier: string; title: string; description: string }> = {
    'DCL-1': { id: 'i1', identifier: 'DCL-1', title: '拆分登录改造', description: '登录需要拆成三步' },
    'DCL-2': { id: 'i2', identifier: 'DCL-2', title: '修复导出', description: '导出 CSV 缺列' },
  };
  const api = {
    async get<T>(path: string, options?: { query?: Record<string, unknown> }): Promise<T> {
      if (path === '/api/search') {
        const q = String(options?.query?.['q'] ?? '');
        return { items: Object.values(issues).filter((item) => item.identifier === q) } as T;
      }
      if (path.startsWith('/api/issues/') && path.endsWith('/comments')) {
        return { items: [{ body: '评论：先拆接口' }] } as T;
      }
      if (path.startsWith('/api/issues/')) {
        const id = decodeURIComponent(path.split('/').pop()!);
        const found = Object.values(issues).find((item) => item.id === id)!;
        return found as T;
      }
      throw new Error('unexpected ' + path);
    },
    async post<T>(path: string, body?: unknown): Promise<T> {
      if (path === '/api/chat/prompt') {
        const context = (body as { context?: { selection?: { identifier?: string; title?: string; body?: string } } }).context;
        const selection = context?.selection;
        return {
          system: `SYSTEM ${selection?.identifier ?? ''} ${selection?.title ?? ''} ${selection?.body ?? ''}`.trim(),
          truncated: false,
          dropped: [],
          estimatedTokens: 1,
        } as T;
      }
      return {} as T;
    },
  };

  const sent: string[] = [];
  const transport = {
    // TAN-10094 同步：ChatDock 现在把 system 作为第三个参数传给 transport（不再拼进 prompt），
    // 测试按真实传输层行为拼回，保持原有断言语义。
    send: async (prompt: string, _handlers?: unknown, system?: string) => {
      sent.push(`${system ?? ''}\n\n用户：${prompt}`);
    },
    stop: () => undefined,
  };

  const storage = (() => {
    const map = new Map<string, string>();
    return { getItem: (k: string) => map.get(k) ?? null, setItem: (k: string, v: string) => void map.set(k, v) };
  })();

  const container = window.document.querySelector<HTMLElement>('#root')!;
  const root = createRoot(container);
  root.render(createElement(ChatDock, { api, transport, storage }));
  await new Promise((resolve) => setTimeout(resolve, 120));

  const setDraft = (value: string): void => {
    const textarea = container.querySelector<HTMLTextAreaElement>('textarea[aria-label="输入消息"]')!;
    Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, 'value')!.set!.call(textarea, value);
    textarea.dispatchEvent(new window.Event('input', { bubbles: true }));
  };
  const pressEnter = (): void => {
    const textarea = container.querySelector<HTMLTextAreaElement>('textarea[aria-label="输入消息"]')!;
    textarea.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
  };

  setDraft('这条怎么拆');
  await new Promise((resolve) => setTimeout(resolve, 30));
  pressEnter();
  await new Promise((resolve) => setTimeout(resolve, 120));
  assert.equal(sent.length, 1, '应发送一次');
  assert.match(sent[0]!, /DCL-1/);
  assert.match(sent[0]!, /拆分登录改造/, '标题进入发送文本');
  assert.match(sent[0]!, /登录需要拆成三步/, '正文进入发送文本');
  assert.match(sent[0]!, /评论：先拆接口/, '评论进入发送文本');

  // 关闭隐私开关后不发送正文
  const toggle = container.querySelector<HTMLInputElement>('[data-testid="chat-context-bodies"]')!;
  assert.ok(toggle, '隐私开关存在');
  toggle.click();
  await new Promise((resolve) => setTimeout(resolve, 120));
  setDraft('再问一次');
  await new Promise((resolve) => setTimeout(resolve, 20));
  pressEnter();
  await new Promise((resolve) => setTimeout(resolve, 120));
  assert.doesNotMatch(sent[1]!, /登录需要拆成三步/);
  assert.doesNotMatch(sent[1]!, /评论：先拆接口/);
  assert.match(sent[1]!, /DCL-1/);

  // 导航到另一个 issue：hashchange 后上下文切换
  window.location.hash = '#/issues?issue=DCL-2';
  window.dispatchEvent(new window.HashChangeEvent('hashchange'));
  await new Promise((resolve) => setTimeout(resolve, 150));
  setDraft('这个呢');
  await new Promise((resolve) => setTimeout(resolve, 20));
  pressEnter();
  await new Promise((resolve) => setTimeout(resolve, 120));
  assert.match(sent[2]!, /DCL-2/);
  assert.match(sent[2]!, /修复导出/);
  assert.doesNotMatch(sent[2]!, /拆分登录改造/, '不应再带旧 issue 标题');
  assert.ok(container.querySelector('[data-testid="chat-context"]'), 'chips 区域存在');

  root.unmount();
});
