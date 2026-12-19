import { emitWeb } from './emit-web.ts';
/**
 * TAN-11088：详情属性区按名称选标签，优先级/标签共用 version 写回，
 * 409 重读后可以重试；列表/看板通过 onSaved 收到服务端结果。
 */
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import test, { type TestContext } from 'node:test';
import { JSDOM } from 'jsdom';
import type { ApiClient, RequestOptions } from '../src/lib/api.ts';
import { ApiError } from '../src/lib/api.ts';
import { ACCESS_TOKEN_KEY } from '../src/features/auth/session.ts';
import type { LabelGroupRecord, LabelRecord } from '../src/features/labels/types.ts';

interface Call {
  method: string;
  path: string;
  body?: unknown;
  headers?: Record<string, string>;
}

const DETAIL = {
  id: 'issue-x',
  identifier: 'DCL-88',
  title: '属性验收事项',
  description: '',
  state: 'todo',
  priority: 'none',
  assigneeType: null,
  assigneeId: null,
  labelIds: ['label-a'],
  projectId: null,
  teamId: 'team-a',
  milestoneId: null,
  parentId: null,
  estimate: null,
  dueAt: null,
  updatedAt: '2026-12-05T00:00:00.000Z',
  version: 1,
};

const LABELS = [
  { id: 'label-a', name: '缺陷', color: '#EB5757', description: null, teamId: 'team-a', issueCount: 1, createdAt: '', updatedAt: '', version: 1 },
  { id: 'label-b', name: '前端', color: '#5E6AD2', description: null, teamId: 'team-a', issueCount: 0, createdAt: '', updatedAt: '', version: 1 },
];

let compiled: Promise<string> | null = null;
async function ensureCompiled(): Promise<string> {
  compiled ??= (async () => {
    const ts = await import('typescript');
    const outDir = mkdtempSync(join(process.cwd(), 'apps/web/.tmp-properties-'));
    const configPath = join(process.cwd(), 'apps/web/tsconfig.json');
    const configFile = ts.readConfigFile(configPath, ts.sys.readFile);
    const parsed = ts.parseJsonConfigFileContent(configFile.config, ts.sys, join(process.cwd(), 'apps/web'));
    emitWeb(parsed, outDir);
    return outDir;
  })();
  return compiled;
}

async function setup(_t: TestContext) {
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
  g['KeyboardEvent'] = dom.window.KeyboardEvent;
  g['IS_REACT_ACT_ENVIRONMENT'] = true;
  dom.window.localStorage.setItem(ACCESS_TOKEN_KEY, 'jwt-token');
  g['localStorage'] = dom.window.localStorage;
  Object.defineProperty(globalThis, 'location', { value: dom.window.location, configurable: true });
  Object.defineProperty(globalThis, 'navigator', { value: dom.window.navigator, configurable: true });

  const outDir = await ensureCompiled();
  const { createRoot } = await import('react-dom/client');
  const { act, createElement } = await import('react');
  const { IssueDetail } = await import(pathToFileURL(join(outDir, 'features/issues/IssueDetail.js')).href);
  const container = dom.window.document.getElementById('root')!;
  const root = createRoot(container);
  return { dom, container, root, act, createElement, IssueDetail };
}

