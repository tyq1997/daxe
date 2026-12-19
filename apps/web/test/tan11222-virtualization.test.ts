/**
 * TAN-11222 回归：长会话 content-visibility 优化与事项列表轻量虚拟滚动。
 * 只覆盖受影响的两个视图：500 条富文本消息的挂载/滚动锚点/流式跟随，
 * 以及 1000 条事项默认虚拟化后的 DOM 行数、滚动、筛选、排序、密度与键盘导航。
 */
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import test, { after } from 'node:test';
import { JSDOM } from 'jsdom';
import { emitWeb } from './emit-web.ts';

const webRoot = fileURLToPath(new URL('..', import.meta.url));
const tmpDirs: string[] = [];
let compiled: Promise<string> | null = null;

async function compileWeb(): Promise<string> {
  compiled ??= (async () => {
    const ts = await import('typescript');
    const outDir = mkdtempSync(join(webRoot, '.tmp-tan11222-'));
    tmpDirs.push(outDir);
    const configPath = join(webRoot, 'tsconfig.json');
    const configFile = ts.readConfigFile(configPath, ts.sys.readFile);
    const parsed = ts.parseJsonConfigFileContent(configFile.config, ts.sys, webRoot);
    emitWeb(parsed, outDir);
    return outDir;
  })();
  return compiled;
}

after(() => {
  for (const dir of tmpDirs) rmSync(dir, { recursive: true, force: true });
});

function wait(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function createDom() {
  const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', {
    pretendToBeVisual: true,
    url: 'http://localhost/',
  });
  const g = globalThis as unknown as Record<string, unknown>;
  g.window = dom.window;
  g.document = dom.window.document;
  g.HTMLElement = dom.window.HTMLElement;
  g.Node = dom.window.Node;
  g.Event = dom.window.Event;
  g.MouseEvent = dom.window.MouseEvent;
  g.KeyboardEvent = dom.window.KeyboardEvent;
  g.IS_REACT_ACT_ENVIRONMENT = true;
  Object.defineProperty(globalThis, 'location', { value: dom.window.location, configurable: true });
  Object.defineProperty(globalThis, 'navigator', {
    value: dom.window.navigator,
    configurable: true,
  });

  const React = await import('react');
  const { createRoot } = await import('react-dom/client');
  const { Simulate } = await import('react-dom/test-utils');
  const container = dom.window.document.getElementById('root')!;
  const root = createRoot(container);
  return { dom, container, root, React, Simulate };
}

async function waitFor<T>(check: () => T | null | undefined | false, timeoutMs = 4000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = check();
    if (value) return value;
    if (Date.now() > deadline) throw new Error('waitFor 超时');
    await wait(10);
  }
}

test('computeVirtualWindow：1000 行只返回可视区 + overscan，边界滚动稳定', async () => {
  const outDir = await compileWeb();
  const { computeVirtualWindow } = await import(
    pathToFileURL(join(outDir, 'features/issues/virtual-window.js')).href
  );
  const heights = Array.from({ length: 1000 }, () => 42);

  const top = computeVirtualWindow(heights, 0, 600, 15);
  assert.equal(top.totalSize, 42_000);
  assert.equal(top.startIndex, 0);
  assert.ok(top.items.length > 0 && top.items.length <= 80, `顶部窗口 ${top.items.length} 行`);
  assert.equal(top.items[0]!.index, 0);
  assert.equal(top.items.at(-1)!.index, top.endIndex - 1);

  const middle = computeVirtualWindow(heights, 500 * 42, 600, 15);
  assert.ok(middle.items.length <= 80, `中段窗口 ${middle.items.length} 行`);
  assert.ok(middle.items.some((item: { index: number }) => item.index === 500));
  assert.equal(middle.startIndex, 485);

  const bottom = computeVirtualWindow(heights, 999_999, 600, 15);
  assert.ok(bottom.items.length <= 80);
  assert.equal(bottom.items.at(-1)!.index, 999);
  assert.equal(bottom.items.at(-1)!.start, 999 * 42);

  assert.equal(computeVirtualWindow([], 0, 600, 15).items.length, 0);
});

