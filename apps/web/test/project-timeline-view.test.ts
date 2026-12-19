import assert from 'node:assert/strict';
import test from 'node:test';
import { JSDOM } from 'jsdom';
import type { ApiClient } from '../src/lib/api.ts';
import { ProjectsApi, type ProjectDetailDto, type ProjectDto } from '../src/features/projects/api.ts';
import { renderProjectsList } from '../src/features/projects/view.ts';

function setup(): { root: HTMLElement; window: Window } {
  const dom = new JSDOM('<!doctype html><html><body><div id="app"></div></body></html>');
  const win = dom.window as unknown as Window & typeof globalThis;
  globalThis.window = win;
  globalThis.document = win.document;
  globalThis.HTMLElement = win.HTMLElement;
  globalThis.Event = win.Event;
  return { root: win.document.querySelector<HTMLElement>('#app') as HTMLElement, window: win };
}

const base = {
  slug: 'alpha', description: null, state: 'planned', priority: 'none', health: 'on_track', leadId: null,
  startAt: null, targetAt: null, version: 1, issueCounts: { total: 0, done: 0, canceled: 0 },
  progressPercent: 0, canEditDates: true,
};

function fixtures(): ProjectDto[] {
  return [
    { ...base, id: 'a', name: 'Alpha', startAt: '2026-12-01T00:00:00.000Z', targetAt: '2026-12-04T00:00:00.000Z' },
    { ...base, id: 'b', name: 'Beta' },
    { ...base, id: 'c', name: 'Gamma', startAt: '2026-12-02T00:00:00.000Z', targetAt: '2026-12-03T00:00:00.000Z' },
  ];
}

test('空项目仍能切换时间线及归档，筛选结果和团队范围分别反馈', () => {
  const { root } = setup();
  const changes: boolean[] = [];
  const options = { scopeLabel: '设计团队', onArchivedChange: (value: boolean) => changes.push(value) };
  renderProjectsList(root, [], { ...options, initialLayout: 'timeline' });
  assert.equal(root.querySelector('[data-project-layout="timeline"]')?.getAttribute('aria-pressed'), 'true');
  assert.equal(root.querySelector('.projects-filter-empty')?.textContent, '还没有项目');
  root.querySelector<HTMLButtonElement>('[data-project-layout="list"]')!.click();
  assert.equal(root.querySelector('[data-project-layout="list"]')?.getAttribute('aria-pressed'), 'true');
  root.querySelector<HTMLInputElement>('[data-project-archived]')!.click();
  renderProjectsList(root, [], { ...options, archived: true });
  assert.equal(root.querySelector('.projects-filter-empty')?.textContent, '没有归档项目');
  root.querySelector<HTMLInputElement>('[data-project-archived]')!.click();
  assert.deepEqual(changes, [true, false]);
  renderProjectsList(root, fixtures(), options);
  const search = root.querySelector<HTMLInputElement>('input[type="search"]')!;
  search.value = '未匹配的项目';
  search.dispatchEvent(new Event('input'));
  assert.equal(root.querySelector<HTMLElement>('.projects-filter-empty')?.hidden, false);
  assert.equal(root.querySelector('.projects-filter-empty')?.textContent, '没有符合条件的项目');
  assert.match(root.querySelector('[data-project-count]')?.textContent ?? '', /0 个项目 · 设计团队/);
});

function detail(id: string, projects: ProjectDto[]): ProjectDetailDto {
  const project = projects.find((item) => item.id === id) ?? projects[0] as ProjectDto;
  if (id !== 'a') return { ...project, milestones: [], dependencies: { items: [], blockedBy: [], blocks: [] } };
  const dependency = {
    id: 'r1', projectId: 'a', relatedProjectId: 'c', direction: 'blocks' as const,
    name: 'Gamma', slug: 'gamma', state: 'planned', priority: 'none', health: 'on_track',
    startAt: project.startAt, targetAt: project.targetAt, archived: false, createdAt: '',
  };
  return {
    ...project,
    milestones: [{
      id: 'm1', name: 'M1', targetAt: '2026-12-03T00:00:00.000Z', state: 'open',
      projectId: 'a', description: null, position: 0, version: 1, issueCounts: { total: 0, done: 0 },
      progressPercent: 0, overdue: false,
    }],
    dependencies: { items: [dependency], blockedBy: [], blocks: [dependency] },
  };
}

const tick = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

