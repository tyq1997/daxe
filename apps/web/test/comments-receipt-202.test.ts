import { emitWeb } from './emit-web.ts';
/** TAN-11089 返修：经真实 createApiClient + createCommentsApi 验证 202 待确认语义。 */
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import test, { after } from 'node:test';
import { JSDOM } from 'jsdom';
import ts from 'typescript';

let outDirPromise: Promise<string> | null = null;
let compiledDir: string | null = null;
async function compileWeb(): Promise<string> {
  outDirPromise ??= (async () => {
    const outDir = mkdtempSync(join(process.cwd(), 'apps/web', '.tmp-comments-202-'));
    compiledDir = outDir;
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

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
}

/** 相对 URL 无法交给 new URL()，直接从查询串/请求体提取。 */
function extractKey(url: string, init?: RequestInit): string {
  if (init?.body) {
    return String((JSON.parse(String(init.body)) as Record<string, unknown>)['clientKey'] ?? '');
  }
  const match = url.match(/clientKey=([^&]+)/);
  return match ? decodeURIComponent(match[1]!) : '';
}

function comment(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: 'c1', issueId: 'issue-A', authorType: 'user', authorId: 'u-alice', authorName: 'Alice',
    body: '测试评论', parentId: null, editedAt: null,
    createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z',
    version: 1, mentions: [], ...overrides,
  };
}

async function modules() {
  const outDir = await compileWeb();
  const { createApiClient } = await import(pathToFileURL(join(outDir, 'lib/api.js')).href);
  const { createCommentsApi } = await import(pathToFileURL(join(outDir, 'features/comments/api.js')).href);
  return { createApiClient, createCommentsApi };
}

/** 让 POST 挂起直到 AbortController 触发，归一成真实客户端的 TIMEOUT。 */
function hangUntilAbort(signal: AbortSignal | null | undefined): Promise<Response> {
  return new Promise<Response>((_resolve, reject) => {
    if (signal?.aborted) {
      reject(new DOMException('Aborted', 'AbortError'));
      return;
    }
    signal?.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')), { once: true });
  });
}

test('真实客户端：POST 已写入响应丢失，回执先 202 后 200，只生成一条', async () => {
  const { createApiClient, createCommentsApi } = await modules();
  const stored: Array<Record<string, unknown>> = [];
  const calls: Array<{ method: string; key: string }> = [];
  let receiptQueries = 0;
  const fetchImpl = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const url = String(input);
    const method = init?.method ?? 'GET';
    const key = extractKey(url, init);
    calls.push({ method, key });
    if (method === 'POST' && url.endsWith('/comments')) {
      assert.equal(stored.length, 0, '同一 key 不应产生第二条评论');
      stored.push(comment({ id: 'c-written', body: '已写入' }));
      return hangUntilAbort(init?.signal ?? null);
    }
    assert.ok(url.includes('/comments/receipt'), `意外请求 ${url}`);
    receiptQueries += 1;
    return receiptQueries === 1 ? json({ pending: true }, 202) : json(stored[0], 200);
  };
  const client = createApiClient({ fetchImpl, timeoutMs: 20, retries: 0, onError: () => {} });
  const api = createCommentsApi(client);

  const first = await api.create('issue-A', '已写入', { clientKey: 'k-written' });
  assert.equal(first.status, 'pending', '202 回执不是成功');
  assert.equal(first.status === 'pending' ? first.clientKey : '', 'k-written', '保留原 key');
  assert.equal(calls.filter((call) => call.method === 'POST').length, 1, '首次只 POST 一次');

  const second = await api.retry!('issue-A', '已写入', { clientKey: 'k-written' });
  assert.equal(second.status, 'confirmed', '稍后回执 200 才算确认');
  assert.equal(second.status === 'confirmed' ? second.comment.id : '', 'c-written', '确认记录带 id');
  assert.equal(calls.filter((call) => call.method === 'POST').length, 1, '已写入后重试不再 POST');
  assert.deepEqual([...new Set(calls.map((call) => call.key))], ['k-written'], '全程沿用同一 clientKey');
  assert.equal(stored.length, 1, '服务端只生成一条');
});

