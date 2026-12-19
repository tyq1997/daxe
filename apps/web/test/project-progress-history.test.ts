import assert from 'node:assert/strict';
import { test } from 'node:test';
import { JSDOM } from 'jsdom';
import type {
  ProjectProgressHistoryDto,
  ProjectProgressPointDto,
  ProjectProgressScopeDto,
  ProjectsApi,
} from '../src/features/projects/api.ts';
import {
  classifyProgressHistory,
  progressHistoryWindow,
  renderProgressHistory,
  selectProgressScope,
} from '../src/features/projects/progress-history-view.ts';
import { createProjectProgressChart } from '../src/features/projects/progress-history-controller.ts';

/**
 * TAN-11093 模拟夹具：全部数值来自下方显式 JSON，不根据今天快照推算过去。
 * 真实 HTTP + SQLite 对照在 project-progress-history-api.test.ts。
 */
const dom = new JSDOM('<!doctype html><html><body><div id="app"></div></body></html>', {
  url: 'http://localhost/',
});
const { window } = dom;
globalThis.window = window as unknown as Window & typeof globalThis;
globalThis.document = window.document as unknown as Document;
globalThis.HTMLElement = window.HTMLElement as unknown as typeof HTMLElement;
globalThis.Event = window.Event as unknown as typeof Event;
globalThis.location = window.location as unknown as Location;
globalThis.history = window.history as unknown as History;

function host(): HTMLElement {
  const el = window.document.querySelector<HTMLElement>('#app')!;
  el.innerHTML = '';
  return el;
}

function point(
  date: string,
  total: number,
  done: number,
  started: number,
  measurement: 'measured' | 'continued' = 'measured',
  measuredAt = `${date}T09:00:00.000Z`,
): ProjectProgressPointDto {
  return {
    date, total, done, started, canceled: 0,
    progressPercent: total ? Math.round((done / total) * 100) : 0,
    measurement,
    measuredAt,
  };
}

function scope(points: ProjectProgressPointDto[], overrides: Partial<ProjectProgressScopeDto> = {}): ProjectProgressScopeDto {
  return {
    key: 'project', type: 'project', id: 'p1', name: '示例项目',
    coverageStart: points[0]?.date ?? null,
    partialCoverage: false,
    points,
    current: points.at(-1) ?? point('2026-12-05', 0, 0, 0),
    ...overrides,
  };
}

function history(scopes: ProjectProgressScopeDto[], overrides: Partial<ProjectProgressHistoryDto> = {}): ProjectProgressHistoryDto {
  return {
    projectId: 'p1', timezone: 'UTC', from: '2026-12-01', to: '2026-12-05',
    generatedAt: '2026-12-05T12:00:00.000Z',
    coverageStart: scopes[0]?.coverageStart ?? null,
    partialCoverage: scopes[0]?.partialCoverage ?? false,
    coverageNote: null,
    scopes,
    ...overrides,
  };
}

test('窗口与日期：与时区一致的有界区间，未来日不产点', () => {
  const now = new Date('2026-12-06T16:30:00.000Z'); // 上海 12-07 00:30
  const windowValue = progressHistoryWindow(now, 'Asia/Shanghai', 14);
  assert.equal(windowValue.today, '2026-12-07');
  assert.equal(windowValue.to, '2026-12-07');
  assert.equal(windowValue.from, '2026-11-24');
  const future = history([scope([])], { from: '2026-12-08', to: '2026-12-12' });
  assert.equal(classifyProgressHistory(future, future.scopes[0]!, '2026-12-07').state, 'future-only');
});