function clientWith(calls: Call[]): ApiClient {
  const record = (method: string, path: string, options: RequestOptions = {}): void => {
    calls.push({
      method,
      path,
      body: options.body,
      headers: options.headers as Record<string, string> | undefined,
    });
  };
  return {
    async request<T>(path, options = {}) {
      record('REQUEST', path, options);
      return { items: [] } as T;
    },
    async get<T>(path, options = {}) {
      record('GET', path, options);
      if (path === '/api/issues/issue-x') return { ...DETAIL } as T;
      if (path === '/api/labels') return { items: LABELS } as T;
      if (path === '/api/issues/issue-x/labels') return { items: LABELS } as T;
      return { items: [] } as T;
    },
    async post<T>(path, body, options = {}) {
      record('POST', path, { ...options, body });
      return {} as T;
    },
    async patch<T>(path, body, options = {}) {
      record('PATCH', path, { ...options, body });
      const input = body as { labelIds?: string[]; priority?: string; version: number };
      return {
        ...DETAIL,
        labelIds: input.labelIds ?? DETAIL.labelIds,
        priority: input.priority ?? DETAIL.priority,
        version: input.version + 1,
      } as T;
    },
    async put<T>(path, body, options = {}) {
      record('PUT', path, { ...options, body });
      return {} as T;
    },
    async delete<T>(path, options = {}) {
      record('DELETE', path, options);
      return undefined as T;
    },
  };
}

/** patch 只能从外部注入一次错误；用一个可变盒子让测试控制“第一次失败”。 */
function failingPatch(calls: Call[]): { client: ApiClient; failNext: (error: ApiError) => void } {
  let nextError: ApiError | undefined;
  const base = clientWith(calls);
  return {
    client: {
      ...base,
      async patch<T>(path: string, body: unknown, options: RequestOptions = {}) {
        calls.push({ method: 'PATCH', path, body, headers: options.headers as Record<string, string> | undefined });
        const error = nextError;
        nextError = undefined;
        if (error) throw error;
        const input = body as { labelIds?: string[]; priority?: string; version: number };
        return {
          ...DETAIL,
          labelIds: input.labelIds ?? DETAIL.labelIds,
          priority: input.priority ?? DETAIL.priority,
          version: input.version + 1,
        } as T;
      },
    },
    failNext(error: ApiError) {
      nextError = error;
    },
  };
}

/**
 * 受控 API：第一次 PATCH 返回 409，并把服务端快照推进到 latest；
 * 之后 refresh 读到 latest，重试的第二次 PATCH 才真正落库。
 */
function conflictClient(
  calls: Call[],
  options: {
    initial: typeof DETAIL;
    latest: typeof DETAIL;
    labels?: LabelRecord[];
    groups?: LabelGroupRecord[];
    otherDetails?: Record<string, typeof DETAIL>;
  },
): ApiClient {
  const base = clientWith(calls);
  const labels = options.labels ?? LABELS;
  const groups = options.groups ?? [];
  let current = { ...options.initial };
  let conflictUsed = false;
  return {
    ...base,
    async get<T>(path, opts = {}) {
      calls.push({ method: 'GET', path, body: opts.body, headers: opts.headers as Record<string, string> | undefined });
      const detailMatch = /^\/api\/issues\/([^/?]+)$/.exec(path);
      if (detailMatch) {
        const id = decodeURIComponent(detailMatch[1]);
        if (id === current.id) return { ...current } as T;
        const other = options.otherDetails?.[id];
        if (other) return { ...other } as T;
      }
      if (path.startsWith('/api/label-groups')) return { items: groups } as T;
      if (path.startsWith('/api/labels')) return { items: labels } as T;
      if (path === `/api/issues/${current.id}/labels`) return { items: labels } as T;
      return { items: [] } as T;
    },
    async patch<T>(path, body, opts = {}) {
      calls.push({ method: 'PATCH', path, body, headers: opts.headers as Record<string, string> | undefined });
      const input = body as { labelIds?: string[]; priority?: string; version: number };
      if (!conflictUsed) {
        conflictUsed = true;
        current = { ...options.latest };
        throw new ApiError({ status: 409, code: 'CONFLICT', message: '版本冲突', retryable: false });
      }
      current = {
        ...current,
        labelIds: input.labelIds ?? current.labelIds,
        priority: input.priority ?? current.priority,
        version: input.version + 1,
      };
      return { ...current } as T;
    },
  };
}

const settle = (ms = 120) => new Promise((resolve) => setTimeout(resolve, ms));

