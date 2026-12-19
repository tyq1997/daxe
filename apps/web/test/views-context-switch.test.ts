import { emitWeb } from './emit-web.ts';
/**
 * TAN-11010 返修回归（页面级）：延迟 A 的写入响应，切换到 B 后放行。
 * B 不应看到 A 的视图、筛选或分享链接。
 */

import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import test, { type TestContext } from 'node:test';
import { JSDOM } from 'jsdom';
import { AUTH_CHANGED_EVENT } from '../src/features/auth/session.ts';
import { DEFAULT_VIEW, type ViewConfig } from '../src/features/issues/types.ts';

const A_TOKEN = fakeJwt('u-a');
const B_TOKEN = fakeJwt('u-b');
const A_VIEW = {
  id: 'view-a',
  name: 'A私密视图',
  config: DEFAULT_VIEW,
  updatedAt: '2026-12-02T00:00:00.000Z',
  scope: 'personal',
  favorite: true,
  canEdit: true,
  shared: false,
  version: 1,
};

function fakeJwt(sub: string): string {
  const encode = (value: unknown) => Buffer.from(JSON.stringify(value)).toString('base64url');
  return `${encode({ alg: 'HS256' })}.${encode({ sub })}.sig`;
}

function setAccessToken(storage: Storage, token: string): void {
  storage.setItem('daex.accessToken', token);
  storage.setItem('daex.refreshToken', 'refresh-1');
}

function json(body: unknown, status = 200): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    text: async () => JSON.stringify(body),
  } as Response;
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** 整个测试进程只 emit 一次，避免重复 tsc 编译耗尽内存。 */
let compiled: Promise<string> | null = null;
async function ensureCompiled(): Promise<string> {
  compiled ??= (async () => {
    const ts = await import('typescript');
    const outDir = mkdtempSync(join(process.cwd(), 'apps/web/.tmp-switch-'));
    const configFile = ts.readConfigFile(
      join(process.cwd(), 'apps/web/tsconfig.json'),
      ts.sys.readFile,
    );
    const parsed = ts.parseJsonConfigFileContent(
      configFile.config,
      ts.sys,
      join(process.cwd(), 'apps/web'),
    );
    emitWeb(parsed, outDir);
    return outDir;
  })();
  return compiled;
}

interface Deferred {
  promise: Promise<Response>;
  resolve: (value: Response) => void;
}

function deferred(): Deferred {
  let resolve!: (value: Response) => void;
  const promise = new Promise<Response>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

interface Harness {
  dom: JSDOM;
  container: HTMLElement;
  root: { render(node: unknown): void; unmount(): void };
  act: (callback: () => Promise<void>) => Promise<void>;
  createElement: (type: unknown, props: unknown) => unknown;
  IssueListView: (props: Record<string, unknown>) => unknown;
  pending: { save: Deferred[]; share: Deferred[] };
  switchTo: (token: string) => Promise<void>;
}

async function setup(
  t: TestContext,
  fetchImpl: (url: string, method: string, authorization: string) => Promise<Response> | Response,
): Promise<Harness> {
  const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', {
    pretendToBeVisual: true,
    url: 'http://localhost/',
  });
  const g = globalThis as unknown as Record<string, unknown>;
  g['window'] = dom.window;
  g['document'] = dom.window.document;
  g['HTMLElement'] = dom.window.HTMLElement;
  g['Event'] = dom.window.Event;
  g['MouseEvent'] = dom.window.MouseEvent;
  g['localStorage'] = dom.window.localStorage;
  g['sessionStorage'] = dom.window.sessionStorage;
  g['IS_REACT_ACT_ENVIRONMENT'] = true;
  Object.defineProperty(globalThis, 'location', { value: dom.window.location, configurable: true });
  Object.defineProperty(globalThis, 'navigator', {
    value: dom.window.navigator,
    configurable: true,
  });
  setAccessToken(dom.window.localStorage, A_TOKEN);

  const pending: { save: Deferred[]; share: Deferred[] } = { save: [], share: [] };
  g['fetch'] = async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    const method = init?.method ?? 'GET';
    const authorization = (init?.headers as Record<string, string> | undefined)?.authorization ?? '';
    if (url === '/api/views' && method === 'POST') {
      const next = deferred();
      pending.save.push(next);
      return next.promise;
    }
    if (url.includes('/api/views/') && url.endsWith('/share') && method === 'POST') {
      const next = deferred();
      pending.share.push(next);
      return next.promise;
    }
    return fetchImpl(url, method, authorization);
  };
  t.after(() => {
    dom.window.close();
  });

  const outDir = await ensureCompiled();
  const { createRoot } = await import('react-dom/client');
  const { act, createElement } = await import('react');
  const { IssueListView } = await import(
    pathToFileURL(join(outDir, 'features/issues/IssueListView.js')).href
  );
  const container = dom.window.document.getElementById('root') as HTMLElement;
  const root = createRoot(container);

  const switchTo = async (token: string) => {
    await act(async () => {
      setAccessToken(dom.window.localStorage, token);
      dom.window.dispatchEvent(new dom.window.Event(AUTH_CHANGED_EVENT));
      await delay(80);
    });
  };

  return {
    dom,
    container,
    root: { render: (node) => root.render(node as never), unmount: () => root.unmount() },
    act: (callback) => act(callback),
    createElement: createElement as (type: unknown, props: unknown) => unknown,
    IssueListView: IssueListView as (props: Record<string, unknown>) => unknown,
    pending,
    switchTo,
  };
}

