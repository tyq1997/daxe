import assert from 'node:assert/strict';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import test from 'node:test';
import { JSDOM } from 'jsdom';
import { flattenTeamTree, SidebarTeamTree } from '../src/components/layout/shell.ts';
import { createTeamsApi, type TeamHierarchy } from '../src/features/teams/api.ts';

function parse(html: string): Document {
  return new JSDOM(`<!doctype html><html><body>${html}</body></html>`).window.document;
}

// ---------------------------------------------------------------- 侧栏层级树

test('flattenTeamTree：父在前、子紧随，深度逐层递增', () => {
  const rows = flattenTeamTree([
    { id: 'root', name: 'Root', key: 'ROOT' },
    { id: 'child', name: 'Child', key: 'CHILD', parentTeamId: 'root' },
    { id: 'grand', name: 'Grand', key: 'GRAND', parentTeamId: 'child' },
    { id: 'other', name: 'Other', key: 'OTHER' },
  ]);
  assert.deepEqual(
    rows.map((row) => `${row.team.id}:${row.depth}`),
    ['root:0', 'child:1', 'grand:2', 'other:0'],
  );
});

test('flattenTeamTree：父团队不可见时按根团队处理，成环不重复渲染', () => {
  const orphan = flattenTeamTree([
    { id: 'child', name: 'Child', key: 'CHILD', parentTeamId: 'hidden' },
    { id: 'a', name: 'A', key: 'A', parentTeamId: 'b' },
    { id: 'b', name: 'B', key: 'B', parentTeamId: 'a' },
  ]);
  assert.deepEqual(orphan.map((row) => row.team.id).sort(), ['a', 'b', 'child']);
  assert.equal(orphan.find((row) => row.team.id === 'child')?.depth, 0);
  // 环里的团队每个只出现一次。
  assert.equal(new Set(orphan.map((row) => row.team.id)).size, orphan.length);
});

test('SidebarTeamTree：按层级缩进并在当前团队上高亮', () => {
  const document = parse(
    SidebarTeamTree(
      [
        { id: 'root', name: '研发', key: 'RD' },
        { id: 'child', name: '前端', key: 'FE', parentTeamId: 'root' },
      ],
      'child',
    ),
  );
  const rows = Array.from(document.querySelectorAll<HTMLElement>('.sidebar-team-tree__row'));
  assert.equal(rows.length, 2);
  assert.equal(rows[0]?.dataset['depth'], '0');
  assert.equal(rows[1]?.dataset['depth'], '1');
  assert.equal(rows[1]?.classList.contains('is-current'), true);
  assert.equal(rows[0]?.classList.contains('is-current'), false);
  assert.equal(rows[1]?.querySelector('.sidebar-team-tree__name')?.textContent, '前端');
});

test('SidebarTeamTree：只有单个根团队时不重复渲染，名称仍做转义', () => {
  assert.equal(SidebarTeamTree([{ id: 'root', name: 'Root', key: 'ROOT' }], 'root'), '');
  const document = parse(SidebarTeamTree([{ id: 'a', name: '<b>A</b>', key: 'A' }, { id: 'b', name: 'B', key: 'B' }], 'a'));
  assert.equal(document.querySelector('b'), null);
  assert.equal(document.querySelector<HTMLElement>('.sidebar-team-tree__name')?.textContent, '<b>A</b>');
});

// ---------------------------------------------------------------- 客户端 API

test('createTeamsApi：层级读写走正确方法与路径', async () => {
  const calls: Array<{ method: string; path: string; body?: unknown }> = [];
  const empty = {
    team: { id: 'team-a', name: 'A', key: 'TA', role: 'owner' as const },
    parent: null,
    ancestors: [],
    children: [],
    depth: 0,
    settings: { inheritStates: false, inheritCycles: false, inheritLabels: false },
    sources: {
      states: { domain: 'states' as const, sourceTeamId: 'team-a', from: null, inherited: false, reason: 'own' as const },
      cycles: { domain: 'cycles' as const, sourceTeamId: 'team-a', from: null, inherited: false, reason: 'own' as const },
      labels: { domain: 'labels' as const, sourceTeamId: 'team-a', from: null, inherited: false, reason: 'own' as const },
    },
    candidates: [],
    permissions: { canEditSettings: true, canChangeParent: true },
  };
  const api = createTeamsApi({
    async get<T>(path: string): Promise<T> {
      calls.push({ method: 'GET', path });
      return empty as T;
    },
    async post<T>(): Promise<T> {
      throw new Error('unexpected post');
    },
    async patch<T>(path: string, body?: unknown): Promise<T> {
      calls.push({ method: 'PATCH', path, body });
      return empty as T;
    },
    async put<T>(path: string, body?: unknown): Promise<T> {
      calls.push({ method: 'PUT', path, body });
      return empty as T;
    },
    async del(): Promise<void> {
      throw new Error('unexpected delete');
    },
  });

  await api.getHierarchy('team-a');
  await api.setParent('team-a', { parentTeamId: 'team-root' });
  await api.setInheritance('team-a', { inheritLabels: true });

  assert.deepEqual(calls, [
    { method: 'GET', path: '/api/teams/team-a/hierarchy' },
    { method: 'PUT', path: '/api/teams/team-a/parent', body: { parentTeamId: 'team-root' } },
    { method: 'PATCH', path: '/api/teams/team-a/inheritance', body: { inheritLabels: true } },
  ]);
});