test('真实客户端：POST 未写入且回执持续 202，仍可按同 key 重试', async () => {
  const { createApiClient, createCommentsApi } = await modules();
  let posts = 0;
  const keys: string[] = [];
  const fetchImpl = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const url = String(input);
    const method = init?.method ?? 'GET';
    const key = extractKey(url, init);
    keys.push(key);
    if (method === 'POST' && url.endsWith('/comments')) {
      posts += 1;
      if (posts === 1) return hangUntilAbort(init?.signal ?? null); // 请求未到达服务端
      return json(comment({ id: 'c-after-retry', body: '重试写入' }), 201);
    }
    assert.ok(url.includes('/comments/receipt'), `意外请求 ${url}`);
    return json({ pending: true }, 202); // 一直没有回执
  };
  const client = createApiClient({ fetchImpl, timeoutMs: 20, retries: 0, onError: () => {} });
  const api = createCommentsApi(client);

  const first = await api.create('issue-A', '重试写入', { clientKey: 'k-missing' });
  assert.equal(first.status, 'pending', '未写入时保持待确认');
  const second = await api.retry!('issue-A', '重试写入', { clientKey: 'k-missing' });
  assert.equal(second.status, 'confirmed', '同 key 重发后确认');
  assert.equal(second.status === 'confirmed' ? second.comment.id : '', 'c-after-retry');
  assert.equal(posts, 2, '未写入时允许重发一次');
  assert.deepEqual([...new Set(keys)], ['k-missing'], '查询与重发都沿用原 key');
});