const bareApis = {
  issuesApi: {
    list: async () => [],
    listAll: async () => [],
    setPriority: async () => ({}) as never,
    move: async () => ({}) as never,
    create: async () => ({}) as never,
  },
  labelsApi: {
    list: async () => [],
    create: async () => ({}) as never,
    update: async () => ({}) as never,
    remove: async () => undefined,
    merge: async () => ({}) as never,
    issueLabels: async () => [],
    setIssueLabels: async () => [],
  },
};

async function renderList(h: Harness): Promise<void> {
  const source = {
    load: async () => [
      {
        id: 'uuid-1',
        identifier: 'DCL-1',
        title: '第一条',
        state: 'todo',
        priority: 'medium',
        labelIds: [],
        assignee: null,
        updatedAt: '2026-12-02T00:00:00.000Z',
        createdAt: '2026-12-02T00:00:00.000Z',
        version: 1,
      },
    ],
  };
  await h.act(async () => {
    h.root.render(
      h.createElement(h.IssueListView, {
        source,
        initialSearch: 'q=A私密',
        virtualize: false,
        ...bareApis,
      }),
    );
    await delay(80);
  });
}

function clickText(h: Harness, text: string): void {
  const node = Array.from(h.container.querySelectorAll('button')).find((button) =>
    (button.textContent ?? '').includes(text),
  );
  assert.ok(node, `按钮「${text}」应存在`);
  node.dispatchEvent(new h.dom.window.MouseEvent('click', { bubbles: true }));
}

function assertNoAState(h: Harness): void {
  const text = h.container.textContent ?? '';
  assert.equal(text.includes('A私密'), false, `B 看到了 A 的筛选或视图：${text.slice(0, 200)}`);
  assert.equal(h.container.querySelector('[data-testid="filter-chips"]'), null);
  assert.equal(h.container.querySelector('[data-testid="view-manager"]'), null);
  const options = Array.from(h.container.querySelectorAll('.view-select option')).map(
    (option) => option.textContent ?? '',
  );
  assert.deepEqual(options, ['自定义视图']);
  const toast = h.dom.window.document.getElementById('daex-toast')?.textContent ?? '';
  assert.equal(toast.includes('A私密'), false);
  assert.equal(toast.includes('已保存'), false);
  assert.equal(toast.includes('已复制到剪贴板'), false);
}

test('页面级：延迟 A 的保存响应，切到 B 后放行，B 看不到 A 的视图/筛选', async (t) => {
  const h = await setup(t, (url, method, authorization) => {
    if (url === '/api/views' && method === 'GET') {
      return json({ views: authorization.includes(fakeJwt('u-a')) ? [A_VIEW] : [] });
    }
    return json({ items: [] });
  });
  await renderList(h);
  assert.match(h.container.textContent ?? '', /A私密/, 'A 的筛选应先可见');

  await h.act(async () => {
    clickText(h, '视图管理');
    await delay(10);
  });
  await h.act(async () => {
    const input = h.container.querySelector('input[aria-label="视图名称"]');
    assert.ok(input);
    const setter = Object.getOwnPropertyDescriptor(h.dom.window.HTMLInputElement.prototype, 'value')
      ?.set;
    setter?.call(input, 'A私密视图');
    input.dispatchEvent(new h.dom.window.Event('input', { bubbles: true }));
    await delay(10);
  });
  await h.act(async () => {
    clickText(h, '保存当前视图');
    await delay(20);
  });
  assert.equal(h.pending.save.length, 1, 'A 的保存请求应被延迟');

  await h.switchTo(B_TOKEN);
  h.pending.save[0]?.resolve(json({ ...A_VIEW, name: 'A私密视图' }, 201));
  await h.act(async () => {
    await delay(80);
  });

  assertNoAState(h);
  const bCache = h.dom.window.localStorage.getItem(
    'daex.issues.views.v2:user:u-b:workspace.views',
  );
  assert.deepEqual(JSON.parse(bCache ?? '[]'), []);
  await h.act(async () => h.root.unmount());
});

test('页面级：延迟 A 的分享响应，切到 B 后放行，B 看不到 A 的链接', async (t) => {
  const h = await setup(t, (url, method, authorization) => {
    if (url === '/api/views' && method === 'GET') {
      return json({ views: authorization.includes(A_TOKEN) ? [A_VIEW] : [] });
    }
    return json({ items: [] });
  });
  await renderList(h);
  await h.act(async () => {
    clickText(h, '视图管理');
    await delay(10);
  });
  assert.match(h.container.textContent ?? '', /A私密视图/);

  await h.act(async () => {
    clickText(h, '分享链接');
    await delay(20);
  });
  assert.equal(h.pending.share.length, 1, 'A 的分享请求应被延迟');

  await h.switchTo(B_TOKEN);
  h.pending.share[0]?.resolve(
    json({ view: { ...A_VIEW, shared: true }, shareUrl: '#/issues?view=a-token' }),
  );
  await h.act(async () => {
    await delay(80);
  });

  assertNoAState(h);
  assert.equal(h.container.querySelector('.view-manager-link'), null);
  assert.equal(h.dom.window.localStorage.getItem('daex.issues.views.v2:user:u-b:workspace.views'), '[]');
  await h.act(async () => h.root.unmount());
});

// 保持类型引用，避免 view config 被优化成无类型字面量。
const _viewType: ViewConfig = DEFAULT_VIEW;
void _viewType;