test('createTeamsApi：客户端没有 PUT 时给出明确错误', async () => {
  const api = createTeamsApi({
    async get<T>(): Promise<T> {
      return {} as T;
    },
    async post<T>(): Promise<T> {
      return {} as T;
    },
    async patch<T>(): Promise<T> {
      return {} as T;
    },
    async del(): Promise<void> {},
  });
  await assert.rejects(() => api.setParent('team-a', { parentTeamId: null }), /PUT/);
});

// ---------------------------------------------------------------- 设置面板

function hierarchyFixture(overrides: Partial<TeamHierarchy> = {}): TeamHierarchy {
  return {
    team: { id: 'team-child', name: 'Child', key: 'CHILD', role: 'owner' },
    parent: { id: 'team-root', name: 'Root', key: 'ROOT', role: 'owner' },
    ancestors: [{ id: 'team-root', name: 'Root', key: 'ROOT', role: 'owner' }],
    children: [],
    depth: 1,
    settings: { inheritStates: true, inheritCycles: false, inheritLabels: false },
    sources: {
      states: {
        domain: 'states',
        sourceTeamId: 'team-root',
        from: { id: 'team-root', name: 'Root', key: 'ROOT' },
        inherited: true,
        reason: 'parent',
      },
      cycles: { domain: 'cycles', sourceTeamId: 'team-child', from: null, inherited: false, reason: 'own' },
      labels: { domain: 'labels', sourceTeamId: 'team-child', from: null, inherited: false, reason: 'own' },
    },
    candidates: [
      { id: 'team-child', name: 'Child', key: 'CHILD', role: 'owner', eligible: false, reason: 'self' },
      { id: 'team-root', name: 'Root', key: 'ROOT', role: 'owner', eligible: true, reason: 'ok' },
    ],
    permissions: { canEditSettings: true, canChangeParent: true },
    ...overrides,
  };
}

async function mountPanel() {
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
  const { createRoot } = await import('react-dom/client');
  const { act, createElement } = await import('react');
  const { TeamHierarchyPanel } = await import(
    pathToFileURL(join(process.cwd(), 'apps/web/src/features/teams/TeamHierarchyPanel.ts')).href
  );
  const container = dom.window.document.getElementById('root')!;
  const root = createRoot(container);
  return { dom, container, root, act, createElement, TeamHierarchyPanel };
}

test('层级面板：展示父团队与每个领域的来源，并显示子团队', async (t) => {
  const { dom, container, root, act, createElement, TeamHierarchyPanel } = await mountPanel();
  t.after(() => {
    root.unmount();
    dom.window.close();
  });
  const api = {
    getHierarchy: async () => hierarchyFixture({ children: [{ id: 'g', name: 'Grand', key: 'GRAND', role: 'owner', inheritStates: true, inheritCycles: false, inheritLabels: false }] }),
    setParent: async () => hierarchyFixture(),
    setInheritance: async () => hierarchyFixture(),
  };
  await act(async () => {
    root.render(createElement(TeamHierarchyPanel, { teamId: 'team-child', api, canEdit: true }));
  });

  assert.ok(container.querySelector('[data-testid="team-hierarchy"]'));
  assert.equal(container.querySelector('[data-testid="hierarchy-path"]')?.textContent, 'Root › Child');
  const select = container.querySelector<HTMLSelectElement>('[data-testid="hierarchy-parent-select"]');
  assert.equal(select?.value, 'team-root');
  // 自己不能作为父团队：选项必须禁用并写明原因。
  const self = Array.from(select?.options ?? []).find((option) => option.value === 'team-child');
  assert.equal(self?.disabled, true);
  assert.match(self?.textContent ?? '', /不能挂到自己/);

  assert.equal(container.querySelector('[data-testid="hierarchy-source-states"]')?.textContent, '继承自「Root」');
  assert.equal(container.querySelector('[data-testid="hierarchy-source-cycles"]')?.textContent, '使用本团队配置');
  assert.equal(container.querySelector<HTMLInputElement>('[data-testid="hierarchy-inherit-states"]')?.checked, true);
  assert.equal(container.querySelector<HTMLInputElement>('[data-testid="hierarchy-inherit-cycles"]')?.checked, false);
  assert.match(container.querySelector('[data-testid="hierarchy-children"]')?.textContent ?? '', /Grand/);
});

