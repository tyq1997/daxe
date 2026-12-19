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
    const outDir = mkdtempSync(join(process.cwd(), 'apps/web', '.tmp-board-'));
    const configPath = join(process.cwd(), 'apps/web/tsconfig.json');
    const configFile = ts.readConfigFile(configPath, ts.sys.readFile);
    const parsed = ts.parseJsonConfigFileContent(configFile.config, ts.sys, join(process.cwd(), 'apps/web'));
    emitWeb(parsed, outDir);
    return outDir;
  })();
  return outDirPromise;
}

test('DOM 看板：列计数、键盘右移下一列、失败回滚', async (t) => {
  const outDir = await compileWeb();
  t.after(() => rmSync(outDir, { recursive: true, force: true }));

  const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', {
    url: 'http://localhost/#/issues',
    pretendToBeVisual: true,
  });
  const { window } = dom;
  globalThis.window = window as unknown as Window & typeof globalThis;
  globalThis.document = window.document as unknown as Document;
  globalThis.HTMLElement = window.HTMLElement as unknown as typeof HTMLElement;
  globalThis.Element = window.Element as unknown as typeof Element;
  globalThis.Event = window.Event as unknown as typeof Event;
  globalThis.Node = window.Node as unknown as typeof Node;
  globalThis.IS_REACT_ACT_ENVIRONMENT = false;

  const { createRoot } = await import('react-dom/client');
  const { createElement } = await import('react');
  const { IssueBoardView } = await import(
    pathToFileURL(join(outDir, 'features/issues/IssueBoardView.js')).href
  );

  const calls: Array<[string, string, string, number]> = [];
  let reject = true;
  const onMove = async (issue: { id: string }, from: string, to: string, index: number): Promise<void> => {
    calls.push([issue.id, from, to, index]);
    if (reject) throw new Error('服务端失败');
  };

  const issues = [
    {
      id: 'a',
      teamId: 'team-a',
      identifier: 'DCL-1',
      title: '键盘移动',
      state: 'todo' as const,
      priority: 'high' as const,
      updatedAt: '2026-01-01T00:00:00.000Z',
      createdAt: '2026-01-01T00:00:00.000Z',
      sortOrder: 0,
    },
  ];

  const container = window.document.querySelector<HTMLElement>('#root')!;
  const root = createRoot(container);
  root.render(createElement(IssueBoardView, { issues, onMove }));
  await new Promise((resolve) => setTimeout(resolve, 60));

  assert.equal(container.querySelectorAll('[data-testid^="board-column-"]').length, 6);
  assert.match(container.querySelector('[data-testid="board-column-todo"]')?.textContent ?? '', /1/);

  const card = container.querySelector<HTMLElement>('[data-testid="board-card-a"]')!;
  card.focus();
  card.dispatchEvent(
    new window.KeyboardEvent('keydown', { key: 'ArrowRight', ctrlKey: true, bubbles: true }),
  );
  await new Promise((resolve) => setTimeout(resolve, 80));
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0], ['a', 'todo', 'in_progress', 0]);
  // 失败回滚：card 仍在 todo 列
  assert.ok(container.querySelector('[data-testid="board-column-todo"] [data-testid="board-card-a"]'));
  assert.equal(document.activeElement?.getAttribute('data-issue-id'), 'a');
  assert.match(container.querySelector('.board-move-feedback')?.textContent ?? '', /失败/);

  reject = false;
  root.render(createElement(IssueBoardView, { issues, onMove, hidden: ['in_progress'] }));
  await new Promise((resolve) => setTimeout(resolve, 30));
  const card2 = container.querySelector<HTMLElement>('[data-testid="board-card-a"]')!;
  card2.dispatchEvent(
    new window.KeyboardEvent('keydown', { key: 'ArrowRight', ctrlKey: true, bubbles: true }),
  );
  await new Promise((resolve) => setTimeout(resolve, 80));
  assert.equal(calls.length, 2);
  assert.deepEqual(calls[1], ['a', 'todo', 'in_review', 0]);
  assert.equal(document.activeElement?.closest('section')?.getAttribute('data-testid'), 'board-column-in_review');
  assert.match(container.querySelector('.board-move-feedback')?.textContent ?? '', /已保存/);
  const { LEGACY_STATES } = await import(pathToFileURL(join(outDir, 'features/workflow-states/model.js')).href);
  const allowed = LEGACY_STATES.filter((state: { key: string }) => ['todo', 'in_review', 'canceled'].includes(state.key));
  root.render(createElement(IssueBoardView, { issues, onMove, states: LEGACY_STATES, statesByTeam: new Map([['team-a', allowed]]) }));
  await new Promise((resolve) => setTimeout(resolve, 30));
  const focused = container.querySelector<HTMLElement>('[data-testid="board-card-a"]')!;
  focused.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'ArrowRight', ctrlKey: true, bubbles: true }));
  await new Promise((resolve) => setTimeout(resolve, 60));
  assert.deepEqual(calls[2], ['a', 'in_review', 'canceled', 0], '混合看板须跳过仅其他团队启用的 done 列');
  root.unmount();
});

