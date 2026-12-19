import assert from 'node:assert/strict';
import { test } from 'node:test';
import { JSDOM } from 'jsdom';

const dom = new JSDOM('<!doctype html><html><body><div id="labels-app"></div></body></html>');
const { window } = dom;
globalThis.window = window as unknown as Window & typeof globalThis;
globalThis.document = window.document as unknown as Document;
globalThis.HTMLElement = window.HTMLElement as unknown as typeof HTMLElement;
globalThis.Event = window.Event as unknown as typeof Event;
globalThis.Option = window.Option as unknown as typeof Option;

const { renderProjectsList, renderProjectDetail } = await import('../src/features/projects/view.ts');
const { ProjectLabelsApi, ProjectsApi } = await import('../src/features/projects/api.ts');
const { ApiError } = await import('../src/lib/api.ts');

function container(): HTMLElement {
  const el = window.document.querySelector<HTMLElement>('#labels-app')!;
  el.innerHTML = '';
  return el;
}

test('项目分组：多标签按标签 ID 分组，同名标签不合并且组内排序', () => {
  const root = container();
  const shared = { id: 'label-shared', name: '重点', color: '#111111', teamId: null };
  const teamA = { id: 'label-ta', name: '重点', color: '#222222', teamId: 'ta' };
  const teamB = { id: 'label-tb', name: '重点', color: '#333333', teamId: 'tb' };
  renderProjectsList(root, [
    {
      id: 'p1', name: 'Zeta', state: 'planned', targetAt: null,
      issueCounts: { total: 0, done: 0 }, progressPercent: 0,
      teamIds: ['ta'], labels: [shared, teamA], labelIds: [shared.id, teamA.id],
    },
    {
      id: 'p2', name: 'Alpha', state: 'planned', targetAt: null,
      issueCounts: { total: 0, done: 0 }, progressPercent: 0,
      teamIds: ['tb'], labels: [shared, teamB], labelIds: [shared.id, teamB.id],
    },
  ]);

  const group = root.querySelector<HTMLSelectElement>('select[data-project-group]')!;
  group.value = 'label';
  group.dispatchEvent(new window.Event('change', { bubbles: true }));

  const titles = [...root.querySelectorAll<HTMLElement>('.projects-group-title')];
  assert.deepEqual(titles.map((title) => title.dataset['groupId']).sort(), ['label-shared', 'label-ta', 'label-tb']);
  for (const title of titles) {
    assert.ok(title.nextElementSibling?.classList.contains('projects-linear-row'), '分组标题后必须紧跟组内行');
  }
  const sharedTitle = titles.find((title) => title.dataset['groupId'] === 'label-shared')!;
  const names: string[] = [];
  let node = sharedTitle.nextElementSibling;
  while (node?.classList.contains('projects-linear-row')) {
    names.push(node.querySelector('strong')?.textContent ?? '');
    node = node.nextElementSibling;
  }
  assert.deepEqual(names, ['Alpha', 'Zeta'], '组内按名称排序，且全局排序不得把行移出分组');
  assert.equal(root.querySelectorAll('.projects-linear-row[data-project-id="p1"]').length, 2, '多标签项目应出现在每个标签组');
  assert.equal(root.querySelectorAll('.projects-linear-row[data-project-id="p2"]').length, 2);
});

test('编辑标签：可选标签加载失败时保存按钮保持禁用', async () => {
  const originalList = ProjectLabelsApi.prototype.list;
  const originalUpdates = ProjectsApi.prototype.updates;
  ProjectLabelsApi.prototype.list = async () => { throw new Error('标签服务不可用'); };
  ProjectsApi.prototype.updates = async () => [];
  try {
    const root = container();
    renderProjectDetail(root, {
      id: 'p1', name: '项目', slug: 'p1', description: null,
      state: 'planned', priority: 'none', health: 'on_track',
      leadId: null, startAt: null, targetAt: null, version: 1,
      issueCounts: { total: 0, done: 0, canceled: 0 }, progressPercent: 0,
      teamIds: ['ta'], labelIds: ['label-ta'], labels: [],
      milestones: [],
    }, []);
    root.querySelector<HTMLButtonElement>('.project-edit-labels')?.click();
    await new Promise((resolve) => setTimeout(resolve, 20));
    const save = window.document.querySelector<HTMLButtonElement>('#project-label-edit button[type="submit"]')!;
    assert.equal(save.disabled, true, '加载失败后不得用空选项覆盖关联');
  } finally {
    ProjectLabelsApi.prototype.list = originalList;
    ProjectsApi.prototype.updates = originalUpdates;
    window.document.querySelector('#project-label-edit')?.remove();
  }
});