test('TAN-11018：列表/时间线切换共用筛选，展示日期、里程碑、缺日期与依赖连线', async () => {
  const { root, window } = setup();
  const projects = fixtures();
  renderProjectsList(root, projects, { timeline: { loadDetails: (id) => Promise.resolve(detail(id, projects)) } });
  root.querySelector<HTMLElement>('[data-project-layout="timeline"]')?.click();
  const jump = root.querySelector<HTMLInputElement>('[data-timeline-jump]') as HTMLInputElement;
  jump.value = '2026-12-02';
  jump.dispatchEvent(new window.Event('change', { bubbles: true }));
  await tick();

  assert.equal(root.querySelectorAll('[data-timeline-ticks] .projects-timeline-tick').length, 7);
  assert.equal(root.querySelectorAll('.projects-timeline-row').length, 3);
  assert.equal(root.querySelectorAll('[data-testid="timeline-bar"]').length, 2);
  assert.equal(root.querySelectorAll('[data-testid="timeline-milestone"]').length, 1);
  assert.equal(root.querySelectorAll('path[data-dependency-pair="r1"]').length, 1);
  assert.match(root.querySelector('[data-timeline-nodates]')?.textContent ?? '', /Beta/);

  const search = root.querySelector<HTMLInputElement>('input[type="search"]') as HTMLInputElement;
  search.value = 'Beta';
  search.dispatchEvent(new window.Event('input', { bubbles: true }));
  assert.equal(root.querySelectorAll('.projects-timeline-row').length, 1);
  assert.match(root.querySelector('.projects-timeline-row')?.textContent ?? '', /Beta/);
  assert.equal(root.querySelectorAll('.projects-linear-row:not([hidden])').length, 1);

  root.querySelector<HTMLElement>('[data-project-layout="list"]')?.click();
  assert.equal((root.querySelector('.projects-linear-table') as HTMLElement).hidden, false);
  assert.equal((root.querySelector('.projects-timeline-host') as HTMLElement).hidden, true);
  assert.equal(search.value, 'Beta');
});

test('TAN-11018：键盘可打开日期编辑，保存后按服务端回读值更新两种布局', async () => {
  const { root, window } = setup();
  const projects = fixtures();
  const calls: Array<{ id: string; input: Record<string, unknown> }> = [];
  renderProjectsList(root, projects, {
    timeline: {
      api: {
        async updateProject(id, input) {
          calls.push({ id, input: input as Record<string, unknown> });
          return { ...projects[0] as ProjectDto, ...input, version: 2 };
        },
      },
    },
  });
  root.querySelector<HTMLElement>('[data-project-layout="timeline"]')?.click();
  const bar = root.querySelector<HTMLElement>('[data-testid="timeline-bar"][data-project-id="a"]') as HTMLElement;
  bar.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
  const editor = bar.closest('.projects-timeline-row')?.querySelector<HTMLElement>('.projects-timeline-editor') as HTMLElement;
  assert.ok(editor);
  (editor.querySelector('[data-date-start]') as HTMLInputElement).value = '2026-12-02';
  (editor.querySelector('[data-date-target]') as HTMLInputElement).value = '2026-12-05';
  (editor.querySelector('[data-date-save]') as HTMLElement).click();
  await tick();
  await tick();

  assert.equal(calls.length, 1);
  assert.equal(calls[0]?.input['version'], 1);
  assert.equal(calls[0]?.input['startAt'], '2026-12-02T00:00:00.000Z');
  assert.equal(calls[0]?.input['targetAt'], '2026-12-05T00:00:00.000Z');
  assert.match(root.querySelector('.projects-timeline-row[data-project-id="a"] .projects-timeline-row__meta')?.textContent ?? '', /2026-12-05/);
  assert.equal([...root.querySelectorAll<HTMLElement>('[data-target-date]')].find((node) => node.dataset['projectId'] === 'a')?.firstChild?.textContent, '2026-12-05');
  assert.match(root.querySelector('[data-timeline-status]')?.textContent ?? '', /回读一致/);
});