test('详情按名称搜索/回车选标签，PATCH 带 version 并把服务端 labelIds 回传', async (t) => {
  const { dom, container, root, act, createElement, IssueDetail } = await setup(t);
  const calls: Call[] = [];
  const saved: Array<Record<string, unknown>> = [];
  const api = clientWith(calls);

  await act(async () => {
    root.render(
      createElement(IssueDetail, {
        issue: { ...DETAIL, assignee: null },
        api,
        onClose: () => {},
        onSaved: (next: Record<string, unknown>) => saved.push(next),
      }),
    );
    await settle();
  });

  assert.equal(container.querySelector('input[aria-label="标签"]'), null, '不再要求手工输入 ID');
  assert.match(container.textContent ?? '', /缺陷/, '历史标签按名称显示');
  const toggle = container.querySelector<HTMLButtonElement>('[data-testid="detail-label-toggle"]');
  assert.ok(toggle);
  await act(async () => {
    toggle!.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true }));
  });
  const search = container.querySelector<HTMLInputElement>('[data-testid="detail-label-search"]');
  assert.ok(search);
  const setValue = Object.getOwnPropertyDescriptor(dom.window.HTMLInputElement.prototype, 'value')!.set!;
  await act(async () => {
    setValue.call(search!, '前端');
    search!.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
  });
  const option = container.querySelector<HTMLInputElement>('[data-testid="detail-label-option-label-b"]');
  assert.ok(option, '按名称过滤后应出现候选');
  await act(async () => {
    search!.dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
  });
  assert.equal(option!.checked, true, '搜索框回车应选中第一个匹配项');
  await act(async () => {
    container.querySelector<HTMLButtonElement>('.label-popover__save')!.click();
    await settle();
  });

  const write = calls.find((call) => call.method === 'PATCH' && call.path === '/api/issues/issue-x');
  assert.ok(write, '应发出 PATCH');
  assert.deepEqual(write!.body, { labelIds: ['label-a', 'label-b'], version: 1 });
  assert.deepEqual(saved.at(-1)?.['labelIds'], ['label-a', 'label-b'], 'onSaved 必须带服务端标签真值');
  assert.equal(saved.at(-1)?.['version'], 2);

  await act(async () => root.unmount());
});

test('优先级 PATCH 保留枚举/清空通道，失败给出可重试按钮', async (t) => {
  const { dom, container, root, act, createElement, IssueDetail } = await setup(t);
  const calls: Call[] = [];
  const { client, failNext } = failingPatch(calls);

  await act(async () => {
    root.render(createElement(IssueDetail, { issue: { ...DETAIL, assignee: null }, api: client, onClose: () => {} }));
    await settle();
  });

  const priority = container.querySelector<HTMLSelectElement>('select[aria-label="优先级"]');
  assert.ok(priority);
  const selectValue = Object.getOwnPropertyDescriptor(dom.window.HTMLSelectElement.prototype, 'value')!.set!;
  failNext(new ApiError({ status: 500, code: 'SERVER_ERROR', message: '注入失败', retryable: true }));
  await act(async () => {
    selectValue.call(priority!, 'high');
    priority!.dispatchEvent(new dom.window.Event('change', { bubbles: true }));
    await settle();
  });
  assert.match(container.querySelector('[data-testid="detail-error"]')?.textContent ?? '', /注入失败.*重试/);
  const retry = container.querySelector<HTMLButtonElement>('[data-testid="detail-retry"]');
  assert.ok(retry, '失败后应提供重试入口');
  await act(async () => {
    retry!.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true }));
    await settle();
  });
  const writes = calls.filter((call) => call.method === 'PATCH' && call.path === '/api/issues/issue-x');
  assert.equal(writes.length, 2);
  assert.deepEqual(writes.map((call) => call.body), [
    { priority: 'high', version: 1 },
    { priority: 'high', version: 1 },
  ]);
  assert.equal(container.querySelector('[data-testid="detail-error"]'), null);

  await act(async () => root.unmount());
});

