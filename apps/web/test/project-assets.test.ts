import assert from 'node:assert/strict';
import test from 'node:test';
import { JSDOM } from 'jsdom';
import type {
  KbDocumentOptionDto,
  ProjectChecklistItemDto,
  ProjectResourceDto,
  ProjectsApi,
} from '../src/features/projects/api.ts';
import {
  assetErrorMessage,
  resourceLinkStatusLabel,
  resourceSourceLabel,
  safeResourceHref,
  validateExternalUrl,
} from '../src/features/projects/assets-model.ts';
import { renderProjectAssets } from '../src/features/projects/assets-view.ts';

/** TAN-11017：前端展示规则与概览交互验收。 */
function setupDom(): { host: HTMLElement; close: () => void } {
  const dom = new JSDOM('<!doctype html><html><body><div id="app"></div></body></html>');
  const { window } = dom;
  globalThis.window = window as unknown as Window & typeof globalThis;
  globalThis.document = window.document as unknown as Document;
  globalThis.HTMLElement = window.HTMLElement as unknown as typeof HTMLElement;
  globalThis.HTMLInputElement = window.HTMLInputElement as unknown as typeof HTMLInputElement;
  globalThis.Event = window.Event as unknown as typeof Event;
  const host = window.document.querySelector<HTMLElement>('#app') as HTMLElement;
  return { host, close: () => dom.window.close() };
}

function checklistItem(
  id: string,
  title: string,
  position: number,
  isDone = false,
): ProjectChecklistItemDto {
  return {
    id,
    projectId: 'p1',
    title,
    isDone,
    position,
    createdById: 'u1',
    createdAt: '2026-12-01T00:00:00.000Z',
    updatedAt: '2026-12-01T00:00:00.000Z',
    version: 1,
  };
}

function resourceItem(id: string, overrides: Partial<ProjectResourceDto> = {}): ProjectResourceDto {
  return {
    id,
    projectId: 'p1',
    kind: 'external_link',
    title: '规格说明',
    url: 'https://example.com/spec',
    kbDocumentId: null,
    sourcePath: null,
    source: 'external',
    linkStatus: 'linked',
    position: 0,
    createdById: 'u1',
    createdAt: '2026-12-01T00:00:00.000Z',
    updatedAt: '2026-12-01T00:00:00.000Z',
    version: 1,
    ...overrides,
  };
}

class MemoryAssetsApi {
  checklistItems: ProjectChecklistItemDto[] = [];
  resourceItems: ProjectResourceDto[] = [];
  kbOptionsList: KbDocumentOptionDto[] = [
    { id: 'd1', title: '接入指南', sourcePath: 'docs/guide.md', collectionId: 'c1' },
  ];
  canWrite = true;
  calls: Array<{ name: string; args: unknown[] }> = [];

  private record(name: string, ...args: unknown[]): void {
    this.calls.push({ name, args });
  }