test('层级面板：保存父团队与切换继承都写回服务端', async (t) => {
  const { dom, container, root, act, createElement, TeamHierarchyPanel } = await mountPanel();
  t.after(() => {
    root.unmount();
    dom.window.close();
  });
  const parentCalls: unknown[] = [];
  const inheritCalls: unknown[] = [];
  const api = {
    getHierarchy: async () => hierarchyFixture({ parent: null, ancestors: [], depth: 0, settings: { inheritStates: false, inheritCycles: false, inheritLabels: false } }),
    setParent: async (_teamId: string, input: { parentTeamId: string | null }) => {
      parentCalls.push(input);
      return hierarchyFixture();
    },
    setInheritance: async (_teamId: string, input: unknown) => {
      inheritCalls.push(input);
      return hierarchyFixture();
    },
  };
  await act(async () => {
    root.render(createElement(TeamHierarchyPanel, { teamId: 'team-child', api, canEdit: true }));
  });

  // 没有父团队时继承开关禁用。
  assert.equal(container.querySelector<HTMLInputElement>('[data-testid="hierarchy-inherit-states"]')?.disabled, true);

  const select = container.querySelector<HTMLSelectElement>('[data-testid="hierarchy-parent-select"]')!;
  await act(async () => {
    select.value = 'team-root';
    select.dispatchEvent(new dom.window.Event('change', { bubbles: true }));
  });
  await act(async () => {
    container.querySelector<HTMLButtonElement>('[data-testid="hierarchy-parent-save"]')!.click();
  });
  assert.deepEqual(parentCalls, [{ parentTeamId: 'team-root' }]);

  // 更新后面板拿到带父团队的层级，可再关掉状态继承。
  const toggle = container.querySelector<HTMLInputElement>('[data-testid="hierarchy-inherit-states"]')!;
  assert.equal(toggle.checked, true);
  await act(async () => {
    toggle.click();
  });
  assert.deepEqual(inheritCalls, [{ inheritStates: false }]);
});

test('层级面板：客户端没有层级 API 时标注暂不支持，不抛出', async (t) => {
  const { dom, container, root, act, createElement, TeamHierarchyPanel } = await mountPanel();
  t.after(() => {
    root.unmount();
    dom.window.close();
  });
  await act(async () => {
    root.render(createElement(TeamHierarchyPanel, { teamId: 'team-child', api: {} as never, canEdit: true }));
  });
  assert.match(container.querySelector('[data-testid="hierarchy-error"]')?.textContent ?? '', /暂不支持/);
});

test('层级面板：无编辑权限时所有控件只读', async (t) => {
  const { dom, container, root, act, createElement, TeamHierarchyPanel } = await mountPanel();
  t.after(() => {
    root.unmount();
    dom.window.close();
  });
  const api = {
    getHierarchy: async () => hierarchyFixture({ permissions: { canEditSettings: false, canChangeParent: false } }),
    setParent: async () => hierarchyFixture(),
    setInheritance: async () => hierarchyFixture(),
  };
  await act(async () => {
    root.render(createElement(TeamHierarchyPanel, { teamId: 'team-child', api, canEdit: false }));
  });
  assert.equal(container.querySelector<HTMLSelectElement>('[data-testid="hierarchy-parent-select"]')?.disabled, true);
  assert.equal(container.querySelector<HTMLInputElement>('[data-testid="hierarchy-inherit-states"]')?.disabled, true);
  assert.equal(container.querySelector('[data-testid="hierarchy-parent-save"]'), null);
  assert.equal(container.querySelector('[data-testid="hierarchy-parent-clear"]'), null);
});