test('TAN-11018 返修：正常入口传入 ProjectsApi，保存经真实客户端写回且刷新后保留', async () => {
  const { root, window } = setup();
  const projects = fixtures();
  const writes: Array<{ path: string; body: unknown }> = [];
  const client: ApiClient = {
    async request() { throw new Error('unexpected request'); },
    async get(path) { return detail(decodeURIComponent(path.split('/').pop() ?? ''), projects); },
    async post() { throw new Error('unexpected post'); },
    async patch(path, body) {
      writes.push({ path, body });
      const input = body as { version: number; startAt: string | null; targetAt: string | null };
      return { ...(projects[0] as ProjectDto), ...input, version: input.version + 1 };
    },
    async delete() { throw new Error('unexpected delete'); },
  };
  const api = new ProjectsApi(client);
  renderProjectsList(root, projects, { api });
  root.querySelector<HTMLElement>('[data-project-layout="timeline"]')?.click();
  await tick();
  await tick();

  const bar = root.querySelector<HTMLElement>('[data-testid="timeline-bar"][data-project-id="a"]') as HTMLElement;
  bar.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
  const editor = bar.closest('.projects-timeline-row')?.querySelector<HTMLElement>('.projects-timeline-editor') as HTMLElement;
  (editor.querySelector('[data-date-target]') as HTMLInputElement).value = '2026-12-05';
  (editor.querySelector('[data-date-save]') as HTMLElement).click();
  await tick();
  await tick();

  assert.equal(writes.length, 1);
  assert.equal(writes[0]?.path, '/api/projects/a');
  assert.deepEqual(writes[0]?.body, {
    version: 1,
    startAt: '2026-12-01T00:00:00.000Z',
    targetAt: '2026-12-05T00:00:00.000Z',
  });
  assert.match(root.querySelector('[data-timeline-status]')?.textContent ?? '', /回读一致/);

  // 模拟刷新：列表重新从服务端拉取后再次进入时间线，日期应保持。
  const saved = { ...(projects[0] as ProjectDto), targetAt: '2026-12-05T00:00:00.000Z', version: 2 };
  renderProjectsList(root, [saved, ...projects.slice(1)], { api });
  root.querySelector<HTMLElement>('[data-project-layout="timeline"]')?.click();
  assert.match(root.querySelector('.projects-timeline-row[data-project-id="a"] .projects-timeline-row__meta')?.textContent ?? '', /2026-12-05/);
  assert.equal([...root.querySelectorAll<HTMLElement>('[data-target-date]')].find((node) => node.dataset['projectId'] === 'a')?.firstChild?.textContent, '2026-12-05');
});

test('TAN-11018：保存失败时撤销乐观更新并给出权限提示', async () => {
  const { root, window } = setup();
  const projects = fixtures();
  renderProjectsList(root, projects, {
    timeline: { api: { async updateProject() { throw new Error('403 FORBIDDEN'); } } },
  });
  root.querySelector<HTMLElement>('[data-project-layout="timeline"]')?.click();
  const bar = root.querySelector<HTMLElement>('[data-testid="timeline-bar"][data-project-id="a"]') as HTMLElement;
  const originalLeft = bar.style.left;
  bar.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
  const editor = bar.closest('.projects-timeline-row')?.querySelector<HTMLElement>('.projects-timeline-editor') as HTMLElement;
  (editor.querySelector('[data-date-target]') as HTMLInputElement).value = '2026-12-06';
  (editor.querySelector('[data-date-save]') as HTMLElement).click();
  await tick();
  await tick();

  const restored = root.querySelector<HTMLElement>('[data-testid="timeline-bar"][data-project-id="a"]') as HTMLElement;
  assert.equal(restored.style.left, originalLeft);
  assert.match(restored.textContent ?? '', /2026-12-01 → 2026-12-04/);
  assert.match(root.querySelector('.projects-timeline-editor__error')?.textContent ?? '', /没有权限调整日期/);
});

test('TAN-11018：无权限项目禁用编辑入口并给出可见反馈', () => {
  const { root } = setup();
  const projects = fixtures();
  projects[0] = { ...projects[0] as ProjectDto, canEditDates: false };
  renderProjectsList(root, projects, {});
  root.querySelector<HTMLElement>('[data-project-layout="timeline"]')?.click();
  const row = root.querySelector<HTMLElement>('.projects-timeline-row[data-project-id="a"]') as HTMLElement;
  const button = row.querySelector<HTMLElement>('[data-edit-date]') as HTMLButtonElement;
  assert.equal(button.disabled, true);
  const bar = row.querySelector<HTMLElement>('[data-testid="timeline-bar"]') as HTMLElement;
  assert.equal(bar.getAttribute('tabindex'), '-1');
  const hint = row.querySelector<HTMLElement>('[data-edit-hint]') as HTMLElement;
  assert.match(hint.textContent ?? '', /无日期编辑权限/);
  hint.click();
  assert.match(root.querySelector('[data-timeline-status]')?.textContent ?? '', /没有权限调整该项目的日期/);
  assert.equal(root.querySelector('.projects-timeline-editor'), null);
});
