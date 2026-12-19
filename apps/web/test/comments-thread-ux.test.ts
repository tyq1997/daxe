import { emitWeb } from './emit-web.ts';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import test, { after, type TestContext } from 'node:test';
import { JSDOM } from 'jsdom';
import ts from 'typescript';
import { ACCESS_TOKEN_KEY, AUTH_CHANGED_EVENT } from '../src/features/auth/session.ts';

let outDirPromise: Promise<string> | null = null;
let compiledDir: string | null = null;
async function compileWeb(): Promise<string> {
  outDirPromise ??= (async () => {
    const outDir = mkdtempSync(join(process.cwd(), 'apps/web', '.tmp-comments-ux-'));
    const configPath = join(process.cwd(), 'apps/web/tsconfig.json');
    const configFile = ts.readConfigFile(configPath, ts.sys.readFile);
    const parsed = ts.parseJsonConfigFileContent(configFile.config, ts.sys, join(process.cwd(), 'apps/web'));
    emitWeb(parsed, outDir);
    return outDir;
  })();
  return outDirPromise;
}

after(() => {
  if (compiledDir) rmSync(compiledDir, { recursive: true, force: true });
});

const wait = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

async function until(predicate: () => boolean, timeoutMs = 3000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error('等待界面更新超时');
    await wait(10);
  }
}

function mountDom(): JSDOM {
  const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', {
    url: 'http://localhost/#/issue/issue-1',
    pretendToBeVisual: true,
  });
  const { window } = dom;
  globalThis.window = window as unknown as Window & typeof globalThis;
  globalThis.document = window.document as unknown as Document;
  globalThis.HTMLElement = window.HTMLElement as unknown as typeof HTMLElement;
  globalThis.Event = window.Event as unknown as typeof Event;
  globalThis.KeyboardEvent = window.KeyboardEvent as unknown as typeof KeyboardEvent;
  globalThis.Node = window.Node as unknown as typeof Node;
  globalThis.localStorage = window.localStorage as unknown as Storage;
  globalThis.IS_REACT_ACT_ENVIRONMENT = false;
  return dom;
}

function typeInto(window: Window, element: HTMLTextAreaElement, value: string): void {
  Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, 'value')!.set!.call(element, value);
  element.dispatchEvent(new window.Event('input', { bubbles: true }));
}

function comment(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: 'c1', issueId: 'issue-A', authorType: 'user', authorId: 'u-bob', authorName: 'Bob',
    body: '根评论 @alice', parentId: null, editedAt: null,
    createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z',
    version: 1, mentions: [], ...overrides,
  };
}

async function mountIdentityThread(t: TestContext) {
  const outDir = await compileWeb();
  compiledDir = outDir;
  const dom = mountDom();
  const { window } = dom;
  const { createRoot } = await import('react-dom/client');
  const { act, createElement } = await import('react');
  const { CommentThread } = await import(pathToFileURL(join(outDir, 'features/comments/CommentThread.js')).href);
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  const container = window.document.querySelector<HTMLElement>('#root')!;
  const root = createRoot(container);
  t.after(() => {
    act(() => root.unmount());
    globalThis.IS_REACT_ACT_ENVIRONMENT = false;
    window.close();
  });
  return {
    window,
    act,
    container,
    composer: () => container.querySelector<HTMLTextAreaElement>('.comment-thread__composer textarea')!,
    send: () => container.querySelector<HTMLButtonElement>('.comment-thread__composer > button')!,
    render: (api: Record<string, unknown>, key?: string) =>
      act(async () => root.render(createElement(CommentThread, { issueId: 'issue-A', api, key }))),
  };
}

const rootDraftKey = (account: string): string => `daex.comment.draft.v1:${account}|issue-A|root`;