  async checklist(): Promise<{ items: ProjectChecklistItemDto[]; canWrite: boolean }> {
    this.record('checklist');
    return { items: this.checklistItems, canWrite: this.canWrite };
  }
  async addChecklistItem(_id: string, input: { title: string }): Promise<ProjectChecklistItemDto> {
    this.record('addChecklistItem', input);
    const item = checklistItem(
      `c${this.checklistItems.length + 1}`,
      input.title,
      this.checklistItems.length,
    );
    this.checklistItems = [...this.checklistItems, item];
    return item;
  }
  async updateChecklistItem(
    _id: string,
    itemId: string,
    input: { version: number; title?: string; isDone?: boolean },
  ): Promise<ProjectChecklistItemDto> {
    this.record('updateChecklistItem', itemId, input);
    this.checklistItems = this.checklistItems.map((item) =>
      item.id === itemId
        ? {
            ...item,
            isDone: input.isDone ?? item.isDone,
            title: input.title ?? item.title,
            version: item.version + 1,
          }
        : item,
    );
    return this.checklistItems.find((item) => item.id === itemId) as ProjectChecklistItemDto;
  }
  async removeChecklistItem(_id: string, itemId: string, version: number): Promise<void> {
    this.record('removeChecklistItem', itemId, version);
    this.checklistItems = this.checklistItems.filter((item) => item.id !== itemId);
  }
  async reorderChecklist(
    _id: string,
    items: Array<{ id: string; version: number }>,
  ): Promise<ProjectChecklistItemDto[]> {
    this.record('reorderChecklist', items);
    this.checklistItems = items.map(
      (entry) =>
        this.checklistItems.find((item) => item.id === entry.id) as ProjectChecklistItemDto,
    );
    return this.checklistItems;
  }
  async resources(): Promise<{ items: ProjectResourceDto[]; canWrite: boolean }> {
    this.record('resources');
    return { items: this.resourceItems, canWrite: this.canWrite };
  }
  async kbDocumentOptions(): Promise<KbDocumentOptionDto[]> {
    this.record('kbDocumentOptions');
    return this.kbOptionsList;
  }
  async addResource(
    _id: string,
    input: { kind: string; url?: string; title?: string; kbDocumentId?: string },
  ): Promise<ProjectResourceDto> {
    this.record('addResource', input);
    const item = resourceItem(`r${this.resourceItems.length + 1}`, {
      kind: input.kind === 'kb_document' ? 'kb_document' : 'external_link',
      title: input.title ?? (input.kind === 'kb_document' ? '接入指南' : 'example.com'),
      url: input.kind === 'kb_document' ? null : (input.url ?? null),
      kbDocumentId: input.kbDocumentId ?? null,
      source: input.kind === 'kb_document' ? 'kb' : 'external',
      sourcePath: input.kind === 'kb_document' ? 'docs/guide.md' : null,
      position: this.resourceItems.length,
    });
    this.resourceItems = [...this.resourceItems, item];
    return item;
  }
  async updateResource(
    _id: string,
    resourceId: string,
    input: { version: number; title?: string; url?: string },
  ): Promise<ProjectResourceDto> {
    this.record('updateResource', resourceId, input);
    this.resourceItems = this.resourceItems.map((item) =>
      item.id === resourceId
        ? {
            ...item,
            title: input.title ?? item.title,
            url: input.url ?? item.url,
            version: item.version + 1,
          }
        : item,
    );
    return this.resourceItems.find((item) => item.id === resourceId) as ProjectResourceDto;
  }
  async removeResource(_id: string, resourceId: string, version: number): Promise<void> {
    this.record('removeResource', resourceId, version);
    this.resourceItems = this.resourceItems.filter((item) => item.id !== resourceId);
  }
  async reorderResources(
    _id: string,
    items: Array<{ id: string; version: number }>,
  ): Promise<ProjectResourceDto[]> {
    this.record('reorderResources', items);
    this.resourceItems = items.map(
      (entry) => this.resourceItems.find((item) => item.id === entry.id) as ProjectResourceDto,
    );
    return this.resourceItems;
  }
}

const tick = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0));

test('TAN-11017：来源/状态文案、安全 href 与 invalid URL 预检', () => {
  assert.equal(resourceSourceLabel({ source: 'kb' }), '知识库文档');
  assert.equal(resourceSourceLabel({ source: 'external' }), '外部链接');
  assert.equal(resourceLinkStatusLabel({ linkStatus: 'linked' }), '已关联');
  assert.equal(resourceLinkStatusLabel({ linkStatus: 'source_missing' }), '源文档已失效');
  assert.equal(resourceLinkStatusLabel({ linkStatus: 'invalid' }), '链接无效');
  assert.equal(safeResourceHref('https://example.com/a'), 'https://example.com/a');
  assert.equal(safeResourceHref('javascript:alert(1)'), null);
  assert.equal(safeResourceHref('broken'), null);
  assert.equal(validateExternalUrl('https://example.com/a'), null);
  assert.match(validateExternalUrl('not-a-url') ?? '', /格式无效/);
  assert.match(validateExternalUrl('ftp://example.com/a') ?? '', /http 或 https/);
  assert.match(
    assetErrorMessage(new Error('清单项已被其他协作者更新，请刷新后重试')),
    /刷新后重试/,
  );
  assert.match(assetErrorMessage(new Error('没有项目清单与资源的操作权限')), /没有修改/);
});