test('边界：真实零 / 无历史 / 单点 / 部分覆盖 / 多日各自独立', () => {
  const zero = history([scope([point('2026-12-01', 0, 0, 0)])]);
  assert.equal(classifyProgressHistory(zero, zero.scopes[0]!, '2026-12-05').state, 'single-point');
  const zeroMulti = history([scope([point('2026-12-01', 1, 0, 1), point('2026-12-02', 0, 0, 0)])]);
  assert.equal(classifyProgressHistory(zeroMulti, zeroMulti.scopes[0]!, '2026-12-05').state, 'true-zero');
  const empty = history([scope([])], { coverageNote: '该范围没有可靠历史记录，不返回推测值。' });
  assert.equal(classifyProgressHistory(empty, empty.scopes[0]!, '2026-12-05').state, 'no-history');
  const partial = history([scope([point('2026-12-02', 1, 0, 0), point('2026-12-03', 1, 1, 0)], {
    coverageStart: '2026-12-02', partialCoverage: true,
  })]);
  assert.equal(classifyProgressHistory(partial, partial.scopes[0]!, '2026-12-05').state, 'partial');
  const multi = history([scope([point('2026-12-01', 1, 0, 0), point('2026-12-02', 1, 1, 0)])]);
  assert.equal(classifyProgressHistory(multi, multi.scopes[0]!, '2026-12-05').state, 'measured');
});

test('渲染：鼠标/键盘可读明细与表格使用同一 points，可折叠', async () => {
  const root = host();
  const data = history([scope([
    point('2026-12-01', 2, 0, 1),
    point('2026-12-02', 2, 1, 1),
    point('2026-12-03', 2, 0, 1), // 完成后重开：必须允许回落
    point('2026-12-04', 2, 0, 1, 'continued', '2026-12-03T09:00:00.000Z'),
  ])]);
  const ready = deferred<ProjectProgressHistoryDto>();
  const { api } = fakeApi(new Map([['', ready]]));
  const controller = createProjectProgressChart(root, { api, projectId: 'p1' });
  controller.setScope('');
  ready.resolve(data);
  await flush();
  const buttons = [...root.querySelectorAll<HTMLElement>('[data-role="point"]')];
  assert.equal(buttons.length, 4);
  assert.equal(buttons[2]!.getAttribute('aria-label'), '2026-12-03 · 范围内 2 项 · 进行中 1 · 已完成 0');
  buttons[2]!.dispatchEvent(new window.Event('focusin', { bubbles: true }));
  assert.match(root.querySelector<HTMLElement>('[data-role="detail"]')!.textContent ?? '', /2026-12-03.*已完成 0/);
  buttons[3]!.dispatchEvent(new window.Event('pointerover', { bubbles: true }));
  assert.match(root.querySelector<HTMLElement>('[data-role="detail"]')!.textContent ?? '', /沿用 2026-12-03 的实测/);
  const rows = [...root.querySelectorAll<HTMLTableRowElement>('table tbody tr')];
  assert.deepEqual(rows.map((row) => [...row.children].slice(0, 4).map((cell) => cell.textContent?.trim())), [
    ['2026-12-01', '2', '1', '0'],
    ['2026-12-02', '2', '1', '1'],
    ['2026-12-03', '2', '1', '0'],
    ['2026-12-04', '2', '1', '0'],
  ]);
  assert.equal(rows[2]!.children[5]!.textContent, '↓1');
  const details = root.querySelector<HTMLDetailsElement>('[data-role="history"]')!;
  assert.equal(details.open, true);
  assert.ok(root.querySelector('[data-role="table"]'));
  controller.dispose();
});

test('渲染：长名称不丢字、无历史与部分覆盖有独立文案', () => {
  const root = host();
  const longName = '一个非常非常长的里程碑名称'.repeat(6);
  const empty = history([scope([], {
    key: 'milestone:m1', type: 'milestone', id: 'm1', name: longName,
  })], { coverageNote: '该范围没有可靠历史记录，不返回推测值。' });
  root.innerHTML = renderProgressHistory(empty, 'm1', true, '2026-12-05');
  assert.match(root.textContent ?? '', new RegExp(longName.slice(0, 20)));
  assert.ok(root.querySelector('[data-state="no-history"]'));
  assert.match(root.textContent ?? '', /没有可靠历史记录/);
  const partial = history([scope([point('2026-12-03', 1, 0, 0)], {
    key: 'milestone:m1', type: 'milestone', id: 'm1', name: longName, partialCoverage: true,
  })], { partialCoverage: true, coverageNote: '曲线从首个可靠快照开始' });
  root.innerHTML = renderProgressHistory(partial, 'm1', true, '2026-12-05');
  assert.ok(root.querySelector('[data-state="single-point"]'));
  assert.match(root.textContent ?? '', /覆盖缺口/);
});

