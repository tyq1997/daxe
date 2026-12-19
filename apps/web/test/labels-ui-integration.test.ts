import { emitWeb } from './emit-web.ts';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import test, { type TestContext } from 'node:test';
import { JSDOM } from 'jsdom';
import { buildApp } from '../../server/src/app.ts';
import { closeDatabase, openDatabase } from '../../server/src/db/client.ts';
import { migrateDatabase } from '../../server/src/db/migrate.ts';
import { teams } from '../../server/src/db/schema.ts';
import { createApiClient } from '../src/lib/api.ts';
import { createLabelApi } from '../src/features/labels/api.ts';
import { createIssueApi, type IssueRecord } from '../src/features/issues/issues-api.ts';
import { IssuePageController } from '../src/features/labels/page-controller.ts';

const AUTH = 'test-token';

function tempDb(t: TestContext): string {
  const dir = mkdtempSync(join(tmpdir(), 'daex-labels-ui-'));
  t.after(() => {
    try {
      rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
    } catch {
      // 临时目录残留不影响判定
    }
  });
  const path = join(dir, 'daex.db');
  const handle = openDatabase(path);
  migrateDatabase(handle);
  handle.db.insert(teams).values({ id: 'team-dcl', name: 'Daex', key: 'DCL' }).run();
  // 本地静态 token 模式同样走团队门禁：local-user 需是 team-dcl 的 owner。
  const now = '2025-01-01T00:00:00.000Z';
  handle.sqlite
    .prepare(
      `INSERT OR IGNORE INTO users (id, email, name, password_hash, created_at, updated_at)
       VALUES ('local-user','local@example.com','Local','x',?,?)`,
    )
    .run(now, now);
  handle.sqlite
    .prepare(
      `INSERT OR IGNORE INTO memberships (team_id, user_id, role, created_at, updated_at)
       VALUES ('team-dcl','local-user','owner',?,?)`,
    )
    .run(now, now);
  handle.sqlite
    .prepare("UPDATE memberships SET role = 'owner' WHERE team_id = 'team-dcl' AND user_id = 'local-user'")
    .run();
  closeDatabase(handle);
  return path;
}

/** 把 Fastify inject 包成 fetch：让浏览器端 ApiClient 真的打到 Fastify 路由。 */
function injectFetch(app: ReturnType<typeof buildApp>): typeof fetch {
  return (async (input: string | URL | Request, init: RequestInit = {}) => {
    const url =
      typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    const headers: Record<string, string> = { 'x-daex-token': AUTH };
    for (const [key, value] of Object.entries((init.headers ?? {}) as Record<string, string>)) {
      if (key.toLowerCase() !== 'x-daex-token') headers[key] = String(value);
    }
    const response = await app.inject({
      method: (init.method ?? 'GET') as 'GET',
      url,
      headers,
      ...(init.body ? { payload: init.body as string } : {}),
    });
    const body = response.statusCode === 204 || response.statusCode === 205 ? null : response.body;
    return new Response(body, {
      status: response.statusCode,
      headers: { 'content-type': String(response.headers['content-type'] ?? 'application/json') },
    });
  }) as unknown as typeof fetch;
}

async function setup(t: TestContext) {
  const path = tempDb(t);
  const app = buildApp({ env: { AUTH_TOKEN: AUTH, LOG_LEVEL: 'silent', DAEX_DB_PATH: path } });
  t.after(async () => {
    await app.close();
  });

  const client = createApiClient({ fetchImpl: injectFetch(app), retries: 0 });
  const labelsApi = createLabelApi({ client });
  const issuesApi = createIssueApi({ client });

  const issueRes = await app.inject({
    method: 'POST',
    url: '/api/issues',
    headers: { 'x-daex-token': AUTH },
    payload: { teamId: 'team-dcl', title: '真实 issue' },
  });
  assert.equal(issueRes.statusCode, 201, issueRes.body);
  const issue = issueRes.json() as { id: string; identifier: string; version: number };

  return { app, labelsApi, issuesApi, issue };
}

function controllerFor(deps: {
  labelsApi: ReturnType<typeof createLabelApi>;
  issuesApi: ReturnType<typeof createIssueApi>;
}): IssuePageController {
  return new IssuePageController({
    issuesApi: deps.issuesApi,
    labelsApi: deps.labelsApi,
    onState: () => undefined,
    onError: () => undefined,
  });
}