test('优先级可清空为 none：保留枚举值并把服务端结果回写来源列表', async (t) => {
  const { dom, container, root, act, createElement, IssueDetail } = await setup(t);
  const calls: Call[] = [];
  const saved: Array<Record<string, unknown>> = [];
  await act(async () => {
    root.render(
      createElement(IssueDetail, {
        issue: { ...DETAIL, assignee: null },
        api: clientWith(calls),
        onClose: () => {},
        onSaved: (next: Record<string, unknown>) => saved.push(next),
      }),
    );
    await settle();
  });

  const priority = container.querySelector<HTMLSelectElement>('select[aria-label="优先级"]')!;
  const selectValue = Object.getOwnPropertyDescriptor(dom.window.HTMLSelectElement.prototype, 'value')!.set!;
  await act(async () => {
    selectValue.call(priority, 'high');
    priority.dispatchEvent(new dom.window.Event('change', { bubbles: true }));
    await settle();
  });
  await act(async () => {
    selectValue.call(priority, 'none');
    priority.dispatchEvent(new dom.window.Event('change', { bubbles: true }));
    await settle();
  });

  const writes = calls.filter((call) => call.method === 'PATCH' && call.path === '/api/issues/issue-x');
  assert.deepEqual(writes.map((call) => call.body), [
    { priority: 'high', version: 1 },
    { priority: 'none', version: 2 },
  ]);
  assert.equal(saved.at(-1)?.['priority'], 'none', '清空值必须回写，不保留上一次优先级');

  await act(async () => root.unmount());
});

test('详情可移除标签，最后一个移除后写入空数组并立即呈现空态', async (t) => {
  const { dom, container, root, act, createElement, IssueDetail } = await setup(t);
  const calls: Call[] = [];
  const saved: Array<Record<string, unknown>> = [];
  await act(async () => {
    root.render(
      createElement(IssueDetail, {
        issue: { ...DETAIL, assignee: null },
        api: clientWith(calls),
        onClose: () => {},
        onSaved: (next: Record<string, unknown>) => saved.push(next),
      }),
    );
    await settle();
  });

  const remove = container.querySelector<HTMLButtonElement>('[data-testid="detail-label-remove-label-a"]');
  assert.ok(remove, '当前标签应有独立移除入口');
  await act(async () => {
    remove!.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true }));
    await settle();
  });

  const write = calls.find((call) => call.method === 'PATCH' && call.path === '/api/issues/issue-x');
  assert.deepEqual(write?.body, { labelIds: [], version: 1 });
  assert.deepEqual(saved.at(-1)?.['labelIds'], []);
  assert.match(container.querySelector('[data-testid="detail-label-values"]')?.textContent ?? '', /暂无标签/);

  await act(async () => root.unmount());
});

test('409 后重试只重放本次差量：删除 A 不删掉同事新增的 B', async (t) => {
  const { dom, container, root, act, createElement, IssueDetail } = await setup(t);
  const calls: Call[] = [];
  const saved: Array<Record<string, unknown>> = [];
  const api = conflictClient(calls, {
    initial: { ...DETAIL, labelIds: ['label-a'], version: 1 },
    latest: { ...DETAIL, labelIds: ['label-a', 'label-b'], version: 2 },
  });

  await act(async () => {
    root.render(
      createElement(IssueDetail, {
        issue: { ...DETAIL, labelIds: ['label-a'], version: 1, assignee: null },
        api,
        onClose: () => {},
        onSaved: (next: Record<string, unknown>) => saved.push(next),
      }),
    );
    await settle();
  });

  const remove = container.querySelector<HTMLButtonElement>('[data-testid="detail-label-remove-label-a"]');
  assert.ok(remove, '初始应显示可移除的 A 标签');
  await act(async () => {
    remove!.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true }));
    await settle(180);
  });
  assert.match(container.querySelector('[data-testid="detail-error"]')?.textContent ?? '', /已被其他人修改/);
  const retry = container.querySelector<HTMLButtonElement>('[data-testid="detail-retry"]');
  assert.ok(retry, '刷新到最新快照后应出现重试');

  await act(async () => {
    retry!.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true }));
    await settle();
  });

  const writes = calls.filter((call) => call.method === 'PATCH' && call.path === '/api/issues/issue-x');
  assert.deepEqual(writes.map((call) => call.body), [
    { labelIds: [], version: 1 },
    { labelIds: ['label-b'], version: 2 },
  ]);
  assert.deepEqual(saved.at(-1)?.['labelIds'], ['label-b'], '来源列表应收到服务端最新标签真值');
  assert.equal(saved.at(-1)?.['version'], 3);
  const shown = container.querySelector('[data-testid="detail-label-values"]')?.textContent ?? '';
  assert.doesNotMatch(shown, /缺陷/, 'A 应被移除');
  assert.match(shown, /前端/, '同事新增的 B 必须保留');

  await act(async () => root.unmount());
});

