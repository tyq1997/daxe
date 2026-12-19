import { emitWeb } from './emit-web.ts';
/**
 * TAN-11008 返修④：同一个详情实例从 A 事项切到 B 事项。
 *
 * 覆盖审核意见：
 * - 首轮读取（GET /api/issues/:id + 子事项/关系）带 B 的实际团队，不带 A 的团队；
 * - 搜索选择器（IssuePicker）首轮搜索带 B 的团队；
 * - 关系/子事项写入带 B 的团队与 B 的 issueId；
 * - A 的迟到响应被丢弃，不能覆盖 B 的记录。
 */
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import test, { type TestContext } from 'node:test';
import { JSDOM } from 'jsdom';
import type { ApiClient, RequestOptions } from '../src/lib/api.ts';
import { ACCESS_TOKEN_KEY } from '../src/features/auth/session.ts';

interface RecordedCall {
  method: string;
  path: string;
  headers: Record<string, string>;
  query?: Record<string, string | number | boolean | null | undefined>;
  body?: unknown;
}

function issueRow(id: string, identifier: string, teamId: string) {
  return {
    id,
    identifier,
    title: `${identifier} 标题`,
    state: 'todo',
    priority: 'medium',
    labelIds: [] as string[],
    assignee: null,
    teamId,
    updatedAt: '2026-12-03T00:00:00.000Z',
    createdAt: '2026-12-03T00:00:00.000Z',
    version: 1,
  };
}