test('启动加载走真实 API：GET /api/issues（listAll）+ /api/labels，行内保留 DCL 编号', async (t) => {
  const { app, labelsApi, issuesApi, issue } = await setup(t);
  await labelsApi.create({ name: 'frontend', color: '#5E6AD2' });
  const controller = controllerFor({ labelsApi, issuesApi });

  const state = await controller.load();
  assert.equal(state.offline, false);
  assert.equal(state.issues.length, 1);
  assert.equal(state.issues[0]?.id, issue.id);
  assert.equal(state.issues[0]?.identifier, 'DCL-1', '必须保留人类可读编号');
  assert.equal(state.labels[0]?.name, 'frontend');

  const server = await app.inject({
    method: 'GET',
    url: '/api/labels',
    headers: { 'x-daex-token': AUTH },
  });
  assert.equal((server.json().items as unknown[]).length, 1);
});

test('已打开的事项页刷新时会读取轮巡写入的新状态和版本', async (t) => {
  const { app, labelsApi, issuesApi, issue } = await setup(t);
  const controller = controllerFor({ labelsApi, issuesApi });
  await controller.load();
  const initial = controller.getState().issues[0];
  const changed = await app.inject({ method: 'PATCH', url: '/api/issues/' + issue.id,
    headers: { 'x-daex-token': AUTH }, payload: { state: 'in_progress', version: issue.version } });
  assert.equal(changed.statusCode, 200, changed.body);
  assert.equal(controller.getState().issues[0], initial);
  await controller.refreshIssues(new AbortController().signal);
  const refreshed = controller.getState().issues[0];
  assert.equal(refreshed?.state, 'in_progress');
  assert.equal(refreshed?.version, changed.json().version);
});

test('新建/删除标签通过 /api/labels 落库（刷新后仍在）', async (t) => {
  const { app, labelsApi, issuesApi, issue } = await setup(t);
  const controller = controllerFor({ labelsApi, issuesApi });
  await controller.load();

  const created = await controller.createLabel('P0', '#EB5757');
  assert.ok(created, '新建应返回服务端标签');

  const afterCreate = await app.inject({
    method: 'GET',
    url: '/api/labels',
    headers: { 'x-daex-token': AUTH },
  });
  assert.deepEqual(
    (afterCreate.json().items as Array<{ name: string }>).map((item) => item.name),
    ['P0'],
  );

  const updated = await controller.updateLabel(created!.id, 'P0-urgent', '#F2994A');
  assert.ok(updated, '编辑应返回更新后的标签');
  assert.equal(updated!.name, 'P0-urgent');
  assert.equal(updated!.color, '#F2994A');
  const afterUpdate = await app.inject({
    method: 'GET',
    url: '/api/labels',
    headers: { 'x-daex-token': AUTH },
  });
  assert.deepEqual(
    (afterUpdate.json().items as Array<{ name: string; color: string }>).map((item) => `${item.name}:${item.color}`),
    ['P0-urgent:#F2994A'],
  );

  assert.equal(await controller.setIssueLabels(issue.id, [created!.id]), true);
  assert.equal(await controller.deleteLabel(created!.id), true);
  const afterDelete = await app.inject({
    method: 'GET',
    url: `/api/issues/${issue.id}/labels`,
    headers: { 'x-daex-token': AUTH },
  });
  assert.deepEqual(afterDelete.json().items, []);
});

test('popover 保存调 PUT /api/issues/:id/labels；失败不改本地状态并提示', async (t) => {
  const { app, labelsApi, issuesApi, issue } = await setup(t);
  const label = await labelsApi.create({ name: 'bug', color: '#EB5757' });
  const errors: string[] = [];
  const controller = new IssuePageController({
    issuesApi,
    labelsApi,
    onState: () => undefined,
    onError: (message) => errors.push(message),
  });
  await controller.load();

  assert.equal(await controller.setIssueLabels(issue.id, [label.id]), true);
  const before = controller.getState().issues[0]?.labels;
  assert.equal(await controller.setIssueLabels(issue.id, ['label-missing']), false);
  assert.deepEqual(controller.getState().issues[0]?.labels, before, '失败必须回滚');
  assert.equal(errors.length, 1);

  const serverLabels = await app.inject({
    method: 'GET',
    url: `/api/issues/${issue.id}/labels`,
    headers: { 'x-daex-token': AUTH },
  });
  assert.deepEqual(
    (serverLabels.json().items as Array<{ id: string }>).map((item) => item.id),
    [label.id],
  );
});