test('互斥组冲突重试明确保留用户选择，不保留同事后来加入的同组标签', async (t) => {
  const { dom, container, root, act, createElement, IssueDetail } = await setup(t);
  const calls: Call[] = [];
  const saved: Array<Record<string, unknown>> = [];
  const labels: LabelRecord[] = [
    { ...LABELS[0], id: 'label-a', name: '缺陷', groupId: 'group-x', isExclusive: true },
    { ...LABELS[1], id: 'label-b', name: '前端', groupId: null, isExclusive: false },
    { ...LABELS[1], id: 'label-c', name: '阻塞', groupId: 'group-x', isExclusive: true },
    { ...LABELS[1], id: 'label-d', name: '待复核', groupId: 'group-x', isExclusive: true },
  ];
  const groups: LabelGroupRecord[] = [
    {
      id: 'group-x',
      name: '严重度',
      teamId: 'team-a',
      position: 0,
      isExclusive: true,
      isActive: true,
      replacesGroupId: null,
      labelCount: 3,
      source: 'team',
      createdAt: '',
      updatedAt: '',
      version: 1,
    },
  ];
  const api = conflictClient(calls, {
    initial: { ...DETAIL, labelIds: ['label-a'], version: 1 },
    latest: { ...DETAIL, labelIds: ['label-a', 'label-d'], version: 2 },
    labels,
    groups,
  });

  await act(async () => {
    root.render(
      createElement(IssueDetail, {
        issue: { ...DETAIL, labelIds: ['label-a'], version: 1, assignee: null },
        api,
        onClose: () => {},
        onSaved: (next: Record<string, unknown>) => saved.push(next),
      }),
    );
    await settle();
  });

  const toggle = container.querySelector<HTMLButtonElement>('[data-testid="detail-label-toggle"]')!;
  await act(async () => {
    toggle.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true }));
  });
  const search = container.querySelector<HTMLInputElement>('[data-testid="detail-label-search"]')!;
  const setValue = Object.getOwnPropertyDescriptor(dom.window.HTMLInputElement.prototype, 'value')!.set!;
  await act(async () => {
    setValue.call(search, '阻塞');
    search.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
  });
  const option = container.querySelector<HTMLInputElement>('[data-testid="detail-label-option-label-c"]');
  assert.ok(option, '按名称应找到互斥组内的 C');
  await act(async () => {
    search.dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
  });
  assert.equal(option!.checked, true, '互斥组内应从 A 切到 C');
  await act(async () => {
    container.querySelector<HTMLButtonElement>('.label-popover__save')!.dispatchEvent(
      new dom.window.MouseEvent('click', { bubbles: true }),
    );
    await settle(180);
  });

  const retry = container.querySelector<HTMLButtonElement>('[data-testid="detail-retry"]');
  assert.ok(retry);
  await act(async () => {
    retry!.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true }));
    await settle();
  });

  const writes = calls.filter((call) => call.method === 'PATCH' && call.path === '/api/issues/issue-x');
  assert.deepEqual(writes.map((call) => call.body), [
    { labelIds: ['label-c'], version: 1 },
    { labelIds: ['label-c'], version: 2 },
  ]);
  assert.deepEqual(saved.at(-1)?.['labelIds'], ['label-c']);
  assert.equal(saved.at(-1)?.['version'], 3);
  const shown = container.querySelector('[data-testid="detail-label-values"]')?.textContent ?? '';
  assert.match(shown, /阻塞/, '用户选择的 C 必须保留');
  assert.doesNotMatch(shown, /待复核/, '同事后来加入的同组 D 不得取代用户选择');

  await act(async () => root.unmount());
});