test('TAN-11105：先确认评论账号，再接受并提交草稿', async (t) => {
  const { window, act, container, composer, send, render } = await mountIdentityThread(t);
  const me = Promise.withResolvers<{ id: string } | null>();
  const creates: Array<{ body: string; parentId: string | null; clientKey: string }> = [];
  const items = [comment()];
  const api = {
    me: () => me.promise,
    async list() { return [...items]; },
    async status() { return false; },
    async create(issueId: string, body: string, options: { parentId: string | null; clientKey: string }) {
      creates.push({ body, ...options });
      const saved = comment({ id: 'sent-comment', issueId, body, authorId: 'u-alice' });
      items.push(saved);
      return { status: 'confirmed', comment: saved };
    },
  };
  const firstInput = '身份返回前的第一笔输入';
  await render(api);
  assert.ok(container.querySelector('[data-testid="comment-c1"]'), '等待身份时仍能阅读评论');

  const loading = container.querySelector('[role="status"]')?.textContent ?? '';
  const disabled = composer().disabled;
  // jsdom 的脚本赋值能绕过 disabled，这里按用户能否输入来模拟实际操作。
  if (!disabled) await act(async () => typeInto(window, composer(), firstInput));
  const before = {
    loading,
    disabled,
    input: composer().value,
    sendDisabled: send().disabled,
    anonymousDraft: localStorage.getItem(rootDraftKey('anonymous')),
  };
  await act(async () => me.resolve({ id: 'u-alice' }));
  const after = { input: composer().value, disabled: composer().disabled, sendDisabled: send().disabled };
  t.diagnostic(JSON.stringify({ before, after }));
  assert.deepEqual(before, {
    loading: '正在加载评论账号…', disabled: true, input: '', sendDisabled: true, anonymousDraft: null,
  });
  assert.deepEqual(after, { input: '', disabled: false, sendDisabled: true });

  const message = '身份确认后的评论';
  await act(async () => typeInto(window, composer(), message));
  assert.equal(localStorage.getItem(rootDraftKey('u-alice')), message);
  assert.equal(send().disabled, false);
  await act(async () => send().click());
  assert.equal(creates.length, 1);
  assert.equal(creates[0]?.body, message);
  assert.equal(creates[0]?.parentId, null);
  assert.ok(creates[0]?.clientKey);
  assert.ok(container.querySelector('[data-testid="comment-sent-comment"]')?.textContent?.includes(message));
  assert.equal(composer().value, '');
  assert.equal(localStorage.getItem(rootDraftKey('u-alice')), null);
});

test('TAN-11105：刷新恢复本账号草稿，切换会话时忽略过期的身份结果', async (t) => {
  const { window, act, container, composer, render } = await mountIdentityThread(t);
  let me = Promise.withResolvers<{ id: string }>();
  const api = { me: () => me.promise, async list() { return [comment()]; }, async status() { return false; } };
  const useSession = async (name: string): Promise<void> => {
    localStorage.setItem(ACCESS_TOKEN_KEY, name);
    await act(async () => window.dispatchEvent(new window.Event(AUTH_CHANGED_EVENT)));
  };
  localStorage.setItem(rootDraftKey('anonymous'), '旧本地草稿');
  localStorage.setItem(rootDraftKey('u-bob'), 'Bob 的草稿');
  await useSession('fixture-alice');
  await render(api);
  await act(async () => me.resolve({ id: 'u-alice' }));
  await act(async () => typeInto(window, composer(), 'Alice 的草稿'));

  me = Promise.withResolvers<{ id: string }>();
  await render(api, 'refresh');
  assert.equal(composer().disabled, true);
  assert.equal(composer().value, '');
  await act(async () => me.resolve({ id: 'u-alice' }));
  assert.equal(composer().value, 'Alice 的草稿');

  const stale = Promise.withResolvers<{ id: string }>();
  me = stale;
  await useSession('fixture-intermediate');
  assert.equal(composer().disabled, true);
  assert.equal(composer().value, '');
  me = Promise.withResolvers<{ id: string }>();
  await useSession('fixture-bob');
  await act(async () => stale.resolve({ id: 'u-alice' }));
  assert.equal(composer().disabled, true);
  assert.equal(composer().value, '');
  assert.ok(container.querySelector('[data-testid="comment-c1"]'), '切换期间仍可阅读当前会话的评论');
  await act(async () => me.resolve({ id: 'u-bob' }));
  assert.equal(composer().disabled, false);
  assert.equal(composer().value, 'Bob 的草稿');
  assert.equal(localStorage.getItem(rootDraftKey('u-alice')), 'Alice 的草稿');
  assert.equal(localStorage.getItem(rootDraftKey('anonymous')), '旧本地草稿');
});

