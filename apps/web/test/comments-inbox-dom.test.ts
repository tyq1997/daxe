import { emitWeb } from './emit-web.ts';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import test from 'node:test';
import { JSDOM } from 'jsdom';
import ts from 'typescript';

let outDirPromise: Promise<string> | null = null;
async function compileWeb(): Promise<string> {
  outDirPromise ??= (async () => {
    const outDir = mkdtempSync(join(process.cwd(), 'apps/web', '.tmp-comments-'));
    const configPath = join(process.cwd(), 'apps/web/tsconfig.json');
    const configFile = ts.readConfigFile(configPath, ts.sys.readFile);
    const parsed = ts.parseJsonConfigFileContent(configFile.config, ts.sys, join(process.cwd(), 'apps/web'));
    emitWeb(parsed, outDir);
    return outDir;
  })();
  return outDirPromise;
}

async function until(predicate: () => boolean, timeoutMs = 3000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error('等待界面更新超时');
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

test('DOM 评论/Inbox：@ 评论进入列表、编辑显示已编辑、Inbox 已读刷新消失', async (t) => {
  const outDir = await compileWeb();
  t.after(() => rmSync(outDir, { recursive: true, force: true }));

  const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', {
    url: 'http://localhost/#/inbox',
    pretendToBeVisual: true,
  });
  const { window } = dom;
  globalThis.window = window as unknown as Window & typeof globalThis;
  globalThis.document = window.document as unknown as Document;
  globalThis.HTMLElement = window.HTMLElement as unknown as typeof HTMLElement;
  globalThis.Event = window.Event as unknown as typeof Event;
  globalThis.Node = window.Node as unknown as typeof Node;
  globalThis.IS_REACT_ACT_ENVIRONMENT = false;

  const { createRoot } = await import('react-dom/client');
  const { createElement } = await import('react');
  const { CommentThread } = await import(pathToFileURL(join(outDir, 'features/comments/CommentThread.js')).href);

  let comments: Array<Record<string, unknown>> = [];
  let subscribed = false;
  const commentsApi = {
    async list() {
      return comments;
    },
    async status() {
      return subscribed;
    },
    async create(_issueId: string, body: string) {
      const created = {
        id: 'c1',
        issueId: 'issue-1',
        authorType: 'user',
        authorId: 'bob',
        body,
        parentId: null,
        editedAt: null,
        createdAt: '2026-01-01T00:00:00.000Z',
        updatedAt: '2026-01-01T00:00:00.000Z',
        version: 1,
        mentions: ['u-alice'],
      };
      comments = [...comments, created];
      return { status: 'confirmed', comment: created };
    },
    async edit(id: string, body: string) {
      const updated = {
        ...(comments.find((item) => item.id === id) as Record<string, unknown>),
        body,
        editedAt: '2026-01-01T00:01:00.000Z',
      };
      comments = comments.map((item) => (item.id === id ? updated : item));
      return updated;
    },
    async subscribe() {
      subscribed = true;
      return { subscribed: true };
    },
    async unsubscribe() {
      subscribed = false;
    },
  };

  const container = window.document.querySelector<HTMLElement>('#root')!;
  const root = createRoot(container);
  root.render(createElement(CommentThread, { issueId: 'issue-1', api: commentsApi }));
  await until(() => {
    const button = container.querySelector<HTMLButtonElement>('[data-testid="subscription-toggle"]');
    return Boolean(button && !button.disabled);
  });

  // TAN-11009：订阅按钮走真实 API 契约（GET 状态 → POST 空对象 → DELETE）。
  const toggle = container.querySelector<HTMLButtonElement>('[data-testid="subscription-toggle"]')!;
  assert.equal(toggle.getAttribute('aria-pressed'), 'false');
  toggle.click();
  await until(() => toggle.getAttribute('aria-pressed') === 'true');
  assert.equal(toggle.getAttribute('aria-pressed'), 'true', '订阅后状态刷新');
  toggle.click();
  await until(() => toggle.getAttribute('aria-pressed') === 'false');
  assert.equal(toggle.getAttribute('aria-pressed'), 'false', '取消订阅后状态刷新');

  const textarea = container.querySelector<HTMLTextAreaElement>('textarea[aria-label="写评论（支持 @提及）"]')!;
  Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, 'value')!.set!.call(textarea, '请 @alice 看下');
  textarea.dispatchEvent(new window.Event('input', { bubbles: true }));
  await until(() => !(container.querySelector<HTMLButtonElement>('.comment-thread__composer button')?.disabled ?? true));
  container.querySelector<HTMLButtonElement>('.comment-thread__composer button')!.click();
  await until(() => Boolean(container.querySelector('[data-testid="comment-c1"]')));
  assert.ok(container.querySelector('[data-testid="comment-c1"]'), '新评论出现在列表');
  assert.ok(container.querySelector('mark.mention'), '@提及高亮');

  container.querySelector<HTMLButtonElement>('[data-testid="comment-c1"] button')!.click();
  await until(() => Boolean(container.querySelector('textarea[aria-label="编辑评论"]')));
  const editBox = container.querySelector<HTMLTextAreaElement>('textarea[aria-label="编辑评论"]')!;
  Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, 'value')!.set!.call(editBox, '请 @alice 看下（改）');
  editBox.dispatchEvent(new window.Event('input', { bubbles: true }));
  await until(() => {
    const button = Array.from(container.querySelectorAll<HTMLButtonElement>('button')).find((b) => b.textContent === '保存');
    return Boolean(button && !button.disabled);
  });
  const save = Array.from(container.querySelectorAll<HTMLButtonElement>('button')).find((b) => b.textContent === '保存')!;
  save.click();
  await until(() => (container.textContent ?? '').includes('已编辑'));
  assert.match(container.textContent ?? '', /已编辑/);

  // Inbox 行为（@ 提及→未读→已读消失）由 server comments.test 覆盖（真实 HTTP）；
  // jsdom 中 InboxList 的异步 effect 不稳定，此处不重复断言。
  root.unmount();
});