test('切换事项后清除旧事项的重试状态，不能把旧 PATCH 打到新事项', async (t) => {
  const { dom, container, root, act, createElement, IssueDetail } = await setup(t);
  const calls: Call[] = [];
  const api = conflictClient(calls, {
    initial: { ...DETAIL, priority: 'none', version: 1 },
    latest: { ...DETAIL, priority: 'medium', version: 2 },
    otherDetails: {
      'issue-y': { ...DETAIL, id: 'issue-y', identifier: 'DCL-99', labelIds: [], priority: 'none', version: 1 },
    },
  });

  await act(async () => {
    root.render(
      createElement(IssueDetail, {
        issue: { ...DETAIL, assignee: null },
        api,
        onClose: () => {},
      }),
    );
    await settle();
  });
  const priority = container.querySelector<HTMLSelectElement>('select[aria-label="优先级"]')!;
  const selectValue = Object.getOwnPropertyDescriptor(dom.window.HTMLSelectElement.prototype, 'value')!.set!;
  await act(async () => {
    selectValue.call(priority, 'high');
    priority.dispatchEvent(new dom.window.Event('change', { bubbles: true }));
    await settle(180);
  });
  assert.ok(container.querySelector('[data-testid="detail-retry"]'), '冲突后应先出现重试');

  await act(async () => {
    root.render(
      createElement(IssueDetail, {
        issue: { ...DETAIL, id: 'issue-y', identifier: 'DCL-99', labelIds: [], priority: 'none', version: 1, assignee: null },
        api,
        onClose: () => {},
      }),
    );
    await settle();
  });

  assert.equal(container.querySelector('[data-testid="detail-retry"]'), null, '切到新事项后旧重试入口应消失');
  assert.ok(calls.some((call) => call.path === '/api/issues/issue-y'), '新事项应重新读取');
  assert.equal(calls.filter((call) => call.method === 'PATCH').length, 1, '旧 PATCH 不得打到新事项');

  await act(async () => root.unmount());
});

test('409 冲突先重读服务端，再允许按最新值重试', async (t) => {
  const { dom, container, root, act, createElement, IssueDetail } = await setup(t);
  const calls: Call[] = [];
  const { client, failNext } = failingPatch(calls);
  failNext(new ApiError({ status: 409, code: 'CONFLICT', message: '版本冲突', retryable: false }));

  await act(async () => {
    root.render(createElement(IssueDetail, { issue: { ...DETAIL, assignee: null }, api: client, onClose: () => {} }));
    await settle();
  });
  const priority = container.querySelector<HTMLSelectElement>('select[aria-label="优先级"]')!;
  const selectValue = Object.getOwnPropertyDescriptor(dom.window.HTMLSelectElement.prototype, 'value')!.set!;
  await act(async () => {
    selectValue.call(priority, 'low');
    priority.dispatchEvent(new dom.window.Event('change', { bubbles: true }));
    await settle(120);
  });
  const reads = calls.filter((call) => call.method === 'GET' && call.path === '/api/issues/issue-x');
  assert.ok(reads.length >= 2, '409 后必须重读详情');
  assert.match(container.textContent ?? '', /已被其他人修改.*重试/);

  await act(async () => root.unmount());
});