test('TAN-11105：仅本地模式沿用匿名草稿，身份读取失败仍可读评论', async (t) => {
  const { window, act, container, composer, send, render } = await mountIdentityThread(t);
  const localComment = comment({ authorId: 'local-user' });
  const api = { async list() { return [localComment]; }, async status() { return false; } };
  const actions = () => Array.from(container.querySelectorAll<HTMLButtonElement>('[data-testid="comment-c1"] button'));
  localStorage.setItem(rootDraftKey('anonymous'), '本地草稿');

  await render(api);
  assert.equal(composer().value, '本地草稿', '旧客户端无 me 时维持本地输入');
  assert.equal(composer().disabled, false);
  assert.equal(send().disabled, false);

  await render({ ...api, async me() { return null; } });
  assert.equal(composer().value, '本地草稿');
  assert.equal(composer().disabled, false);
  assert.ok(actions().some((button) => button.textContent === '编辑'));

  const failed = Promise.withResolvers<null>();
  await render({ ...api, me: () => failed.promise });
  await act(async () => failed.reject(new Error('me unavailable')));
  assert.equal(container.querySelector('[role="alert"]')?.textContent, '无法确认评论账号，请刷新后重试');
  assert.ok(container.querySelector('[data-testid="comment-c1"]'));
  assert.equal(composer().disabled, true);
  assert.equal(composer().value, '');
  assert.equal(send().disabled, true);
  assert.ok(actions().every((button) => button.textContent === '回复' && button.disabled));

  localStorage.setItem(ACCESS_TOKEN_KEY, 'fixture-expired');
  await act(async () => window.dispatchEvent(new window.Event(AUTH_CHANGED_EVENT)));
  await render({ ...api, async me() { return null; } });
  assert.ok(container.querySelector('[role="alert"]'));
  assert.equal(composer().disabled, true, '登录会话未能确认身份时保持只读');
  assert.equal(localStorage.getItem(rootDraftKey('anonymous')), '本地草稿');
});