test('删除标签：仅存在不可见关联时展示确认，不自动删除', async () => {
  const originalList = ProjectLabelsApi.prototype.list;
  const originalAffected = ProjectLabelsApi.prototype.affected;
  const originalRemove = ProjectLabelsApi.prototype.remove;
  const originalFetch = globalThis.fetch;
  const removed: string[] = [];
  ProjectLabelsApi.prototype.list = async () => [{
    id: 'label-hidden', name: '隐藏关联', color: '#123456', description: null,
    teamId: 'ta', isActive: true, createdAt: '', updatedAt: '', version: 1, projectCount: 1,
  }];
  ProjectLabelsApi.prototype.affected = async () => ({ items: [], requiresConfirm: true });
  ProjectLabelsApi.prototype.remove = async (id: string) => { removed.push(id); };
  globalThis.fetch = (async () => ({
    ok: true,
    status: 200,
    text: async () => JSON.stringify({ items: [] }),
  })) as unknown as typeof fetch;
  try {
    const root = container();
    renderProjectsList(root, [{
      id: 'p1', name: '项目', state: 'planned', targetAt: null,
      issueCounts: { total: 0, done: 0 }, progressPercent: 0,
      teamIds: ['ta'], labels: [], labelIds: [],
    }]);
    root.querySelector<HTMLButtonElement>('.project-label-manage')?.click();
    await new Promise((resolve) => setTimeout(resolve, 20));
    const row = window.document.querySelector<HTMLElement>('#project-label-manager [data-label-id="label-hidden"]')!;
    row.querySelector<HTMLButtonElement>('[data-delete]')?.click();
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.deepEqual(removed, [], '可见关联为空但服务端要求确认时不得自动删除');
    const preview = row.querySelector<HTMLElement>('.project-label-delete-preview');
    assert.ok(preview, '必须给出确认入口');
    assert.match(preview.textContent ?? '', /请确认后删除/, '必须提示用户明确确认');
    assert.doesNotMatch(preview.textContent ?? '', /将影响 0 个项目/, '不得把不可见关联显示成没有关联');
    preview.querySelector<HTMLButtonElement>('button')?.click();
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.deepEqual(removed, ['label-hidden'], '用户明确确认后才删除');
  } finally {
    ProjectLabelsApi.prototype.list = originalList;
    ProjectLabelsApi.prototype.affected = originalAffected;
    ProjectLabelsApi.prototype.remove = originalRemove;
    globalThis.fetch = originalFetch;
    window.document.querySelector('#project-label-manager')?.remove();
  }
});

test('删除标签：零关联预览后新增关联，未确认请求被拒绝并刷新预览', async () => {
  const originalList = ProjectLabelsApi.prototype.list;
  const originalAffected = ProjectLabelsApi.prototype.affected;
  const originalRemove = ProjectLabelsApi.prototype.remove;
  const originalFetch = globalThis.fetch;
  const calls: Array<{ id: string; confirm: boolean }> = [];
  let affectedCalls = 0;
  ProjectLabelsApi.prototype.list = async () => [{
    id: 'label-late', name: '预览后绑定', color: '#123456', description: null,
    teamId: 'ta', isActive: true, createdAt: '', updatedAt: '', version: 1, projectCount: 0,
  }];
  ProjectLabelsApi.prototype.affected = async () => {
    affectedCalls += 1;
    return { items: [], requiresConfirm: affectedCalls > 1 };
  };
  ProjectLabelsApi.prototype.remove = async (id: string, confirm = false) => {
    calls.push({ id, confirm });
    if (!confirm) {
      throw new ApiError({
        status: 400,
        code: 'VALIDATION',
        message: '该标签仍被项目使用，请确认后删除',
        retryable: false,
        body: { error: { code: 'VALIDATION', details: { requiresConfirmation: true, projects: [] } } },
      });
    }
  };
  globalThis.fetch = (async () => ({
    ok: true,
    status: 200,
    text: async () => JSON.stringify({ items: [] }),
  })) as unknown as typeof fetch;
  try {
    const root = container();
    renderProjectsList(root, [{
      id: 'p1', name: '项目', state: 'planned', targetAt: null,
      issueCounts: { total: 0, done: 0 }, progressPercent: 0,
      teamIds: ['ta'], labels: [], labelIds: [],
    }]);
    root.querySelector<HTMLButtonElement>('.project-label-manage')?.click();
    await new Promise((resolve) => setTimeout(resolve, 20));
    const row = window.document.querySelector<HTMLElement>('#project-label-manager [data-label-id="label-late"]')!;
    row.querySelector<HTMLButtonElement>('[data-delete]')?.click();
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.deepEqual(calls, [{ id: 'label-late', confirm: false }], '自动路径必须发送未确认删除');
    assert.equal(affectedCalls, 2, '冲突后必须重新拉取预览');
    const preview = row.querySelector<HTMLElement>('.project-label-delete-preview');
    assert.ok(preview, '冲突后必须展示确认入口');
    preview.querySelector<HTMLButtonElement>('button')?.click();
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.deepEqual(calls, [
      { id: 'label-late', confirm: false },
      { id: 'label-late', confirm: true },
    ], '用户点击确认后才发送已确认删除');
  } finally {
    ProjectLabelsApi.prototype.list = originalList;
    ProjectLabelsApi.prototype.affected = originalAffected;
    ProjectLabelsApi.prototype.remove = originalRemove;
    globalThis.fetch = originalFetch;
    window.document.querySelector('#project-label-manager')?.remove();
  }
});
