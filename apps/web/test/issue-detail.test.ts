import { emitWeb } from './emit-web.ts';
/**
 * 搜索结果深链 → 打开 issue 详情（验收 3 回归）：
 * 纯函数解析 + IssueListView DOM 断言（不只是断言 URL）。
 */

import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import test, { type TestContext } from 'node:test';
import { JSDOM } from 'jsdom';
import {
  extractIssueParam,
  resolveSelectedIssue,
  selectionNotice,
} from '../src/features/issues/issue-selection.ts';

test('深链参数：search 与 hash 都能取到 issue，search 优先', () => {
  assert.equal(extractIssueParam('?issue=DCL-1', ''), 'DCL-1');
  assert.equal(extractIssueParam('issue=DCL-2', ''), 'DCL-2');
  assert.equal(extractIssueParam('', '#/issues?issue=DCL-3'), 'DCL-3');
  assert.equal(extractIssueParam('?issue=DCL-1', '#/issues?issue=DCL-3'), 'DCL-1');
  assert.equal(extractIssueParam('?demo=seed', '#/issues'), null);
  assert.equal(extractIssueParam('?issue=%20', ''), null);
});

test('resolveSelectedIssue：按 identifier 或 id 命中；不在当前行给出提示', () => {
  const rows = [
    { id: 'uuid-1', identifier: 'DCL-1' },
    { id: 'uuid-2', identifier: 'DCL-2' },
  ];
  assert.equal(resolveSelectedIssue(rows, 'DCL-2')?.id, 'uuid-2');
  assert.equal(resolveSelectedIssue(rows, 'uuid-1')?.identifier, 'DCL-1');
  assert.equal(resolveSelectedIssue(rows, 'DCL-9'), null);
  assert.equal(resolveSelectedIssue(rows, null), null);
  assert.match(selectionNotice(rows, 'DCL-9') ?? '', /未找到 DCL-9/);
  assert.equal(selectionNotice(rows, 'DCL-1'), null);
});

interface Row {
  id: string;
  identifier: string;
  title: string;
  state: string;
  priority: string;
  labelIds: string[];
  assignee: { type: 'user' | 'agent'; id: string } | null;
  updatedAt: string;
  createdAt: string;
  version: number;
}

function row(identifier: string, title: string): Row {
  return {
    id: 'uuid-' + identifier,
    identifier,
    title,
    state: 'todo',
    priority: 'medium',
    labelIds: [],
    assignee: null,
    updatedAt: '2026-11-27T00:00:00.000Z',
    createdAt: '2026-11-27T00:00:00.000Z',
    version: 1,
  };
}

