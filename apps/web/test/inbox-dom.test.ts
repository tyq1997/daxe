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
    const outDir = mkdtempSync(join(process.cwd(), 'apps/web', '.tmp-inbox-'));
    const configPath = join(process.cwd(), 'apps/web/tsconfig.json');
    const configFile = ts.readConfigFile(configPath, ts.sys.readFile);
    const parsed = ts.parseJsonConfigFileContent(configFile.config, ts.sys, join(process.cwd(), 'apps/web'));
    emitWeb(parsed, outDir);
    return outDir;
  })();
  return outDirPromise;
}

test('DOM Inbox：@ 未读 → 标记已读后刷新消失（act 刷新 effect）', async (t) => {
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
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;

  const { createRoot } = await import('react-dom/client');
  const { act } = await import('react-dom/test-utils');
  const { createElement } = await import('react');
  const { InboxList } = await import(pathToFileURL(join(outDir, 'features/inbox/InboxList.js')).href);

  let items = [
    {
      id: 'i1',
      userId: 'u-alice',
      teamId: 'team-1',
      issueId: 'issue-1',
      commentId: 'c1',
      kind: 'mention',
      unread: 1,
      createdAt: '2026-01-01T00:00:00.000Z',
      readAt: null,
    },
  ];
  const api = {
    async list() {
      return items;
    },
    async markRead(id: string) {
      items = items.map((item) => (item.id === id ? { ...item, unread: 0, readAt: '2026-01-01T00:01:00.000Z' } : item));
    },
    async markAllRead() {
      items = items.map((item) => ({ ...item, unread: 0 }));
    },
  };

  const container = window.document.querySelector<HTMLElement>('#root')!;
  const root = createRoot(container);
  await act(async () => {
    root.render(createElement(InboxList, { api }));
  });
  assert.match(container.textContent ?? '', /1 未读/);
  assert.ok(container.querySelector('[data-testid="inbox-item-i1"]'), '未读项应渲染');
  assert.match(container.textContent ?? '', /@ 提及/);

  const button = container.querySelector<HTMLButtonElement>('[data-testid="inbox-item-i1"] button')!;
  await act(async () => {
    button.dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
  });
  assert.doesNotMatch(container.textContent ?? '', /1 未读/, '已读后不再显示未读 1');
  assert.match(container.textContent ?? '', /已读/);
  root.unmount();
});