test('TAN-11017：概览空态、来源与链接状态展示，只读身份隐藏编辑入口', () => {
  const { host, close } = setupDom();
  const api = new MemoryAssetsApi();
  renderProjectAssets(host, 'p1', api as unknown as ProjectsApi, {
    checklist: [],
    resources: [],
    kbOptions: api.kbOptionsList,
  });
  assert.match(host.textContent ?? '', /还没有清单项/);
  assert.match(host.textContent ?? '', /还没有资源/);
  close();

  const second = setupDom();
  const api2 = new MemoryAssetsApi();
  api2.resourceItems = [
    resourceItem('r1', {
      kind: 'kb_document',
      source: 'kb',
      sourcePath: 'docs/guide.md',
      url: null,
      kbDocumentId: 'd1',
      linkStatus: 'linked',
    }),
    resourceItem('r2', { linkStatus: 'source_missing' }),
    resourceItem('r3', { linkStatus: 'invalid', url: 'javascript:alert(1)' }),
    resourceItem('r4', { linkStatus: 'linked' }),
  ];
  api2.canWrite = false;
  renderProjectAssets(second.host, 'p1', api2 as unknown as ProjectsApi, {
    checklist: [checklistItem('c1', '补齐接口', 0)],
    resources: api2.resourceItems,
    kbOptions: api2.kbOptionsList,
    canWrite: false,
  });
  const text = second.host.textContent ?? '';
  assert.match(text, /知识库文档/);
  assert.match(text, /docs\/guide.md/);
  assert.match(text, /源文档已失效/);
  assert.match(text, /链接无效/);
  const links = second.host.querySelectorAll<HTMLAnchorElement>('[data-resource-list] a');
  assert.equal(links.length, 1, '只有已关联资源渲染可点击链接，失效/无效链接降级为文本');
  assert.equal(links[0]?.getAttribute('href'), 'https://example.com/spec');
  assert.equal((second.host.querySelector('[data-checklist-form]') as HTMLElement).hidden, true);
  assert.match(second.host.textContent ?? '', /当前身份只有查看权限/);
  second.close();
});

test('TAN-11017：协作者勾选/重排/添加资源/invalid URL/移除在概览中生效', async () => {
  const { host, close } = setupDom();
  const api = new MemoryAssetsApi();
  api.checklistItems = [checklistItem('c1', '第一项', 0), checklistItem('c2', '第二项', 1)];
  api.resourceItems = [resourceItem('r1')];
  renderProjectAssets(host, 'p1', api as unknown as ProjectsApi, {
    checklist: api.checklistItems,
    resources: api.resourceItems,
    kbOptions: api.kbOptionsList,
    canWrite: true,
  });

  // 勾选 → 刷新后仍有完成态与计数。
  const checkbox = host.querySelector<HTMLInputElement>(
    '.project-checklist__item input[type="checkbox"]',
  ) as HTMLInputElement;
  checkbox.checked = true;
  checkbox.dispatchEvent(new window.Event('change', { bubbles: true }));
  await tick();
  assert.ok(api.calls.some((call) => call.name === 'updateChecklistItem'));
  assert.ok(host.querySelector('.project-checklist__item.is-done'), '勾选后渲染完成态');
  assert.match(host.querySelector('[data-checklist-count]')?.textContent ?? '', /1\/2 已完成/);

  // 上移第二项 → 提交完整顺序。
  const secondRow = host.querySelectorAll<HTMLElement>(
    '.project-checklist__item',
  )[1] as HTMLElement;
  secondRow.querySelector<HTMLButtonElement>('[data-action="up"]')?.click();
  await tick();
  assert.ok(api.calls.some((call) => call.name === 'reorderChecklist'));
  assert.equal(host.querySelector('.project-checklist__title')?.textContent, '第二项');

  // invalid URL：前端拦截，不发起请求。
  const callsBefore = api.calls.length;
  const kindSelect = host.querySelector<HTMLSelectElement>(
    '[data-resource-kind]',
  ) as HTMLSelectElement;
  kindSelect.value = 'external_link';
  kindSelect.dispatchEvent(new window.Event('change', { bubbles: true }));
  const urlInput = host.querySelector<HTMLInputElement>('[data-resource-url]') as HTMLInputElement;
  urlInput.value = 'javascript:alert(1)';
  host.querySelector<HTMLButtonElement>('[data-resource-add]')?.click();
  await tick();
  assert.equal(api.calls.length, callsBefore, '非法 URL 不应发请求');
  assert.match(host.querySelector('[data-resource-error]')?.textContent ?? '', /http 或 https/);

  // 合法 URL：添加后出现在资源列表，并展示来源与状态。
  urlInput.value = 'https://example.com/spec2';
  host.querySelector<HTMLButtonElement>('[data-resource-add]')?.click();
  await tick();
  assert.ok(api.calls.some((call) => call.name === 'addResource'));
  assert.match(host.querySelector('[data-resource-list]')?.textContent ?? '', /来源：外部链接/);
  assert.match(host.querySelector('[data-resource-list]')?.textContent ?? '', /已关联/);

  // 移除资源 → 列表回读后不再包含。
  const removeButton = host.querySelector<HTMLButtonElement>(
    '.project-resource__item [data-action="remove"]',
  );
  removeButton?.click();
  await tick();
  assert.ok(api.calls.some((call) => call.name === 'removeResource'));
  assert.equal(host.querySelectorAll('.project-resource__item').length, 1);
  close();
});