test('IssueListView：1000 条默认虚拟滚动，DOM 行数受控，滚动/筛选/排序/密度/键盘正常', async () => {
  const outDir = await compileWeb();
  const { dom, container, root, React, Simulate } = await createDom();
  const { createElement, act } = React;
  const { IssueListView } = await import(
    pathToFileURL(join(outDir, 'features/issues/IssueListView.js')).href
  );
  const base = Date.parse('2026-01-01T00:00:00.000Z');
  const issues = Array.from({ length: 1000 }, (_, i) => ({
    id: `perf-${i}`,
    identifier: `PERF-${i}`,
    title: `Performance issue #${i}`,
    state: 'todo',
    priority: 'medium',
    labelIds: [],
    assignee: null,
    version: 1,
    sortOrder: i,
    updatedAt: new Date(base + i * 60_000).toISOString(),
    createdAt: new Date(base + i * 60_000).toISOString(),
  }));
  issues[555]!.state = 'in_progress';
  const source = { load: async () => issues };
  const rowId = (id: string) => container.querySelector(`[data-issue-id="${id}"]`);
  const issueRowCount = () => container.querySelectorAll('.issue-scroll .issue-row').length;

  try {
    await act(async () => {
      root.render(
        createElement(IssueListView, {
          source,
          initialSearch: 'group=none&sort=manual',
          onUrlChange: () => {},
        }),
      );
      await wait(80);
    });
    const scroller = await waitFor(() =>
      container.querySelector<HTMLElement>('[data-testid="issue-scroll"]'),
    );
    await act(async () => {
      await waitFor(() => container.querySelector('.issue-row'));
    });

    // 默认 virtualize=true（没有传 prop）：1000 条只挂载可视窗口。
    assert.equal(scroller.dataset.virtualized, 'true');
    assert.match(
      container.querySelector('[data-testid="issue-footer"]')?.textContent ?? '',
      /共 1000 条/,
    );
    const initialRows = issueRowCount();
    assert.ok(initialRows > 0, '应至少渲染可视行');
    assert.ok(initialRows <= 80, `初始挂载 ${initialRows} 行应 ≤ 80`);
    const initialRendered = Number(scroller.dataset.renderedRows);
    assert.ok(initialRendered <= 80, `窗口总行数 ${initialRendered} 应 ≤ 80`);
    assert.ok(rowId('perf-0'), '首行应挂载');
    assert.equal(rowId('perf-999'), null, '远离视口的尾部事项不应挂载');
    assert.equal(
      container.querySelector<HTMLElement>('[data-testid="issue-list-content"]')?.style.height,
      '42036px',
      '1001 行（含分组头 36px + 1000×42px）撑出正确总高度',
    );

    // 滚动到第 500 条：目标行正确出现，旧窗口行被卸载。
    await act(async () => {
      scroller.scrollTop = 36 + 500 * 42;
      scroller.dispatchEvent(new dom.window.Event('scroll'));
      await wait(30);
    });
    assert.ok(rowId('perf-500'), '滚动到中部后目标行应挂载');
    assert.equal(rowId('perf-0'), null);
    assert.ok(issueRowCount() <= 80, `中段挂载 ${issueRowCount()} 行应 ≤ 80`);

    // 滚到最大位置（超过总高度由窗口计算自行 clamp）。
    await act(async () => {
      scroller.scrollTop = 999_999;
      scroller.dispatchEvent(new dom.window.Event('scroll'));
      await wait(30);
    });
    assert.ok(rowId('perf-999'), '底部最后一条应挂载');
    assert.ok(issueRowCount() <= 80);

    // 键盘上下导航：从第 500 条连续按 22 次 ↑，跨出当前渲染窗口后仍能聚焦第 478 条。
    await act(async () => {
      scroller.scrollTop = 36 + 500 * 42;
      scroller.dispatchEvent(new dom.window.Event('scroll'));
      await wait(30);
    });
    const startRow = rowId('perf-500') as HTMLElement;
    startRow.focus();
    assert.equal(dom.window.document.activeElement, startRow);
    await act(async () => {
      startRow.dispatchEvent(
        new dom.window.KeyboardEvent('keydown', {
          key: 'ArrowDown',
          bubbles: true,
          cancelable: true,
        }),
      );
      await wait(20);
    });
    assert.equal((dom.window.document.activeElement as HTMLElement)?.dataset.issueId, 'perf-501');

    (rowId('perf-501') as HTMLElement).focus();
    for (let step = 0; step < 22; step += 1) {
      await act(async () => {
        const active = dom.window.document.activeElement as HTMLElement;
        active.dispatchEvent(
          new dom.window.KeyboardEvent('keydown', {
            key: 'ArrowUp',
            bubbles: true,
            cancelable: true,
          }),
        );
        await wait(12);
      });
    }
    await act(async () => {
      await wait(30);
    });
    assert.equal(
      (dom.window.document.activeElement as HTMLElement)?.dataset.issueId,
      'perf-479',
      '跨窗口方向键导航应聚焦上一条',
    );
    assert.ok(rowId('perf-479'), '键盘滚动后目标行应已挂载');

    // 状态筛选/搜索：从 1000 条缩到 1 条，回到顶部且只挂载目标行。
    const search = container.querySelector<HTMLInputElement>('.issue-search')!;
    await act(async () => {
      search.value = 'PERF-777';
      Simulate.change(search);
      await wait(40);
    });
    assert.match(
      container.querySelector('[data-testid="issue-footer"]')?.textContent ?? '',
      /筛选后 1 条/,
    );
    assert.ok(rowId('perf-777'), '筛选后的目标行应显示');
    assert.equal(issueRowCount(), 1);
    assert.equal(rowId('perf-0'), null);
    assert.equal(scroller.scrollTop, 0, '筛选变化后滚动位置应复位到顶部');
    assert.equal(scroller.dataset.virtualized, 'false', '小结果集无需虚拟化');

    // 清空搜索后重新虚拟化；切换排序为「更新时间」，最新的 perf-999 排到首屏。
    await act(async () => {
      search.value = '';
      Simulate.change(search);
      await wait(40);
    });
    const selects = Array.from(
      container.querySelectorAll<HTMLSelectElement>('.issue-toolbar select'),
    );
    const sortSelect = selects.find((select) =>
      Array.from(select.options).some((option) => option.value === 'updated'),
    )!;
    assert.ok(sortSelect, '应存在排序下拉框');
    await act(async () => {
      sortSelect.value = 'updated';
      Simulate.change(sortSelect);
      await wait(50);
    });
    assert.equal(scroller.dataset.virtualized, 'true');
    assert.ok(rowId('perf-999'), '按更新时间倒序后最新事项应在首屏');
    assert.equal(rowId('perf-0'), null);
    assert.ok(issueRowCount() <= 80);
    assert.equal(scroller.scrollTop, 0, '排序变化后滚动位置应复位到顶部');

    // 紧凑密度：行高从 42 变 32，窗口按新的固定行高计算。
    const densitySelect = selects.find((select) =>
      Array.from(select.options).some((option) => option.value === 'compact'),
    )!;
    await act(async () => {
      densitySelect.value = 'compact';
      Simulate.change(densitySelect);
      await wait(50);
    });
    await act(async () => {
      scroller.scrollTop = 36 + 100 * 32;
      scroller.dispatchEvent(new dom.window.Event('scroll'));
      await wait(30);
    });
    assert.ok(rowId('perf-899'), '紧凑行高下滚动到第 101 个事项应命中 perf-899');
    const renderedIssue = container.querySelector<HTMLElement>('.issue-scroll .issue-row');
    assert.equal(renderedIssue?.style.height, '32px');
    assert.ok(issueRowCount() <= 80);

    // 状态筛选：快捷筛选「进行中」只剩唯一目标行；再次点击取消筛选恢复虚拟化。
    const quickFilter = Array.from(
      container.querySelectorAll<HTMLButtonElement>('.quick-filters button'),
    ).find((button) => button.textContent?.includes('进行中'))!;
    assert.ok(quickFilter, '应存在状态快捷筛选');
    await act(async () => {
      quickFilter.click();
      await wait(40);
    });
    assert.match(container.querySelector('[data-testid="issue-footer"]')?.textContent ?? '', /筛选后 1 条/);
    assert.ok(rowId('perf-555'), '状态筛选后的目标行应显示');
    assert.equal(rowId('perf-0'), null);
    assert.equal(issueRowCount(), 1);
    await act(async () => {
      quickFilter.click();
      await wait(40);
    });
    assert.ok(scroller.dataset.virtualized === 'true');
    assert.ok(issueRowCount() <= 80);
  } finally {
    await act(async () => root.unmount());
    dom.window.close();
  }
});