test('UX03 DOM：作者名/时间、单层回复、编辑权限、草稿隔离与 Ctrl+Enter', async () => {
  const outDir = await compileWeb();
  compiledDir = outDir;
  const dom = mountDom();
  const { window } = dom;
  const { createRoot } = await import('react-dom/client');
  const { createElement } = await import('react');
  const { CommentThread } = await import(pathToFileURL(join(outDir, 'features/comments/CommentThread.js')).href);

  let items: Array<Record<string, unknown>> = [
    comment(),
    comment({ id: 'c2', authorId: 'u-alice', authorName: 'Alice', body: '已回复 @Bob', parentId: 'c1', mentions: ['u-bob'] }),
  ];
  let meId = 'u-alice';
  const createCalls: Array<{ issueId: string; body: string; options: Record<string, unknown> }> = [];
  let failNext = false;
  const api = {
    async list(issueId: string) { return items.filter((item) => item.issueId === issueId); },
    async status() { return false; },
    async create(issueId: string, body: string, options: Record<string, unknown>) {
      createCalls.push({ issueId, body, options });
      if (failNext) { failNext = false; throw new Error('网络中断'); }
      const created = comment({
        id: `c${items.length + 1}`, issueId, authorId: meId, authorName: 'Alice',
        body, parentId: options['parentId'] ?? null,
      });
      items = [...items, created];
      return { status: 'confirmed', comment: created };
    },
    async edit(id: string, body: string) {
      items = items.map((item) => item.id === id ? { ...item, body, editedAt: '2026-01-01T00:01:00.000Z' } : item);
      return items.find((item) => item.id === id);
    },
    async me() { return { id: meId }; },
    async subscribe() { return { subscribed: true }; },
    async unsubscribe() {},
  };

  const container = window.document.querySelector<HTMLElement>('#root')!;
  const root = createRoot(container);
  const render = (issueId: string) =>
    root.render(createElement(CommentThread, { issueId, api: { ...api, me: async () => ({ id: meId }) } }));
  render('issue-A');
  await until(() => Boolean(container.querySelector('[data-testid="comment-c1"]')));

  const rootArticle = container.querySelector<HTMLElement>('[data-testid="comment-c1"]')!;
  assert.match(rootArticle.querySelector('strong')!.textContent ?? '', /Bob/, '显示作者名而非 authorId');
  assert.ok(rootArticle.querySelector('time'), '显示时间');
  assert.equal(rootArticle.querySelectorAll('button').length, 1, '他人评论没有编辑入口');
  assert.ok(container.querySelector('mark.mention'), '@提及仍高亮');

  const toggle = container.querySelector<HTMLButtonElement>('[data-testid="replies-c1"]')!;
  assert.equal(toggle.getAttribute('aria-expanded'), 'false', '回复默认折叠');
  toggle.click();
  await until(() => Boolean(container.querySelector('[data-testid="comment-c2"]')));
  assert.ok(container.querySelector('[data-testid="comment-c2"]'), '展开后可见带 parentId 的回复');
  assert.match(container.querySelector('[data-testid="comment-c2"]')!.textContent ?? '', /已回复/);

  // 草稿按账号 + 事项 + 回复目标隔离：A→B→A 与原账号可恢复，换账号不可见。
  const composer = () => container.querySelector<HTMLTextAreaElement>('textarea[aria-label="写评论（支持 @提及）"], textarea[aria-label="回复评论（支持 @提及）"]')!;
  typeInto(window, composer(), '事项A草稿');
  await wait(40);
  render('issue-B');
  await until(() => composer().value === '');
  assert.equal(composer().value, '', '切到 B 不带 A 的草稿');
  typeInto(window, composer(), '事项B草稿');
  await wait(40);
  render('issue-A');
  await until(() => composer().value === '事项A草稿');
  assert.equal(composer().value, '事项A草稿', '回到 A 恢复草稿');
  meId = 'u-bob';
  render('issue-A');
  await until(() => composer().value === '');
  assert.equal(composer().value, '', '换账号看不到对方草稿');
  meId = 'u-alice';
  render('issue-A');
  await until(() => composer().value === '事项A草稿');

  // Ctrl/⌘+Enter 提交带 parentId 的回复，发送期间禁止重复发送。
  Array.from(container.querySelectorAll<HTMLButtonElement>('[data-testid="comment-c1"] button'))
    .find((button) => button.textContent === '回复')!.click();
  await until(() => (composer().getAttribute('aria-label') ?? '').includes('回复评论'));
  const replyBox = composer();
  assert.match(replyBox.getAttribute('aria-label') ?? '', /回复评论/);
  typeInto(window, replyBox, '中文输入法后的回复');
  await wait(40);
  replyBox.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Enter', ctrlKey: true, bubbles: true }));
  await until(() => createCalls.length === 1);
  assert.equal(createCalls.length, 1, 'Ctrl+Enter 只提交一次');
  assert.equal(createCalls[0]?.options['parentId'], 'c1', '回复带 parentId');
  assert.ok(createCalls[0]?.options['clientKey'], '提交携带幂等 key');
  await until(() => (composer().getAttribute('aria-label') ?? '').includes('写评论'));
  assert.equal(composer().value, '事项A草稿', '回复成功只清该目标草稿，根草稿保留');
  typeInto(window, composer(), '');
  await wait(40);

  // 失败保留草稿，重试不丢输入。
  typeInto(window, composer(), '失败也要保留');
  await wait(40);
  failNext = true;
  container.querySelector<HTMLButtonElement>('.comment-thread__composer button')!.click();
  await until(() => (container.textContent ?? '').includes('网络中断'));
  assert.equal(composer().value, '失败也要保留', '失败不清草稿');
  assert.match(container.textContent ?? '', /网络中断/);

  // 作者本人可编辑，编辑后从服务端回读显示已编辑。
  const repliesToggle = container.querySelector<HTMLButtonElement>('[data-testid="replies-c1"]')!;
  if (repliesToggle.getAttribute('aria-expanded') === 'false') repliesToggle.click();
  await until(() => Boolean(container.querySelector('[data-testid="comment-c2"]')));
  const editButton = Array.from(container.querySelectorAll<HTMLButtonElement>('button'))
    .find((button) => button.textContent === '编辑')!;
  assert.ok(editButton, '作者可见编辑入口');
  editButton.click();
  await until(() => Boolean(container.querySelector('textarea[aria-label="编辑评论"]')));
  const editBox = container.querySelector<HTMLTextAreaElement>('textarea[aria-label="编辑评论"]')!;
  typeInto(window, editBox, '本人改过的回复');
  await wait(40);
  Array.from(container.querySelectorAll<HTMLButtonElement>('button'))
    .find((button) => button.textContent === '保存')!.click();
  await until(() => (container.textContent ?? '').includes('已编辑'));
  assert.match(container.textContent ?? '', /已编辑/);
  root.unmount();
  dom.window.close();
});