/** 只 emit 一次，避免每个用例重复 tsc 编译耗尽内存。 */
let compiled: Promise<string> | null = null;
async function ensureCompiled(): Promise<string> {
  compiled ??= (async () => {
    const ts = await import('typescript');
    const outDir = mkdtempSync(join(process.cwd(), 'apps/web/.tmp-switch-'));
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
  g['IS_REACT_ACT_ENVIRONMENT'] = true;
  Object.defineProperty(globalThis, 'location', { value: dom.window.location, configurable: true });
  Object.defineProperty(globalThis, 'navigator', { value: dom.window.navigator, configurable: true });
  // 详情写入走登录会话：注入 client 的团队头只在 JWT 存在时添加。
  dom.window.localStorage.setItem(ACCESS_TOKEN_KEY, 'jwt-token');
  g['localStorage'] = dom.window.localStorage;

  const outDir = await ensureCompiled();
  const { createRoot } = await import('react-dom/client');
  const { act, createElement } = await import('react');
  const { IssueDetail } = await import(pathToFileURL(join(outDir, 'features/issues/IssueDetail.js')).href);
  const container = dom.window.document.getElementById('root')!;
  const root = createRoot(container);
  return { dom, container, root, act, createElement, IssueDetail };
}

/** 记录每次请求；GET 详情按事项返回不同标题，便于验证旧响应是否被丢弃。 */
function recordingClient(calls: RecordedCall[], delayFor?: (path: string) => number): ApiClient {
  const record = (method: string, path: string, options: RequestOptions = {}): RecordedCall => {
    const call: RecordedCall = {
      method,
      path,
      headers: { ...(options.headers ?? {}) },
      ...(options.query ? { query: options.query } : {}),
      ...(options.body !== undefined ? { body: options.body } : {}),
    };
    calls.push(call);
    return call;
  };
  const respond = async <T,>(path: string, value: T): Promise<T> => {
    const wait = delayFor?.(path) ?? 0;
    if (wait > 0) await new Promise((resolve) => setTimeout(resolve, wait));
    return value;
  };
  const detail = (path: string): Record<string, unknown> => {
    const id = path.split('/').pop();
    const identifier = id === 'issue-a' ? 'AAA-1' : id === 'issue-b' ? 'BBB-2' : 'UNK';
    return {
      id,
      identifier,
      title: `${identifier} 详情标题`,
      description: '',
      state: 'todo',
      priority: 'medium',
      assigneeType: null,
      assigneeId: null,
      projectId: null,
      teamId: id === 'issue-a' ? 'team-a' : 'team-b',
      milestoneId: null,
      parentId: null,
      estimate: null,
      dueAt: null,
      updatedAt: '2026-12-03T00:00:00.000Z',
      version: 1,
    };
  };
  const api: ApiClient = {
    async request<T>(path, options = {}) {
      record('REQUEST', path, options);
      return respond(path, { items: [] } as T);
    },
    async get<T>(path, options = {}) {
      record('GET', path, options);
      if (/^\/api\/issues\/[^/]+$/.test(path)) return respond(path, detail(path) as T);
      if (path === '/api/issues' && options.query?.['search']) {
        return respond(path, { items: [issueRow('issue-c', 'CCC-3', 'team-b')] } as T);
      }
      return respond(path, { items: [] } as T);
    },
    async post<T>(path, body, options = {}) {
      record('POST', path, { ...options, body });
      return respond(path, {} as T);
    },
    async patch<T>(path, body, options = {}) {
      record('PATCH', path, { ...options, body });
      return respond(path, detail(path) as T);
    },
    async put<T>(path, body, options = {}) {
      record('PUT', path, { ...options, body });
      return respond(path, {} as T);
    },
    async delete<T>(path, options = {}) {
      record('DELETE', path, options);
      return respond(path, undefined as T);
    },
  };
  return api;
}

const settle = (ms = 120) => new Promise((resolve) => setTimeout(resolve, ms));

test('A→B 首轮读取/搜索/关系/子事项均带 B 实际团队，旧响应被丢弃', async (t) => {
  const { dom, container, root, act, createElement, IssueDetail } = await setup(t);
  const calls: RecordedCall[] = [];
  // A 的详情读取故意延迟，制造切到 B 后才返回的旧响应。
  const api = recordingClient(calls, (path) => (path.endsWith('/issue-a') ? 260 : 0));
  const a = issueRow('issue-a', 'AAA-1', 'team-a');
  const b = issueRow('issue-b', 'BBB-2', 'team-b');

  await act(async () => {
    root.render(createElement(IssueDetail, { issue: a, api, onClose: () => {} }));
    await settle(40);
  });

  // 切到跨团队事项 B（复用同一个详情实例）。
  await act(async () => {
    root.render(createElement(IssueDetail, { issue: b, api, onClose: () => {} }));
    await settle(60);
  });

  // 首轮读取：B 的详情/子事项/关系请求都带 team-b，不带 team-a。
  const bDetailReads = calls.filter(
    (call) => call.method === 'GET' && call.path === '/api/issues/issue-b',
  );
  assert.ok(bDetailReads.length >= 1, '应发起 B 的详情首轮读取');
  assert.ok(
    bDetailReads.every((call) => call.headers['x-daex-team'] === 'team-b'),
    'B 的首轮读取必须带 team-b',
  );
  const bSubtaskReads = calls.filter(
    (call) => call.method === 'GET' && call.path === '/api/issues' && call.query?.['parentId'] === 'issue-b',
  );
  assert.ok(bSubtaskReads.length >= 1, '应发起 B 的子事项读取');
  assert.ok(bSubtaskReads.every((call) => call.headers['x-daex-team'] === 'team-b'), 'B 子事项读取带 team-b');
  const bRelationReads = calls.filter(
    (call) => call.method === 'GET' && call.path === '/api/issues/issue-b/relations',
  );
  assert.ok(bRelationReads.length >= 1, '应发起 B 的关系读取');
  assert.ok(bRelationReads.every((call) => call.headers['x-daex-team'] === 'team-b'), 'B 关系读取带 team-b');

  // 旧 A 响应迟到：面板不能显示 A 的编号/标题。
  await settle(300);
  await act(async () => {
    await settle(10);
  });
  const detailPanel = container.querySelector('[data-testid="issue-detail"]');
  assert.ok(detailPanel);
  assert.match(detailPanel.textContent ?? '', /BBB-2/, '详情应停留在 B');
  assert.doesNotMatch(detailPanel.textContent ?? '', /AAA-1/, 'A 的迟到响应不得覆盖 B');

  // 搜索选择器：触发关系选择器的搜索，首轮搜索带 team-b。
  const relationSearch = container.querySelector<HTMLInputElement>(
    '[data-testid="relation-issue-picker"] input[type="search"]',
  );
  assert.ok(relationSearch, '应渲染关系搜索选择器');
  await act(async () => {
    const setValue = Object.getOwnPropertyDescriptor(dom.window.HTMLInputElement.prototype, 'value')?.set;
    setValue?.call(relationSearch, 'CCC');
    relationSearch.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
    await settle(320);
  });
  const searchCalls = calls.filter(
    (call) => call.method === 'GET' && call.path === '/api/issues' && call.query?.['search'] === 'CCC',
  );
  assert.ok(searchCalls.length >= 1, '应发起搜索请求');
  assert.ok(
    searchCalls.every((call) => call.headers['x-daex-team'] === 'team-b'),
    'B 的选择器首轮搜索必须带 team-b',
  );

  // 子事项写入：新建子事项带 team-b + parentId=issue-b。
  const subtaskInput = container.querySelector<HTMLInputElement>('[data-testid="subtask-create-input"]');
  if (subtaskInput) {
    await act(async () => {
      subtaskInput.value = 'B 的子事项';
      subtaskInput.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
      subtaskInput.closest('form')?.dispatchEvent(new dom.window.Event('submit', { bubbles: true, cancelable: true }));
      await settle(60);
    });
    const createSubtask = calls.find(
      (call) => call.method === 'POST' && call.path === '/api/issues' && (call.body as { parentId?: string })?.parentId === 'issue-b',
    );
    assert.ok(createSubtask, '新建子事项请求应绑定 issue-b');
    assert.equal((createSubtask as RecordedCall).headers['x-daex-team'], 'team-b');
  }

  // 先选中搜索结果，再在 B 的作用域下 POST 关系，带 team-b 与 issue-b。
  const option = container.querySelector<HTMLButtonElement>(
    '[data-testid="relation-issue-picker-option-CCC-3"]',
  );
  assert.ok(option, '搜索结果应可选; picker=' + (container.querySelector('[data-testid="relation-issue-picker"]')?.textContent ?? ''));
  await act(async () => {
    option.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true }));
    await settle(30);
  });
  await act(async () => {
    const addButton = container.querySelector<HTMLButtonElement>('[data-testid="relation-add"]');
    assert.ok(addButton);
    addButton.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true }));
    await settle(60);
  });
  const addRelation = calls.find(
    (call) => call.method === 'POST' && call.path === '/api/issues/issue-b/relations',
  );
  assert.ok(addRelation, '新增关系应绑定到 B');
  assert.equal((addRelation as RecordedCall).headers['x-daex-team'], 'team-b');

  await act(async () => root.unmount());
});