test('优先级 PATCH 带 version 落库；陈旧 version 409 时回滚并刷新', async (t) => {
  const { app, labelsApi, issuesApi, issue } = await setup(t);
  const errors: string[] = [];
  const controller = new IssuePageController({
    issuesApi,
    labelsApi,
    onState: () => undefined,
    onError: (message) => errors.push(message),
  });
  await controller.load();

  assert.equal(await controller.setPriority(issue.id, issue.version, 'urgent'), true);
  const server = await app.inject({
    method: 'GET',
    url: `/api/issues/${issue.id}`,
    headers: { 'x-daex-token': AUTH },
  });
  assert.equal(server.json().priority, 'urgent');
  assert.equal(server.json().version, 2);
  assert.equal(controller.getState().issues[0]?.priority, 'urgent');

  await app.inject({
    method: 'PATCH',
    url: `/api/issues/${issue.id}`,
    headers: { 'x-daex-token': AUTH },
    payload: { version: 2, priority: 'low' },
  });
  assert.equal(await controller.setPriority(issue.id, 2, 'none'), false);
  assert.ok(
    errors.some((message) => message.includes('版本冲突')),
    errors.join('|'),
  );
  assert.equal(controller.getState().issues[0]?.priority, 'low');
  assert.equal(controller.getState().issues[0]?.version, 3);
});

test('合并标签：/api/labels/:id/merge 生效，UI 刷新后只剩目标标签', async (t) => {
  const { labelsApi, issuesApi, issue } = await setup(t);
  const source = await labelsApi.create({ name: 'dupe', color: '#F2C94C' });
  const target = await labelsApi.create({ name: 'canonical', color: '#27AE60' });
  await labelsApi.setIssueLabels(issue.id, [source.id]);

  const controller = controllerFor({ labelsApi, issuesApi });
  await controller.load();
  assert.equal(await controller.mergeLabels(source.id, target.id), true);
  assert.deepEqual(
    controller.getState().labels.map((label) => label.name),
    ['canonical'],
  );
  assert.deepEqual(controller.getState().issues[0]?.labels, [target.id]);
});

test('listAll：按 nextCursor 翻完 250 条（3 页），不会只取第一页 100 条', async () => {
  const queries: Array<Record<string, unknown>> = [];
  const pages = [
    { items: Array.from({ length: 100 }, (_, i) => record('DCL-' + (i + 1))), nextCursor: 'c1' },
    { items: Array.from({ length: 100 }, (_, i) => record('DCL-' + (i + 101))), nextCursor: 'c2' },
    { items: Array.from({ length: 50 }, (_, i) => record('DCL-' + (i + 201))), nextCursor: null },
  ];
  let index = 0;
  const client = {
    request: async (_path: string, options: { query?: Record<string, unknown> }) => {
      queries.push(options.query ?? {});
      return pages[Math.min(index++, pages.length - 1)];
    },
  };
  const api = createIssueApi({ client: client as never });
  const all = await api.listAll();
  assert.equal(all.length, 250);
  assert.equal(queries.length, 3);
  assert.equal(queries[0]?.['limit'], 100);
  assert.equal(queries[1]?.['cursor'], 'c1');
  assert.equal(queries[2]?.['cursor'], 'c2');
  assert.equal(all[0]?.identifier, 'DCL-1');
  assert.equal(all[249]?.identifier, 'DCL-250');
});