test('DOM 看板：鼠标点击与 Tab+Enter 都能打开详情并带回触发元素', async () => {
  const outDir = await compileWeb();
  const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', {
    url: 'http://localhost/#/issues',
    pretendToBeVisual: true,
  });
  const { window } = dom;
  globalThis.window = window as unknown as Window & typeof globalThis;
  globalThis.document = window.document as unknown as Document;
  globalThis.HTMLElement = window.HTMLElement as unknown as typeof HTMLElement;
  globalThis.Element = window.Element as unknown as typeof Element;
  globalThis.Event = window.Event as unknown as typeof Event;
  globalThis.Node = window.Node as unknown as typeof Node;
  globalThis.IS_REACT_ACT_ENVIRONMENT = false;

  const { createRoot } = await import('react-dom/client');
  const { createElement } = await import('react');
  const { IssueBoardView } = await import(
    pathToFileURL(join(outDir, 'features/issues/IssueBoardView.js')).href
  );
  const opened: Array<{ id: string; trigger: Element | null | undefined }> = [];
  const issues = [{
    id: 'a',
    identifier: 'DCL-1',
    title: '打开详情',
    state: 'todo' as const,
    priority: 'high' as const,
    updatedAt: '2026-01-01T00:00:00.000Z',
    createdAt: '2026-01-01T00:00:00.000Z',
    sortOrder: 0,
  }];
  const container = window.document.querySelector<HTMLElement>('#root')!;
  const root = createRoot(container);
  root.render(createElement(IssueBoardView, {
    issues,
    onMove: async () => {},
    onOpen: (issue: { id: string }, trigger?: Element | null) => {
      opened.push({ id: issue.id, trigger });
    },
  }));
  await new Promise((resolve) => setTimeout(resolve, 60));

  const card = container.querySelector<HTMLElement>('[data-testid="board-card-a"]')!;
  card.dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.equal(opened.length, 1, '点击卡片应打开详情');
  assert.equal(opened[0]?.id, 'a');
  assert.equal(opened[0]?.trigger, card, '触发元素用于关闭后归还焦点');

  const card2 = container.querySelector<HTMLElement>('[data-testid="board-card-a"]')!;
  card2.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.equal(opened.length, 2, 'Enter 应打开详情');
  root.unmount();
});