interface Deferred<T> {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (error: unknown) => void;
}

function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

function fakeApi(responses: Map<string, Deferred<ProjectProgressHistoryDto>>, signals: AbortSignal[] = []) {
  const calls: Array<{ scope: string; signal?: AbortSignal }> = [];
  const api = {
    progressHistory(
      _id: string,
      params: { milestoneId?: string; groupBy?: string },
      signal?: AbortSignal,
    ): Promise<ProjectProgressHistoryDto> {
      const scope = params.milestoneId ?? (params.groupBy ? '__none__' : '');
      calls.push({ scope, signal });
      if (signal) signals.push(signal);
      return responses.get(scope)!.promise;
    },
  } as Pick<ProjectsApi, 'progressHistory'>;
  return { api, calls };
}

const flush = async (): Promise<void> => { await Promise.resolve(); await Promise.resolve(); };
/** 原生 toggle 是异步任务，等待它派发后再断言 dataset。 */
const settleNative = async (): Promise<void> => {
  await new Promise<void>((resolve) => setTimeout(resolve, 0));
  await new Promise<void>((resolve) => setTimeout(resolve, 0));
  await flush();
};

test('模拟：A→B 切换时取消旧请求，迟到的 A 不覆盖 B', async () => {
  const root = host();
  const a = deferred<ProjectProgressHistoryDto>();
  const b = deferred<ProjectProgressHistoryDto>();
  const signals: AbortSignal[] = [];
  const { api, calls } = fakeApi(new Map([['m1', a], ['m2', b]]), signals);
  const controller = createProjectProgressChart(root, { api, projectId: 'p1' });
  controller.setScope('m1');
  assert.equal(root.querySelector('[data-role="history"]')?.getAttribute('data-state'), 'loading');
  controller.setScope('m2');
  assert.equal(signals[0]!.aborted, true, '旧请求必须收到取消信号');
  b.resolve(history([scope([point('2026-12-05', 9, 7, 2)], {
    key: 'milestone:m2', type: 'milestone', id: 'm2', name: 'B 里程碑',
  })]));
  await flush();
  a.resolve(history([scope([point('2026-12-05', 1, 1, 0)], {
    key: 'milestone:m1', type: 'milestone', id: 'm1', name: 'A 里程碑',
  })]));
  await flush();
  assert.deepEqual(calls.map((call) => call.scope), ['m1', 'm2']);
  assert.match(root.textContent ?? '', /B 里程碑/);
  assert.doesNotMatch(root.textContent ?? '', /A 里程碑/);
  assert.match(root.querySelector<HTMLElement>('[data-role="detail"]')!.textContent ?? '', /范围内 9 项 · 进行中 2 · 已完成 7/);
  controller.dispose();
});

test('模拟：断网失败保留摘要，重试成功后写回真实数据', async () => {
  const root = host();
  root.innerHTML = '<div class="project-side-chart" data-project-progress-summary>当前快照 · 2 项 · 1 已完成</div><div data-project-history></div>';
  const panel = root.querySelector<HTMLElement>('[data-project-history]')!;
  const first = deferred<ProjectProgressHistoryDto>();
  const second = deferred<ProjectProgressHistoryDto>();
  const { api } = fakeApi(new Map([['', first], ['__retry__', second]]));
  let attempt = 0;
  const retryApi = {
    async progressHistory(...args: Parameters<ProjectsApi['progressHistory']>) {
      attempt += 1;
      if (attempt === 1) throw new Error('模拟断网');
      return api.progressHistory(...args);
    },
  } as Pick<ProjectsApi, 'progressHistory'>;
  const controller = createProjectProgressChart(panel, { api: retryApi, projectId: 'p1' });
  controller.setScope('');
  await flush();
  assert.equal(panel.querySelector('[data-state="error"]') !== null, true);
  assert.match(root.textContent ?? '', /当前快照 · 2 项 · 1 已完成/);
  assert.match(panel.textContent ?? '', /模拟断网/);
  const data = history([scope([point('2026-12-01', 2, 1, 1), point('2026-12-02', 2, 2, 0)])]);
  first.resolve(data); // 第一次调用已 reject，这里只保证没有悬空 promise
  panel.querySelector<HTMLButtonElement>('[data-role="retry"]')!.click();
  await flush();
  assert.equal(attempt, 2);
  assert.match(panel.textContent ?? '', /明细表格/);
  assert.match(root.textContent ?? '', /当前快照 · 2 项 · 1 已完成/);
  assert.match(panel.querySelector<HTMLElement>('[data-role="detail"]')!.textContent ?? '', /已完成 2/);
  controller.dispose();
});