test('组件接线：列表显示 DCL 编号、优先级 badge、标签 PUT/管理/合并都落 API', async (t) => {
  const { labelsApi, issuesApi, issue } = await setup(t);
  await labelsApi.create({ name: 'frontend', color: '#5E6AD2' });

  const calls: Array<{ method: string; path: string; body?: unknown }> = [];
  const recordingLabels = {
    list: async () => {
      calls.push({ method: 'GET', path: '/api/labels' });
      return labelsApi.list();
    },
    create: async (payload: { name: string; color?: string }) => {
      calls.push({ method: 'POST', path: '/api/labels', body: payload });
      return labelsApi.create(payload);
    },
    update: async (...args: Parameters<typeof labelsApi.update>) => {
      calls.push({ method: 'PATCH', path: '/api/labels/' + args[0], body: args[1] });
      return labelsApi.update(...args);
    },
    remove: async (id: string) => {
      calls.push({ method: 'DELETE', path: '/api/labels/' + id });
      return labelsApi.remove(id);
    },
    merge: async (sourceId: string, targetId: string) => {
      calls.push({
        method: 'POST',
        path: '/api/labels/' + sourceId + '/merge',
        body: { targetId },
      });
      return labelsApi.merge(sourceId, targetId);
    },
    issueLabels: (issueId: string) => labelsApi.issueLabels(issueId),
    setIssueLabels: async (issueId: string, ids: string[]) => {
      calls.push({
        method: 'PUT',
        path: '/api/issues/' + issueId + '/labels',
        body: { labelIds: ids },
      });
      return labelsApi.setIssueLabels(issueId, ids);
    },
  };
  const recordingIssues = {
    listAll: async () => {
      calls.push({ method: 'GET', path: '/api/issues?all=true' });
      return issuesApi.listAll();
    },
    list: (...args: Parameters<typeof issuesApi.list>) => issuesApi.list(...args),
    setPriority: async (id: string, version: number, priority: 'urgent') => {
      calls.push({ method: 'PATCH', path: '/api/issues/' + id, body: { version, priority } });
      return issuesApi.setPriority(id, version, priority);
    },
  };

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
  Object.defineProperty(globalThis, 'navigator', {
    value: dom.window.navigator,
    configurable: true,
  });
  const container = dom.window.document.getElementById('root')!;

  const { createRoot } = await import('react-dom/client');
  const { act } = await import('react');
  const { createElement } = await import('react');

  // node 不能直接 import .tsx：用 TypeScript 编译器 API 就地 emit 到仓库内临时目录再加载。
  const ts = await import('typescript');
  const outDir = mkdtempSync(join(process.cwd(), 'apps/web/.tmp-view-'));
  t.after(() => {
    try {
      rmSync(outDir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
    } catch {
      // 忽略临时目录清理失败
    }
  });
  const configPath = join(process.cwd(), 'apps/web/tsconfig.json');
  const configFile = ts.readConfigFile(configPath, ts.sys.readFile);
  const parsed = ts.parseJsonConfigFileContent(
    configFile.config,
    ts.sys,
    join(process.cwd(), 'apps/web'),
  );
  emitWeb(parsed, outDir);
  const { IssueListView } = await import(
    pathToFileURL(join(outDir, 'features/issues/IssueListView.js')).href
  );

  const root = createRoot(container);
  await act(async () => {
    root.render(
      createElement(IssueListView, {
        labelsApi: recordingLabels as never,
        issuesApi: recordingIssues as never,
        virtualize: false,
      }),
    );
  });
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 80));
  });

  const idCells = [...container.querySelectorAll('.issue-id')].map((el) => el.textContent);
  assert.ok(idCells.includes('DCL-1'), '列表要显示 DCL-1，实际：' + idCells.join(','));
  assert.ok(!idCells.some((text) => text && /^[0-9a-f]{8}$/i.test(text)), '不能显示 UUID 前 8 位');
  assert.ok(
    calls.some((call) => call.path === '/api/issues?all=true'),
    '真实加载必须走 listAll',
  );

  const priorityBadge = container.querySelector('.priority-badge');
  assert.ok(priorityBadge, '优先级 badge 应渲染');

  // 标签 popover：+ → 勾选 → 保存 → PUT
  const editButton = container.querySelector<HTMLButtonElement>('.label-chip--edit');
  assert.ok(editButton, '行内应有标签编辑按钮');
  await act(async () => {
    editButton!.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true }));
  });
  const picker = container.querySelector<HTMLElement>('.label-popover');
  assert.ok(picker, '点击 + 应打开标签 popover');
  const checkbox = picker!.querySelector<HTMLInputElement>('input[type="checkbox"]')!;
  await act(async () => {
    checkbox.click();
  });
  await act(async () => {
    picker!.querySelector<HTMLButtonElement>('.label-popover__save')!.click();
    await new Promise((resolve) => setTimeout(resolve, 60));
  });
  assert.ok(
    calls.some(
      (call) => call.method === 'PUT' && call.path === '/api/issues/' + issue.id + '/labels',
    ),
    '保存标签必须发 PUT',
  );

  // 标签管理：入口 → 新建（POST，原标签不清空）→ 合并按钮 → merge
  const managerButton = [...container.querySelectorAll('button')].find(
    (btn) => btn.textContent === '标签管理',
  );
  assert.ok(managerButton, '应有标签管理入口');
  await act(async () => {
    managerButton!.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true }));
  });
  const form = container.querySelector<HTMLFormElement>('.label-manager__form');
  assert.ok(form, '标签管理面板应出现');
  const nameInput = form!.querySelector<HTMLInputElement>('input[type="text"]')!;
  const valueSetter = Object.getOwnPropertyDescriptor(
    dom.window.HTMLInputElement.prototype,
    'value',
  )!.set!;
  valueSetter.call(nameInput, 'P0');
  await act(async () => {
    nameInput.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
  });
  await act(async () => {
    form!.dispatchEvent(new dom.window.Event('submit', { bubbles: true, cancelable: true }));
    await new Promise((resolve) => setTimeout(resolve, 500));
  });
  assert.ok(
    calls.some((call) => call.method === 'POST' && call.path === '/api/labels'),
    '新建必须发 POST',
  );
  const names = [...container.querySelectorAll('.label-manager__name')].map((el) => el.textContent);
  assert.ok(names.includes('frontend'), '新建后原有标签不能被清空：' + names.join(','));
  assert.ok(names.includes('P0'), '新建标签应出现：' + names.join(','));

  // 编辑标签：名称改写走 PATCH，列表立即显示新名称
  const editToggle = container.querySelector<HTMLButtonElement>('.label-manager__edit-toggle');
  assert.ok(editToggle, '标签管理应有编辑按钮');
  await act(async () => {
    editToggle!.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true }));
  });
  const editInput = container.querySelector<HTMLInputElement>('input[aria-label^="编辑标签名"]');
  assert.ok(editInput, '编辑态应出现名称输入框');
  valueSetter.call(editInput!, 'P0-edited');
  await act(async () => {
    editInput!.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
  });
  await act(async () => {
    container
      .querySelector<HTMLButtonElement>('.label-manager__save')!
      .dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true }));
    await new Promise((resolve) => setTimeout(resolve, 80));
  });
  const rename = calls.find((call) => call.method === 'PATCH' && call.path.startsWith('/api/labels/'));
  assert.ok(rename, '编辑标签必须发 PATCH');
  assert.equal((rename!.body as { name?: string }).name, 'P0-edited');
  assert.ok(
    [...container.querySelectorAll('.label-manager__name')].some((el) => el.textContent === 'P0-edited'),
    '编辑后列表显示新名称',
  );

  const mergeButton = container.querySelector<HTMLButtonElement>('.label-manager__merge');
  assert.ok(mergeButton, '标签管理应有合并按钮');
  const target = container.querySelector<HTMLSelectElement>('.label-manager__merge-target')!;
  const targetId = [...target.options].map((o) => o.value).find(Boolean)!;
  await act(async () => {
    const selectSetter = Object.getOwnPropertyDescriptor(
      dom.window.HTMLSelectElement.prototype,
      'value',
    )!.set!;
    selectSetter.call(target, targetId);
    target.dispatchEvent(new dom.window.Event('change', { bubbles: true }));
    mergeButton!.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true }));
    await new Promise((resolve) => setTimeout(resolve, 80));
  });
  assert.ok(
    calls.some((call) => call.path.endsWith('/merge')),
    '合并必须发 merge',
  );

  await act(async () => {
    root.unmount();
  });
});

function record(identifier: string): IssueRecord {
  return {
    id: 'uuid-' + identifier,
    identifier,
    title: identifier,
    state: 'todo',
    priority: 'none',
    assigneeType: null,
    assigneeId: null,
    labelIds: [],
    version: 1,
  };
}