test('DOM 看板：按名称或编号搜索只显示命中的卡片', async (t) => {
  const outDir = await compileWeb();
  t.after(() => rmSync(outDir, { recursive: true, force: true }));

  const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', {
    url: 'http://localhost/#/issues',
    pretendToBeVisual: true,
  });
  const { window } = dom;
  globalThis.window = window as unknown as Window & typeof globalThis;
  globalThis.document = window.document as unknown as Document;
  globalThis.HTMLElement = window.HTMLElement as unknown as typeof HTMLElement;
  globalThis.Element = window.Element as unknown as typeof Element;
  globalThis.Event = window.Event as unknown as typeof Event;
  globalThis.Node = window.Node as unknown as typeof Node;
  globalThis.IS_REACT_ACT_ENVIRONMENT = false;

  const { createRoot } = await import('react-dom/client');
  const { createElement } = await import('react');
  const { IssueBoardView } = await import(
    pathToFileURL(join(outDir, 'features/issues/IssueBoardView.js')).href
  );

  const originalFetch = globalThis.fetch;
  t.after(() => { globalThis.fetch = originalFetch; });
  globalThis.fetch = async input => {
    const url = String(input instanceof Request ? input.url : input);
    if (url.endsWith('/status')) return Response.json({ items: [
      { issueId: 'a', phase: 'working', active: true, repairs: 0 },
      { issueId: 'b', phase: 'working', capacityWait: '等待并发名额', repairs: 0 },
    ] });
    if (url.endsWith('/api/issues/a')) return Response.json({
      ...issues[0], state: 'in_progress', version: 2, assigneeId: 'dsh', assigneeType: 'agent',
    });
    return Response.json({ items: [] });
  };
  const base = { teamId: 'team-a', state: 'todo' as const, priority: 'high' as const,
    updatedAt: '2026-01-01T00:00:00.000Z', createdAt: '2026-01-01T00:00:00.000Z', sortOrder: 0 };
  const issues = [
    { ...base, id: 'a', identifier: 'DCL-1', title: '键盘移动' },
    { ...base, id: 'b', identifier: 'DCL-2', title: '菜单导航' },
  ];

  const container = window.document.querySelector<HTMLElement>('#root')!;
  const root = createRoot(container);
  root.render(createElement(IssueBoardView, { issues, onMove: async () => undefined }));
  await new Promise((resolve) => setTimeout(resolve, 60));

  /**
   * React 受控 input 直接赋值不会触发 onChange：必须走原生 value setter 再派发 input。
   */
  const typeInto = (input: HTMLInputElement, value: string): void => {
    const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value')!.set!;
    setter.call(input, value);
    input.dispatchEvent(new window.Event('input', { bubbles: true }));
  };

  const search = container.querySelector<HTMLInputElement>('.issue-board__search')!;
  assert.ok(search, '看板工具栏应有搜索框');
  assert.equal(container.querySelectorAll('[data-testid^="board-card-"]').length, 2);

  for (let n = 0; n < 30 && !container.querySelector('[data-testid="board-column-in_progress"] [data-issue-id="a"]'); n++) {
    await new Promise(resolve => setTimeout(resolve, 20));
  }
  assert.ok(container.querySelector('[data-testid="board-column-in_progress"] [data-issue-id="a"]'));
  assert.ok(container.querySelector('[data-testid="board-column-todo"] [data-issue-id="b"]'));

  // 按标题搜
  typeInto(search, '菜单');
  await new Promise((resolve) => setTimeout(resolve, 40));
  assert.equal(container.querySelectorAll('[data-testid^="board-card-"]').length, 1);
  assert.ok(container.querySelector('[data-testid="board-card-b"]'));
  assert.equal(container.querySelector('[data-testid="board-card-a"]'), null);
  assert.match(container.querySelector('.issue-board__search-count')?.textContent ?? '', /1\/2/);

  // 按编号搜
  typeInto(search, 'dcl-1');
  await new Promise((resolve) => setTimeout(resolve, 40));
  assert.equal(container.querySelectorAll('[data-testid^="board-card-"]').length, 1);
  assert.ok(container.querySelector('[data-testid="board-card-a"]'));

  // 清空恢复全部
  typeInto(search, '');
  await new Promise((resolve) => setTimeout(resolve, 40));
  assert.equal(container.querySelectorAll('[data-testid^="board-card-"]').length, 2);
  root.unmount();
});