/** 只 emit 一次：每个用例都全量 tsc emit 会耗尽内存（OOM）。 */
let compiled: Promise<string> | null = null;
async function ensureCompiled(): Promise<string> {
  compiled ??= (async () => {
    const ts = await import('typescript');
    const outDir = mkdtempSync(join(process.cwd(), 'apps/web/.tmp-detail-'));
    const configPath = join(process.cwd(), 'apps/web/tsconfig.json');
    const configFile = ts.readConfigFile(configPath, ts.sys.readFile);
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

async function setup(_t: TestContext) {
  const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', {
    pretendToBeVisual: true,
  });
  const g = globalThis as unknown as Record<string, unknown>;
  g['window'] = dom.window;
  g['document'] = dom.window.document;
  g['HTMLElement'] = dom.window.HTMLElement;
  g['Event'] = dom.window.Event;
  g['MouseEvent'] = dom.window.MouseEvent;
  g['IS_REACT_ACT_ENVIRONMENT'] = true;
  Object.defineProperty(globalThis, 'location', { value: dom.window.location, configurable: true });
  Object.defineProperty(globalThis, 'navigator', {
    value: dom.window.navigator,
    configurable: true,
  });

  const outDir = await ensureCompiled();
  const { createRoot } = await import('react-dom/client');
  const { act, createElement } = await import('react');
  const { IssueListView } = await import(
    pathToFileURL(join(outDir, 'features/issues/IssueListView.js')).href
  );
  const container = dom.window.document.getElementById('root')!;
  const root = createRoot(container);
  return { dom, container, root, act, createElement, IssueListView };
}

test('DOM：#/issues?issue=DCL-2 直接显示该 issue 详情，关闭按钮可收起', async (t) => {
  const { dom, container, root, act, createElement, IssueListView } = await setup(t);
  const source = { load: async () => [row('DCL-1', '第一条'), row('DCL-2', '第二条')] };

  await act(async () => {
    root.render(
      createElement(IssueListView, { source, initialSearch: 'issue=DCL-2', virtualize: false }),
    );
    await new Promise((resolve) => setTimeout(resolve, 60));
  });

  const detail = container.querySelector('[data-testid="issue-detail"]');
  assert.ok(detail, '深链应打开详情面板');
  assert.match(detail.textContent ?? '', /DCL-2/);
  assert.match(detail.textContent ?? '', /第二条/);

  await act(async () => {
    container
      .querySelector('[data-testid="issue-detail-close"]')!
      .dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true }));
    await new Promise((resolve) => setTimeout(resolve, 30));
  });
  assert.equal(container.querySelector('[data-testid="issue-detail"]'), null);

  await act(async () => root.unmount());
});

test('DOM：hash 形式 #/issues?issue=DCL-1 也能打开详情（搜索页实际用的 URL）', async (t) => {
  const { dom, container, root, act, createElement, IssueListView } = await setup(t);
  dom.window.location.hash = '#/issues?issue=DCL-1';
  const source = { load: async () => [row('DCL-1', '第一条'), row('DCL-2', '第二条')] };

  await act(async () => {
    root.render(createElement(IssueListView, { source, initialSearch: '', virtualize: false }));
    await new Promise((resolve) => setTimeout(resolve, 60));
  });
  const detail = container.querySelector('[data-testid="issue-detail"]');
  assert.ok(detail, 'hash 深链应打开详情');
  assert.match(detail.textContent ?? '', /DCL-1/);

  await act(async () => root.unmount());
});

test('DOM：深链目标不存在时给出可读提示（而不是静默）', async (t) => {
  const { container, root, act, createElement, IssueListView } = await setup(t);
  const source = { load: async () => [row('DCL-1', '第一条')] };
  await act(async () => {
    root.render(
      createElement(IssueListView, { source, initialSearch: 'issue=DCL-404', virtualize: false }),
    );
    await new Promise((resolve) => setTimeout(resolve, 60));
  });
  assert.match(container.textContent ?? '', /未找到 DCL-404/);
  await act(async () => root.unmount());
});

test('DOM：看板卡片点击确实打开详情（IssueListView 的生产入口）', async (t) => {
  const { dom, container, root, act, createElement, IssueListView } = await setup(t);
  const source = { load: async () => [row('DCL-1', '看板卡片')] };
  await act(async () => {
    root.render(createElement(IssueListView, { source, initialSearch: '', virtualize: false }));
    await new Promise((resolve) => setTimeout(resolve, 60));
  });
  await act(async () => {
    container
      .querySelector('[data-testid="toggle-board"]')!
      .dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true }));
    await new Promise((resolve) => setTimeout(resolve, 30));
  });
  const card = container.querySelector<HTMLElement>('[data-testid^="board-card-"]')!;
  assert.ok(card, '看板应渲染卡片');
  await act(async () => {
    card.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true }));
    await new Promise((resolve) => setTimeout(resolve, 30));
  });
  const detail = container.querySelector('[data-testid="issue-detail"]');
  assert.ok(detail, '点击看板卡片应打开详情');
  assert.match(detail?.textContent ?? '', /看板卡片/);
  await act(async () => root.unmount());
});