test('模拟：空、单点、里程碑切换（含未分配）都走同一客户端', async () => {
  const root = host();
  const empty = deferred<ProjectProgressHistoryDto>();
  const none = deferred<ProjectProgressHistoryDto>();
  const { api, calls } = fakeApi(new Map([['', empty], ['__none__', none]]));
  const controller = createProjectProgressChart(root, { api, projectId: 'p1' });
  controller.setScope('');
  empty.resolve(history([scope([])], { coverageNote: '该范围没有可靠历史记录，不返回推测值。' }));
  await flush();
  assert.ok(root.querySelector('[data-state="no-history"]'));
  controller.setScope('__none__');
  none.resolve(history([scope([point('2026-12-04', 0, 0, 0)], {
    key: 'milestone:__none__', type: 'unassigned', id: null, name: '未分配里程碑',
  })]));
  await flush();
  assert.deepEqual(calls.map((call) => call.scope), ['', '__none__']);
  assert.match(root.textContent ?? '', /未分配里程碑/);
  assert.ok(root.querySelector('[data-state="single-point"]'));
  // 同范围再次渲染不得发第二个请求。
  controller.setScope('__none__');
  assert.equal(calls.length, 2);
  controller.dispose();
});

test('范围选择：项目 / 指定里程碑 / 未分配只取服务端返回的对应 scope', () => {
  const data = history([
    scope([point('2026-12-01', 3, 1, 1)], { key: 'project', type: 'project', id: 'p1', name: '项目' }),
    scope([point('2026-12-01', 1, 0, 1)], { key: 'milestone:m1', type: 'milestone', id: 'm1', name: 'M1' }),
    scope([point('2026-12-01', 2, 1, 0)], { key: 'milestone:__none__', type: 'unassigned', id: null, name: '未分配' }),
  ]);
  assert.equal(selectProgressScope(data, '')?.name, '项目');
  assert.equal(selectProgressScope(data, 'm1')?.points[0]?.total, 1);
  assert.equal(selectProgressScope(data, '__none__')?.points[0]?.total, 2);
});

/** 真实 DOM：宿主外放一个原生 details，验证历史区 toggle 不会串到别的侧栏区。 */
function hostWithSibling(): { host: HTMLElement; panel: HTMLElement; sibling: HTMLDetailsElement } {
  const root = host();
  root.innerHTML = '<div data-project-history></div><details data-side-section="activity" open><summary>动态</summary><p>动态内容</p></details>';
  return {
    host: root,
    panel: root.querySelector<HTMLElement>('[data-project-history]')!,
    sibling: root.querySelector<HTMLDetailsElement>('[data-side-section="activity"]')!,
  };
}