test('MessageList：500 条富文本消息 content-visibility、向上翻页锚点与流式跟随/回到底部', async () => {
  const outDir = await compileWeb();
  const { dom, container, root, React } = await createDom();
  const { createElement, act } = React;
  const { MessageList } = await import(
    pathToFileURL(join(outDir, 'features/chat/MessageList.js')).href
  );
  const base = Date.parse('2026-12-19T00:00:00.000Z');
  const makeMessage = (
    id: string,
    index: number,
    role: string,
    status: string,
    content?: string,
  ) => ({
    id,
    role,
    status,
    createdAt: new Date(base + index * 60_000).toISOString(),
    content:
      content ??
      [
        `第 ${index} 条消息`,
        '',
        '| 列 A | 列 B | 列 C |',
        '| --- | --- | --- |',
        `| ${index} | 数据 | 表格 |`,
        '',
        '```ts',
        `const row = ${index};`,
        'console.log(row);',
        '```',
      ].join('\n'),
  });
  const messages = Array.from({ length: 500 }, (_, index) =>
    makeMessage(`m-${index}`, index, index % 2 === 0 ? 'assistant' : 'user', 'done'),
  );
  let loadOlderCalls = 0;
  const renderList = (next: unknown[], hasOlder = true) =>
    root.render(
      createElement(MessageList, {
        messages: next,
        hasOlder,
        loadingOlder: false,
        onLoadOlder: () => {
          loadOlderCalls += 1;
        },
      }),
    );

  try {
    await act(async () => {
      renderList(messages);
      await wait(80);
    });
    const scroller = container.querySelector<HTMLElement>('.message-list__scroll')!;
    assert.ok(scroller, '应渲染消息滚动容器');
    assert.equal(container.querySelectorAll('.message-row').length, 500);
    assert.equal(container.querySelectorAll('.chat-message').length, 500);
    const firstMessage = container.querySelector('[data-message-row="m-0"] .chat-message')!;
    const lastMessage = container.querySelector('[data-message-row="m-499"] .chat-message')!;
    assert.match(firstMessage.textContent ?? '', /第 0 条消息/);
    assert.match(lastMessage.textContent ?? '', /第 499 条消息/);
    assert.ok(firstMessage.querySelector('table'), '富文本表格应保留在 DOM 中');
    assert.ok(firstMessage.querySelector('pre, code'), '代码块应保留在 DOM 中');
    assert.equal(
      container.querySelector('[data-message-row="m-0"]')?.getAttribute('data-status'),
      'done',
    );

    // 样式层面：历史气泡开启 content-visibility，流式气泡例外。
    const css = readFileSync(join(webRoot, 'src/styles/input.css'), 'utf8');
    assert.match(css, /\.chat-message\s*\{[^}]*content-visibility:\s*auto;/s);
    assert.match(css, /\.chat-message\s*\{[^}]*contain-intrinsic-size:\s*auto\s+\d+px;/s);
    assert.match(
      css,
      /\.chat-message\[data-status="streaming"\]\s*\{[^}]*content-visibility:\s*visible;/s,
    );

    // 布局桩：jsdom 无排版，显式给出滚动高度来验证锚点数学。
    let scrollHeight = 50_000;
    Object.defineProperty(scroller, 'clientHeight', { value: 600, configurable: true });
    Object.defineProperty(scroller, 'scrollHeight', {
      get: () => scrollHeight,
      configurable: true,
    });
    const scrollEvent = () =>
      scroller.dispatchEvent(new dom.window.Event('scroll', { bubbles: true }));

    // 接近顶部时触发翻页并记录 prependAnchor。
    await act(async () => {
      scroller.scrollTop = 30;
      scrollEvent();
      await wait(20);
    });
    assert.equal(loadOlderCalls, 1, '滚到顶部 80px 内应触发加载更早消息');
    assert.equal(scroller.getAttribute('data-follow'), 'false');

    // 模拟父组件载入 20 条更早消息：scrollHeight 增加 2000，scrollTop 同步 +2000。
    const older = Array.from({ length: 20 }, (_, index) =>
      makeMessage(`old-${index}`, -100 + index, index % 2 === 0 ? 'user' : 'assistant', 'done'),
    );
    scrollHeight = 52_000;
    await act(async () => {
      renderList([...older, ...messages]);
      await wait(30);
    });
    assert.equal(scroller.scrollTop, 2030, 'prepend 后应保持原可视消息的偏移，不跳动');
    assert.equal(container.querySelectorAll('.message-row').length, 520);
    assert.match(
      container.querySelector('[data-message-row="old-0"]')?.textContent ?? '',
      /第 -100 条消息/,
    );

    // 滚到底部 → follow=true；追加流式消息后自动跟随到新的 scrollHeight。
    await act(async () => {
      scroller.scrollTop = 52_000 - 600;
      scrollEvent();
      await wait(20);
    });
    assert.equal(scroller.getAttribute('data-follow'), 'true');
    const streaming = makeMessage('m-stream', 600, 'assistant', 'streaming', '正在流式输出的回答');
    scrollHeight = 52_500;
    await act(async () => {
      renderList([...older, ...messages, streaming]);
      await wait(30);
    });
    assert.equal(scroller.scrollTop, 52_500, 'follow=true 时应跟随到底部');
    const streamingRow = container.querySelector('[data-message-row="m-stream"]');
    assert.ok(streamingRow?.classList.contains('is-streaming'));
    assert.ok(streamingRow?.querySelector('.chat-message[data-status="streaming"]'));
    assert.equal(streamingRow?.querySelector('.streaming-cursor') !== null, true);

    // 向上滚动 → follow=false，不再自动追随；应出现「回到底部」按钮。
    await act(async () => {
      scroller.scrollTop = 1000;
      scrollEvent();
      await wait(20);
    });
    assert.equal(scroller.getAttribute('data-follow'), 'false');
    const backToBottom = container.querySelector<HTMLButtonElement>('.back-to-bottom');
    assert.ok(backToBottom, '离开底部应出现回到底部按钮');
    scrollHeight = 53_000;
    await act(async () => {
      renderList([...older, ...messages, { ...streaming, content: '继续流式输出' }]);
      await wait(30);
    });
    assert.equal(scroller.scrollTop, 1000, '用户上滚后流式追加不应抢滚动位置');

    // 点击「回到底部」：恢复 follow，滚到最新底部；按钮消失。
    await act(async () => {
      backToBottom.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true }));
      await wait(30);
    });
    assert.equal(scroller.getAttribute('data-follow'), 'true');
    assert.equal(scroller.scrollTop, 53_000);
    assert.equal(container.querySelector('.back-to-bottom'), null);
  } finally {
    await act(async () => root.unmount());
    dom.window.close();
  }
});