function mountDom(): JSDOM {
  const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', {
    url: 'http://localhost/#/issues',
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

test('真实 UI：202 保留草稿与 key，刷新可重试，切换事项不受旧回执影响', async () => {
  await compileWeb();
  const dom = mountDom();
  const outDir = await compileWeb();
  const { window } = dom;
  const { createRoot } = await import('react-dom/client');
  const { createElement } = await import('react');
  const { CommentThread } = await import(pathToFileURL(join(outDir, 'features/comments/CommentThread.js')).href);

  let items: Array<Record<string, unknown>> = [];
  let resolvePending: ((value: unknown) => void) | null = null;
  let createdKey = '';
  const retryKeys: string[] = [];
  const api = {
    async list(issueId: string) { return items.filter((item) => item.issueId === issueId); },
    async status() { return false; },
    async create(issueId: string, body: string, options: Record<string, unknown>) {
      if (issueId === 'issue-A') {
        createdKey = String(options['clientKey']);
        return await new Promise((resolve) => { resolvePending = resolve; });
      }
      const created = comment({ id: 'c-b', issueId, body, authorId: 'u-alice' });
      items = [...items, created];
      return { status: 'confirmed', comment: created };
    },
    async retry(issueId: string, body: string, options: Record<string, unknown>) {
      retryKeys.push(String(options['clientKey']));
      const created = comment({ id: 'c-a', issueId, body, authorId: 'u-alice' });
      items = [...items, created];
      return { status: 'confirmed', comment: created };
    },
    async edit() { throw new Error('not used'); },
    async me() { return { id: 'u-alice' }; },
    async subscribe() { return { subscribed: true }; },
    async unsubscribe() {},
  };
  const composer = (container: HTMLElement) =>
    container.querySelector<HTMLTextAreaElement>('textarea[aria-label="写评论（支持 @提及）"]')!;

  let container = window.document.querySelector<HTMLElement>('#root')!;
  let root = createRoot(container);
  const render = (issueId: string) => root.render(createElement(CommentThread, { issueId, api }));
  render('issue-A');
  await until(() => Boolean(composer(container)));
  await wait(60); // 等 me() 落定，草稿键使用真实账号
  typeInto(window, composer(container), 'A的草稿');
  await wait(40);
  const keyA = 'u-alice|issue-A|root';
  assert.equal(window.localStorage.getItem(`daex.comment.draft.v1:${keyA}`), 'A的草稿');

  container.querySelector<HTMLButtonElement>('.comment-thread__composer button')!.click();
  await until(() => resolvePending !== null);

  // 提交还在等待时切到 B：A 的待确认结果稍后到达，不能清掉 B 的草稿。
  render('issue-B');
  await until(() => composer(container).getAttribute('aria-label')?.includes('写评论') === true);
  await wait(60);
  typeInto(window, composer(container), 'B的草稿');
  await wait(40);
  resolvePending!({ status: 'pending', clientKey: createdKey });
  await wait(60);
  assert.equal(composer(container).value, 'B的草稿', '旧回执不清新事项草稿');
  assert.equal(window.localStorage.getItem('daex.comment.draft.v1:u-alice|issue-B|root'), 'B的草稿');
  assert.equal(container.querySelector('[data-testid="comment-pending"]'), null, 'B 不显示 A 的待确认');

  // 回到 A：草稿与待确认提示一起恢复；刷新（卸载重建）后仍沿用同一 key。
  render('issue-A');
  await until(() => Boolean(container.querySelector('[data-testid="comment-pending"]')));
  assert.equal(composer(container).value, 'A的草稿', '待确认不清草稿');
  root.unmount();
  container = window.document.createElement('div');
  window.document.body.append(container);
  root = createRoot(container);
  render('issue-A');
  await until(() => Boolean(container.querySelector('[data-testid="comment-pending"]')));
  assert.equal(composer(container).value, 'A的草稿', '刷新后草稿仍在');

  container.querySelector<HTMLButtonElement>('[data-testid="comment-pending"] button')!.click();
  await until(() => retryKeys.length === 1);
  assert.ok(createdKey, '首次提交携带 clientKey');
  assert.deepEqual(retryKeys, [createdKey], '刷新后重试沿用原 clientKey');
  await until(() => container.querySelector('[data-testid="comment-pending"]') === null);
  assert.equal(composer(container).value, '', '确认后才清空 A 的草稿');
  assert.equal(window.localStorage.getItem(`daex.comment.draft.v1:${keyA}`), null);
  assert.equal(window.localStorage.getItem('daex.comment.draft.v1:u-alice|issue-B|root'), 'B的草稿', 'B 的草稿不受影响');

  render('issue-B');
  await until(() => composer(container).value === 'B的草稿');
  assert.equal(composer(container).value, 'B的草稿', 'B 草稿保持');
  root.unmount();
  dom.window.close();
});

/** 每个用例独立 DOM；编译产物复用，避免全局 window 争用。 */
async function mountThread(api: Record<string, unknown>) {
  const dom = mountDom();
  const outDir = await compileWeb();
  const { createRoot } = await import('react-dom/client');
  const { createElement } = await import('react');
  const { CommentThread } = await import(pathToFileURL(join(outDir, 'features/comments/CommentThread.js')).href);
  let container = dom.window.document.querySelector<HTMLElement>('#root')!;
  let root = createRoot(container);
  return {
    dom,
    render: (issueId: string) => root.render(createElement(CommentThread, { issueId, api })),
    composer: () => container.querySelector<HTMLTextAreaElement>('textarea[aria-label="写评论（支持 @提及）"]')!,
    replyComposer: () =>
      container.querySelector<HTMLTextAreaElement>('textarea[aria-label="回复评论（支持 @提及）"]')!,
    replyingHint: () => container.querySelector('.comment-thread__replying'),
    replyButton: (id: string) =>
      Array.from(container.querySelectorAll<HTMLButtonElement>(`[data-testid="comment-${id}"] button`))
        .find((button) => button.textContent === '回复')!,
    cancelReplyButton: () => container.querySelector<HTMLButtonElement>('.comment-thread__replying button')!,
    pendingHint: () => container.querySelector('[data-testid="comment-pending"]'),
    retryButton: () => container.querySelector<HTMLButtonElement>('[data-testid="comment-pending"] button')!,
    sendButton: () => container.querySelector<HTMLButtonElement>('.comment-thread__composer > button')!,
    remount(issueId: string) {
      root.unmount();
      container = dom.window.document.createElement('div');
      dom.window.document.body.append(container);
      root = createRoot(container);
      root.render(createElement(CommentThread, { issueId, api }));
    },
    close() {
      root.unmount();
      dom.window.close();
    },
  };
}

test('快照①：首发等待期间继续输入，回执确认不清新草稿', async (t) => {
  let items: Array<Record<string, unknown>> = [];
  let resolveFirst: ((value: unknown) => void) | null = null;
  const creates: Array<{ body: string; key: string }> = [];
  const retries: Array<{ body: string; key: string; parentId: unknown }> = [];
  const api = {
    async list(issueId: string) { return items.filter((item) => item.issueId === issueId); },
    async status() { return false; },
    async create(issueId: string, body: string, options: Record<string, unknown>) {
      creates.push({ body, key: String(options['clientKey']) });
      if (creates.length === 1) {
        return await new Promise((resolve) => { resolveFirst = resolve; });
      }
      const created = comment({ id: 'c-new', issueId, body });
      items = [...items, created];
      return { status: 'confirmed', comment: created };
    },
    async retry(issueId: string, body: string, options: Record<string, unknown>) {
      retries.push({ body, key: String(options['clientKey']), parentId: options['parentId'] });
      const created = comment({ id: 'c-original', issueId, body });
      items = [...items, created];
      return { status: 'confirmed', comment: created };
    },
    async edit() { throw new Error('not used'); },
    async me() { return { id: 'u-alice' }; },
    async subscribe() { return { subscribed: true }; },
    async unsubscribe() {},
  };
  const view = await mountThread(api);
  t.after(() => view.close());
  view.render('issue-A');
  await until(() => Boolean(view.composer()));
  await wait(60);
  typeInto(view.dom.window, view.composer(), 'A的草稿');
  await wait(40);
  view.sendButton().click();
  await until(() => resolveFirst !== null);
  typeInto(view.dom.window, view.composer(), '本次新草稿'); // 首发在途时继续编辑
  await wait(40);
  resolveFirst!({ status: 'pending', clientKey: creates[0]!.key });
  await until(() => Boolean(view.pendingHint()));
  assert.equal(view.composer().value, '本次新草稿', '202 后新输入不丢');
  await until(() => !view.retryButton().disabled);
  view.retryButton().click();
  await until(() => retries.length === 1);
  assert.equal(retries[0]!.body, 'A的草稿', '重试发送原快照正文');
  assert.equal(retries[0]!.key, creates[0]!.key, '重试沿用原 key');
  assert.equal(retries[0]!.parentId, null, '重试沿用原 parentId');
  await until(() => view.pendingHint() === null);
  assert.equal(view.composer().value, '本次新草稿', '回执确认后新草稿仍可恢复');
  assert.equal(view.dom.window.localStorage.getItem('daex.comment.draft.v1:u-alice|issue-A|root'), '本次新草稿');
  view.sendButton().click(); // 新正文作为新评论发送
  await until(() => creates.length === 2);
  assert.equal(creates[1]!.body, '本次新草稿');
  assert.notEqual(creates[1]!.key, creates[0]!.key, '新内容生成独立 key');
  await until(() => view.composer().value === '');
});

test('快照②：202 后刷新编辑再重试，原回执只清原提交', async (t) => {
  let items: Array<Record<string, unknown>> = [];
  let resolveFirst: ((value: unknown) => void) | null = null;
  const creates: Array<{ body: string; key: string }> = [];
  const retries: Array<{ body: string; key: string }> = [];
  const api = {
    async list(issueId: string) { return items.filter((item) => item.issueId === issueId); },
    async status() { return false; },
    async create(issueId: string, body: string, options: Record<string, unknown>) {
      creates.push({ body, key: String(options['clientKey']) });
      if (creates.length === 1) return await new Promise((resolve) => { resolveFirst = resolve; });
      const created = comment({ id: 'c-new', issueId, body });
      items = [...items, created];
      return { status: 'confirmed', comment: created };
    },
    async retry(issueId: string, body: string, options: Record<string, unknown>) {
      retries.push({ body, key: String(options['clientKey']) });
      // 服务端回执对应首次正文；即使编辑框已换新正文，也只确认原提交。
      const receipt = comment({ id: 'c-receipt', issueId, body });
      items = [...items, receipt];
      return { status: 'confirmed', comment: receipt };
    },
    async edit() { throw new Error('not used'); },
    async me() { return { id: 'u-alice' }; },
    async subscribe() { return { subscribed: true }; },
    async unsubscribe() {},
  };
  const view = await mountThread(api);
  t.after(() => view.close());
  view.render('issue-A');
  await until(() => Boolean(view.composer()));
  await wait(60);
  typeInto(view.dom.window, view.composer(), 'A的草稿');
  await wait(40);
  view.sendButton().click();
  await until(() => resolveFirst !== null);
  resolveFirst!({ status: 'pending', clientKey: creates[0]!.key });
  await until(() => Boolean(view.pendingHint()));

  view.remount('issue-A'); // 刷新
  await until(() => Boolean(view.composer()));
  await until(() => Boolean(view.pendingHint()));
  typeInto(view.dom.window, view.composer(), '本次新草稿');
  await wait(40);
  await until(() => !view.retryButton().disabled);
  view.retryButton().click();
  await until(() => retries.length === 1);
  assert.equal(retries[0]!.body, 'A的草稿', 'RETRY_BODY 为快照正文');
  assert.equal(retries[0]!.key, creates[0]!.key, 'RETRY_KEY 为原 key');
  assert.ok(items.some((item) => item['body'] === 'A的草稿'), '回执正文为首次正文');
  await until(() => view.pendingHint() === null);
  assert.equal(view.composer().value, '本次新草稿', 'EDITED_DRAFT_AFTER_RECEIPT 保留新草稿');
});

test('快照③：旧回执迟到不影响另一事项的在途提交与草稿', async (t) => {
  const items: Array<Record<string, unknown>> = [];
  const pending: Array<(value: unknown) => void> = [];
  const creates: Array<{ issueId: string; key: string }> = [];
  const api = {
    async list(issueId: string) { return items.filter((item) => item.issueId === issueId); },
    async status() { return false; },
    async create(issueId: string, body: string, options: Record<string, unknown>) {
      creates.push({ issueId, key: String(options['clientKey']) });
      return await new Promise((resolve) => { pending.push(resolve); });
    },
    async retry() { throw new Error('not used'); },
    async edit() { throw new Error('not used'); },
    async me() { return { id: 'u-alice' }; },
    async subscribe() { return { subscribed: true }; },
    async unsubscribe() {},
  };
  const view = await mountThread(api);
  t.after(() => view.close());
  view.render('issue-A');
  await until(() => Boolean(view.composer()));
  await wait(60);
  typeInto(view.dom.window, view.composer(), 'A的草稿');
  await wait(40);
  view.sendButton().click();
  await until(() => pending.length === 1);

  view.render('issue-B');
  await until(() => Boolean(view.composer()));
  await wait(60);
  typeInto(view.dom.window, view.composer(), 'B的草稿');
  await wait(40);
  view.sendButton().click();
  await until(() => pending.length === 2);

  // A 的迟到回执在 B 的在途提交期间到达：不能清 B 的草稿，也不能冒充 B 的待确认。
  pending[0]!({ status: 'confirmed', comment: comment({ id: 'c-a', issueId: 'issue-A', body: 'A的草稿' }) });
  await wait(60);
  assert.equal(view.composer().value, 'B的草稿', 'A 的迟到回执不清 B 的草稿');
  assert.equal(view.dom.window.localStorage.getItem('daex.comment.draft.v1:u-alice|issue-B|root'), 'B的草稿');
  assert.ok(view.pendingHint(), 'B 自己的在途提交仍显示待确认');

  pending[1]!({ status: 'confirmed', comment: comment({ id: 'c-b', issueId: 'issue-B', body: 'B的草稿' }) });
  await until(() => view.pendingHint() === null);
  assert.equal(view.composer().value, '', '只有当前事项自己的回执才清草稿');
  assert.notEqual(creates[0]!.key, creates[1]!.key, '不同事项的提交 key 互不复用');
});

test('快照④：相同正文连续重试不重复创建', async (t) => {
  let items: Array<Record<string, unknown>> = [];
  let resolveFirst: ((value: unknown) => void) | null = null;
  let releaseRetry: (() => void) | null = null;
  const creates: Array<{ body: string; key: string }> = [];
  const retries: Array<{ body: string; key: string }> = [];
  const api = {
    async list(issueId: string) { return items.filter((item) => item.issueId === issueId); },
    async status() { return false; },
    async create(issueId: string, body: string, options: Record<string, unknown>) {
      creates.push({ body, key: String(options['clientKey']) });
      return await new Promise((resolve) => { resolveFirst = resolve; });
    },
    async retry(issueId: string, body: string, options: Record<string, unknown>) {
      retries.push({ body, key: String(options['clientKey']) });
      await new Promise<void>((resolve) => { releaseRetry = resolve; });
      const created = comment({ id: 'c-once', issueId, body });
      items = [...items, created];
      return { status: 'confirmed', comment: created };
    },
    async edit() { throw new Error('not used'); },
    async me() { return { id: 'u-alice' }; },
    async subscribe() { return { subscribed: true }; },
    async unsubscribe() {},
  };
  const view = await mountThread(api);
  t.after(() => view.close());
  view.render('issue-A');
  await until(() => Boolean(view.composer()));
  await wait(60);
  typeInto(view.dom.window, view.composer(), 'A的草稿');
  await wait(40);
  view.sendButton().click();
  await until(() => resolveFirst !== null);
  resolveFirst!({ status: 'pending', clientKey: creates[0]!.key });
  await until(() => Boolean(view.pendingHint()));
  await until(() => !view.retryButton().disabled);
  view.retryButton().click(); // 正文未变
  // Ctrl+Enter 与按钮同一逻辑；被在途标记拦住，不能再发一笔。
  view.composer().dispatchEvent(new view.dom.window.KeyboardEvent('keydown', {
    key: 'Enter', ctrlKey: true, bubbles: true,
  }));
  await until(() => retries.length === 1);
  assert.equal(retries[0]!.body, 'A的草稿', '相同正文按快照重试');
  assert.equal(retries[0]!.key, creates[0]!.key, '相同正文沿用原 key');
  assert.ok(releaseRetry);
  releaseRetry!();
  await until(() => view.pendingHint() === null);
  assert.equal(items.length, 1, '相同正文重试只生成一条评论');
  assert.equal(view.composer().value, '', '确认后原草稿清空');
  await wait(60);
  assert.equal(retries.length, 1, '第二次点击与 Ctrl+Enter 未产生新请求');
  assert.equal(creates.length, 1, 'Ctrl+Enter 未把待确认重试变成新提交');
});

/** 同一事项内切换回复目标：旧回执只能结束仍属于原提交的回复。 */
function replyFixture() {
  const items: Array<Record<string, unknown>> = [
    comment({ id: 'ca', authorName: 'Alice', body: '根评论 A' }),
    comment({ id: 'cb', authorName: 'Bob', body: '根评论 B' }),
  ];
  let resolveA: ((value: unknown) => void) | null = null;
  const api = {
    async list(issueId: string) { return items.filter((item) => item.issueId === issueId); },
    async status() { return false; },
    async create(_issueId: string, _body: string, _options: Record<string, unknown>) {
      return await new Promise((resolve) => { resolveA = resolve; });
    },
    async retry() { throw new Error('not used'); },
    async edit() { throw new Error('not used'); },
    async me() { return { id: 'u-alice' }; },
    async subscribe() { return { subscribed: true }; },
    async unsubscribe() {},
  };
  return { items, api, resolve: (value: unknown) => resolveA!(value), waitRequest: () => until(() => resolveA !== null) };
}

test('目标快照①：同事项 A→B，A 的旧回执不关闭 B 的回复', async (t) => {
  const fixture = replyFixture();
  const view = await mountThread(fixture.api);
  t.after(() => view.close());
  view.render('issue-A');
  await until(() => Boolean(view.replyButton('ca')));
  await wait(60);

  view.replyButton('ca').click();
  await until(() => view.replyingHint()?.textContent?.includes('Alice') === true);
  typeInto(view.dom.window, view.replyComposer(), 'A的回复');
  await wait(40);
  view.sendButton().click();
  await fixture.waitRequest();

  view.replyButton('cb').click();
  await until(() => view.replyingHint()?.textContent?.includes('Bob') === true);
  typeInto(view.dom.window, view.replyComposer(), 'B的回复');
  await wait(40);
  const bBox = view.replyComposer();
  bBox.focus();
  assert.equal(view.dom.window.document.activeElement, bBox, 'B 的回复框已获得焦点');

  fixture.resolve({ status: 'confirmed', comment: comment({
    id: 'c-a-reply', issueId: 'issue-A', parentId: 'ca', body: 'A的回复',
  }) });
  await wait(80);
  assert.equal(view.replyComposer()?.value, 'B的回复', 'B 的正文保留');
  assert.match(view.replyingHint()?.textContent ?? '', /Bob/, '当前回复目标仍是 B');
  assert.equal(view.dom.window.document.activeElement, view.replyComposer(), 'B 的回复框焦点保留');
  assert.equal(view.dom.window.localStorage.getItem('daex.comment.draft.v1:u-alice|issue-A|cb'), 'B的回复');
  assert.equal(view.dom.window.localStorage.getItem('daex.comment.draft.v1:u-alice|issue-A|ca'), null, 'A 的已确认草稿被清');
});

test('目标快照②：同事项 A→顶级，A 的旧回执不关闭顶级输入', async (t) => {
  const fixture = replyFixture();
  const view = await mountThread(fixture.api);
  t.after(() => view.close());
  view.render('issue-A');
  await until(() => Boolean(view.replyButton('ca')));
  await wait(60);

  view.replyButton('ca').click();
  await until(() => view.replyingHint()?.textContent?.includes('Alice') === true);
  typeInto(view.dom.window, view.replyComposer(), 'A的回复');
  await wait(40);
  view.sendButton().click();
  await fixture.waitRequest();

  view.cancelReplyButton().click();
  await until(() => view.replyingHint() === null && Boolean(view.dom.window.document
    .querySelector<HTMLTextAreaElement>('textarea[aria-label="写评论（支持 @提及）"]')));
  typeInto(view.dom.window, view.composer(), '新的顶级草稿');
  await wait(40);
  view.composer().focus();
  assert.equal(view.dom.window.document.activeElement, view.composer());

  fixture.resolve({ status: 'confirmed', comment: comment({
    id: 'c-a-reply', issueId: 'issue-A', parentId: 'ca', body: 'A的回复',
  }) });
  await wait(80);
  assert.equal(view.replyingHint(), null, '界面仍停留在顶级评论输入');
  assert.equal(view.composer().value, '新的顶级草稿', '顶级新正文保留');
  assert.equal(view.dom.window.document.activeElement, view.composer(), '顶级输入框焦点保留');
  assert.equal(view.dom.window.localStorage.getItem('daex.comment.draft.v1:u-alice|issue-A|root'), '新的顶级草稿');
});

test('目标快照③：同一 A 有新草稿时，A 的旧回执不关闭回复框', async (t) => {
  const fixture = replyFixture();
  const view = await mountThread(fixture.api);
  t.after(() => view.close());
  view.render('issue-A');
  await until(() => Boolean(view.replyButton('ca')));
  await wait(60);

  view.replyButton('ca').click();
  await until(() => view.replyingHint()?.textContent?.includes('Alice') === true);
  typeInto(view.dom.window, view.replyComposer(), 'A的回复');
  await wait(40);
  view.sendButton().click();
  await fixture.waitRequest();

  typeInto(view.dom.window, view.replyComposer(), 'A的新草稿');
  await wait(40);
  view.replyComposer().focus();

  fixture.resolve({ status: 'confirmed', comment: comment({
    id: 'c-a-reply', issueId: 'issue-A', parentId: 'ca', body: 'A的回复',
  }) });
  await wait(80);
  assert.match(view.replyingHint()?.textContent ?? '', /Alice/, '仍回复 A');
  assert.equal(view.replyComposer().value, 'A的新草稿', '同 A 的新草稿保留');
  assert.equal(view.dom.window.document.activeElement, view.replyComposer(), '回复框焦点保留');
  assert.equal(view.dom.window.localStorage.getItem('daex.comment.draft.v1:u-alice|issue-A|ca'), 'A的新草稿');
});