test('真实 DOM：加载中原生收起历史区，响应到达后保持收起', async () => {
  const { panel, sibling } = hostWithSibling();
  const ready = deferred<ProjectProgressHistoryDto>();
  const { api } = fakeApi(new Map([['', ready]]));
  const controller = createProjectProgressChart(panel, { api, projectId: 'p1' });
  controller.setScope('');
  const loading = panel.querySelector<HTMLDetailsElement>('[data-role="history"]')!;
  assert.equal(loading.open, true);
  loading.open = false; // 原生属性变更；toggle 的 bubbles=false，只能由捕获监听收到
  await settleNative();
  assert.equal(panel.dataset['historyOpen'], 'false');
  assert.equal(sibling.open, true, '其他侧栏折叠状态不受影响');

  ready.resolve(history([scope([
    point('2026-12-01', 1, 0, 0),
    point('2026-12-02', 1, 1, 0),
  ])]));
  await flush();
  const rendered = panel.querySelector<HTMLDetailsElement>('[data-role="history"]')!;
  assert.equal(rendered.open, false, '数据到达后不得重新展开');
  assert.equal(rendered.getAttribute('data-state'), 'measured');
  assert.equal(rendered.querySelectorAll('[data-role="point"]').length, 2);
  assert.equal(sibling.open, true);

  const table = rendered.querySelector<HTMLDetailsElement>('[data-role="table"]')!;
  table.open = false;
  await settleNative();
  assert.equal(panel.dataset['historyOpen'], 'false', '明细表折叠不得覆盖历史区状态');
  controller.dispose();
});

test('真实 DOM：折叠状态切范围仍折叠，旧请求被取消且迟到结果不覆盖', async () => {
  const { panel, sibling } = hostWithSibling();
  const a = deferred<ProjectProgressHistoryDto>();
  const b = deferred<ProjectProgressHistoryDto>();
  const signals: AbortSignal[] = [];
  const { api } = fakeApi(new Map([['m1', a], ['m2', b]]), signals);
  const controller = createProjectProgressChart(panel, { api, projectId: 'p1' });
  controller.setScope('m1');
  panel.querySelector<HTMLDetailsElement>('[data-role="history"]')!.open = false;
  await settleNative();
  assert.equal(panel.dataset['historyOpen'], 'false');

  controller.setScope('m2');
  assert.equal(signals[0]!.aborted, true);
  const loadingB = panel.querySelector<HTMLDetailsElement>('[data-role="history"]')!;
  assert.equal(loadingB.open, false, '切换范围后的加载态仍尊重用户折叠');
  b.resolve(history([scope([point('2026-12-05', 9, 7, 2)], {
    key: 'milestone:m2', type: 'milestone', id: 'm2', name: 'B 里程碑',
  })]));
  await flush();
  assert.equal(panel.querySelector<HTMLDetailsElement>('[data-role="history"]')!.open, false);
  a.resolve(history([scope([point('2026-12-05', 1, 1, 0)], {
    key: 'milestone:m1', type: 'milestone', id: 'm1', name: 'A 里程碑',
  })]));
  await flush();
  assert.match(panel.textContent ?? '', /B 里程碑/);
  assert.doesNotMatch(panel.textContent ?? '', /A 里程碑/);
  assert.equal(sibling.open, true);
  controller.dispose();
});

test('真实 DOM：反向展开后再失败，错误态保持展开且不影响其他侧栏', async () => {
  const { panel, sibling } = hostWithSibling();
  sibling.open = false;
  await flush();
  const pending = deferred<ProjectProgressHistoryDto>();
  const { api } = fakeApi(new Map([['', pending]]));
  const controller = createProjectProgressChart(panel, { api, projectId: 'p1' });
  controller.setScope('');
  const loading = panel.querySelector<HTMLDetailsElement>('[data-role="history"]')!;
  loading.open = false;
  await settleNative();
  assert.equal(panel.dataset['historyOpen'], 'false');
  loading.open = true; // 反向操作：用户又展开
  await settleNative();
  assert.equal(panel.dataset['historyOpen'], 'true');
  pending.reject(new Error('模拟断网'));
  await flush();

  const errored = panel.querySelector<HTMLDetailsElement>('[data-role="history"]')!;
  assert.equal(errored.open, true, '失败重绘必须使用最新展开状态');
  assert.match(errored.textContent ?? '', /历史加载失败/);
  assert.ok(errored.querySelector('[data-role="retry"]'));
  assert.equal(sibling.open, false, '其他侧栏仍保持折叠');
  controller.dispose();
});