test('UX03 API：超时先查回执，命中后不再重复 POST', async () => {
  const outDir = await compileWeb();
  const { createCommentsApi } = await import(pathToFileURL(join(outDir, 'features/comments/api.js')).href);
  const { ApiError } = await import(pathToFileURL(join(outDir, 'lib/api.js')).href);
  const receipt = {
    id: 'c-receipt', issueId: 'issue-A', authorType: 'user', authorId: 'u-bob', body: '已经写入',
    parentId: null, editedAt: null, createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z', version: 1, mentions: [],
  };
  const calls: string[] = [];
  const client = {
    async request<T>(path: string, options: { method?: string } = {}): Promise<T> {
      calls.push(`${options.method ?? 'GET'} ${path}`);
      if (path.endsWith('/comments') && options.method === 'POST') {
        throw new ApiError({ status: 0, code: 'TIMEOUT', message: '请求超时', retryable: true });
      }
      return receipt as T;
    },
    async get<T>(path: string, options: { query?: Record<string, string> } = {}): Promise<T> {
      const query = options.query ? `?${new URLSearchParams(options.query).toString()}` : '';
      calls.push(`GET ${path}${query}`);
      return receipt as T;
    },
    post<T>(path: string, body?: unknown): Promise<T> { return this.request<T>(path, { method: 'POST', body }); },
    patch<T>(path: string, body?: unknown): Promise<T> { return this.request<T>(path, { method: 'PATCH', body }); },
    put<T>(path: string, body?: unknown): Promise<T> { return this.request<T>(path, { method: 'PUT', body }); },
    delete<T>(path: string): Promise<T> { return this.request<T>(path, { method: 'DELETE' }); },
  };
  const api = createCommentsApi(client);
  const result = await api.create('issue-A', '已经写入', { clientKey: 'timeout-key' });
  assert.equal(result.status, 'confirmed', '超时后从回执确认已保存');
  assert.equal(result.status === 'confirmed' ? result.comment.id : '', 'c-receipt', '回执带原评论 id');
  assert.equal(calls.filter((call) => call.startsWith('POST')).length, 1, '查到回执后不再重发');
  assert.ok(calls.some((call) => call.includes('/comments/receipt?clientKey=timeout-key')), '查询过回执');
});
