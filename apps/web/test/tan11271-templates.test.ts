import assert from 'node:assert/strict';
import test from 'node:test';
import { JSDOM } from 'jsdom';
import { createElement } from 'react';
import {
  FALLBACK_DESIGN_PRESETS,
  type StudioDesignPreset,
  type StudioProjectRecord,
  type StudioTemplateDetail,
  type StudioTemplateItem,
  type StudioTemplateRegistryItem,
  type StudioRuntimeStatus,
} from '../src/features/studio/contracts.ts';
import { createStudioApi, type StudioApi } from '../src/features/studio/studio-api.ts';
import type { ApiClient } from '../src/lib/api.ts';

const flush = (ms = 40) => new Promise((resolveTimer) => setTimeout(resolveTimer, ms));

async function waitFor<T>(check: () => T | null | undefined | false, timeoutMs = 3000): Promise<T> {
  const started = Date.now();
  for (;;) {
    const value = check();
    if (value) return value;
    if (Date.now() - started > timeoutMs) throw new Error('waitFor timeout');
    await flush(25);
  }
}

function setupDom(url = 'http://127.0.0.1:5180/#/studio') {
  const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', {
    url,
    pretendToBeVisual: true,
  });
  const { window } = dom;
  Object.defineProperty(window, 'innerWidth', { configurable: true, value: 1440 });
  const prev = new Map<string, PropertyDescriptor | undefined>();
  const assign = (key: string, value: unknown) => {
    prev.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
    Object.defineProperty(globalThis, key, { value, configurable: true, writable: true });
  };
  assign('window', window);
  assign('document', window.document);
  assign('HTMLElement', window.HTMLElement);
  assign('HTMLInputElement', window.HTMLInputElement);
  assign('HTMLTextAreaElement', window.HTMLTextAreaElement);
  assign('HTMLSelectElement', window.HTMLSelectElement);
  assign('HTMLButtonElement', window.HTMLButtonElement);
  assign('HTMLIFrameElement', window.HTMLIFrameElement);
  assign('Event', window.Event);
  assign('MessageEvent', window.MessageEvent);
  assign('KeyboardEvent', window.KeyboardEvent);
  assign('MouseEvent', window.MouseEvent);
  assign('Node', window.Node);
  assign('File', window.File);
  assign('FileReader', window.FileReader);
  assign('Blob', window.Blob);
  assign('localStorage', window.localStorage);
  assign('sessionStorage', window.sessionStorage);
  assign('location', window.location);
  assign('history', window.history);
  assign('IS_REACT_ACT_ENVIRONMENT', false);

  const cleanup = () => {
    dom.window.close();
    for (const [key, desc] of prev.entries()) {
      if (desc) Object.defineProperty(globalThis, key, desc);
      else Reflect.deleteProperty(globalThis, key);
    }
  };

  return { dom, window, container: window.document.querySelector<HTMLElement>('#root')!, cleanup };
}

function setInputValue(
  window: JSDOM['window'],
  input: HTMLInputElement | HTMLTextAreaElement,
  value: string,
): void {
  const proto =
    input instanceof window.HTMLTextAreaElement
      ? window.HTMLTextAreaElement.prototype
      : window.HTMLInputElement.prototype;
  const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set;
  setter?.call(input, value);
  input.dispatchEvent(new window.Event('input', { bubbles: true }));
  input.dispatchEvent(new window.Event('change', { bubbles: true }));
}

function setSelectValue(window: JSDOM['window'], select: HTMLSelectElement, value: string): void {
  const setter = Object.getOwnPropertyDescriptor(window.HTMLSelectElement.prototype, 'value')?.set;
  setter?.call(select, value);
  select.dispatchEvent(new window.Event('change', { bubbles: true }));
}

const SAMPLE_ZIP_BASE64 = 'UEsDBAoAAAAAA';

const uploadedItem: StudioTemplateItem = {
  id: 'team-web-template',
  name: 'Team Web Template',
  description: '团队自定义 Web 模板',
  version: '1.0.0',
  projectType: 'web',
  platforms: ['web'],
  adapter: 'vite-web',
  previewKind: 'web',
  sourceType: 'upload_zip',
  visibility: 'team',
  category: 'landing',
  tags: ['team', 'web'],
  supportsDesignPreset: true,
  variables: [],
  declarations: {
    dependencies: { react: '^19.0.0' },
    devDependencies: { vite: '^6.0.0' },
    scripts: { dev: 'vite', build: 'vite build' },
  },
  status: 'published',
  ownerId: 'alice',
  teamId: 'team-a',
  usageCount: 0,
  createdAt: '2026-12-24T06:00:00.000Z',
  updatedAt: '2026-12-24T06:00:00.000Z',
};

const uploadedDetail: StudioTemplateDetail = {
  ...uploadedItem,
  files: ['index.html', 'package.json', 'src/main.ts'],
  fileTree: [
    {
      name: 'src',
      path: 'src',
      type: 'directory',
      children: [{ name: 'main.ts', path: 'src/main.ts', type: 'file' }],
    },
    { name: 'index.html', path: 'index.html', type: 'file' },
    { name: 'package.json', path: 'package.json', type: 'file' },
  ],
  versions: [
    {
      id: 'ver-1',
      templateId: 'team-web-template',
      version: '1.0.0',
      source: { sourceType: 'upload_zip' },
      publishedAt: '2026-12-24T06:00:00.000Z',
      sha256: 'a'.repeat(64),
    },
  ],
};

function createMarketMockApi(state: {
  uploaded: StudioTemplateDetail | null;
  uploadCalls: unknown[];
  createCalls: unknown[];
  startCalls: string[];
  updateCalls: unknown[];
  deleted: string[];
}): StudioApi {
  const base = createMockApi();
  return {
    ...base,
    async listTemplates() {
      return {
        items: state.uploaded ? [state.uploaded] : [],
        fromFallback: false,
      };
    },
    async listDesignPresets() {
      return { items: [...FALLBACK_DESIGN_PRESETS], fromFallback: false };
    },
    async listMarketTemplates(query) {
      const items = state.uploaded ? [state.uploaded] : [];
      const filtered = items.filter((item) => {
        if (query?.sourceType && item.sourceType !== query.sourceType) return false;
        if (query?.mine && !item.ownerId) return false;
        if (query?.visibility && item.visibility !== query.visibility) return false;
        return true;
      });
      return { items: filtered, total: filtered.length };
    },
    async getTemplateDetail(id) {
      if (!state.uploaded || state.uploaded.id !== id) throw new Error('NOT_FOUND');
      return state.uploaded;
    },
    async uploadTemplateZip(input) {
      state.uploadCalls.push(input);
      state.uploaded = uploadedDetail;
      return {
        template: uploadedDetail,
        filteredFiles: ['.env'],
        warnings: ['已自动过滤 1 个敏感/忽略文件'],
      };
    },
    async createTemplateFromGit(input) {
      state.uploadCalls.push({ git: input });
      state.uploaded = uploadedDetail;
      return { template: uploadedDetail, filteredFiles: [], warnings: [] };
    },
    async updateTemplate(id, patch) {
      state.updateCalls.push({ id, patch });
      state.uploaded = { ...uploadedDetail, ...(patch as Partial<StudioTemplateDetail>) };
      return state.uploaded;
    },
    async deleteTemplate(id) {
      state.deleted.push(id);
      state.uploaded = null;
      return { ok: true, deleted: true };
    },
    async createFromTemplate(input) {
      state.createCalls.push(input);
      const project: StudioProjectRecord = {
        id: 'st-created-1',
        name: input.name,
        slug: input.slug,
        projectType: input.projectType,
        rootPath: input.targetPath ?? `${input.baseDirectory}/${input.slug}`,
        templateId: input.templateId,
        designPresetId: input.designPresetId ?? null,
        adapter: 'vite-web',
        packageManager: 'pnpm',
        previewKind: 'web',
        services: [
          { id: 'web', role: 'frontend', adapter: 'vite-web', cwd: '.', packageManager: 'pnpm' },
        ],
        updatedAt: new Date().toISOString(),
      };
      return { project, session: null };
    },
    async startPreview(projectId) {
      state.startCalls.push(projectId);
      return readySession(projectId);
    },
  };
}

function readySession(projectId: string): StudioRuntimeStatus {
  return {
    sessionId: `sess-${projectId}`,
    serviceId: 'web',
    phase: 'ready',
    previewTarget: {
      kind: 'web',
      sessionId: `sess-${projectId}`,
      serviceId: 'web',
      url: 'http://127.0.0.1:54321/',
      proxyPort: 54321,
      sessionNonce: 'valid-session-nonce-98765432',
      route: '/',
      capabilities: {
        supportsInspector: true,
        supportsScreenshot: true,
        supportsHmr: true,
        supportsViewportSwitch: true,
        supportsAnnotations: true,
      },
    },
    errorCount: 0,
    warningCount: 0,
  };
}

function createMockApi(overrides: Partial<StudioApi> = {}): StudioApi {
  return {
    async listTemplates() {
      return { items: [], fromFallback: false };
    },
    async listDesignPresets() {
      return { items: [...FALLBACK_DESIGN_PRESETS], fromFallback: false };
    },
    async checkEnv() {
      return {
        ok: true,
        checkedAt: new Date().toISOString(),
        tools: [
          { id: 'node', label: 'Node.js', available: true, version: 'v22.14.0', required: true },
          { id: 'pnpm', label: 'pnpm', available: true, version: '10.34.9', required: false },
          { id: 'git', label: 'Git', available: true, version: '2.47.0', required: false },
        ],
        warnings: [],
      };
    },
    async listStudioProjects() {
      return [];
    },
    async listDaxeProjects() {
      return [];
    },
    async getStudioProject() {
      return null;
    },
    async createFromTemplate(input) {
      const project: StudioProjectRecord = {
        id: 'st-created-1',
        name: input.name,
        slug: input.slug,
        projectType: input.projectType,
        rootPath: input.targetPath ?? `${input.baseDirectory}/${input.slug}`,
        adapter: 'vite-web',
        packageManager: 'pnpm',
        previewKind: 'web',
        services: [
          { id: 'web', role: 'frontend', adapter: 'vite-web', cwd: '.', packageManager: 'pnpm' },
        ],
        updatedAt: new Date().toISOString(),
      };
      return { project, session: null };
    },
    async detectLocalDirectory() {
      throw new Error('not used');
    },
    async importLocalProject() {
      throw new Error('not used');
    },
    async startPreview(projectId) {
      return readySession(projectId);
    },
    async stopPreview() {},
    async reloadPreview() {},
    async getRuntimeStatus() {
      return null;
    },
    async getDiagnostics() {
      return [];
    },
    async listFiles() {
      return [];
    },
    async readFile(_projectId, relPath) {
      return { path: relPath, content: '', truncated: false, binary: false };
    },
    async subscribeSessionEvents() {},
    ...overrides,
  };
}

test('模板市场 API 契约：列表筛选 / 详情归一化 / ZIP 上传 / Git・项目登记 / 版本 / registry 源 / 自定义 DESIGN.md', async () => {
  const calls: Array<{ method: string; path: string; body?: unknown; query?: unknown }> = [];
  const fakeClient: ApiClient = {
    async request() {
      throw new Error('unexpected direct request');
    },
    async get<T>(path: string, options?: { query?: Record<string, unknown> }) {
      calls.push({ method: 'GET', path, query: options?.query });
      if (path === '/api/studio/templates') {
        return {
          items: [uploadedItem],
          total: 1,
          nextCursor: '1',
        } as T;
      }
      if (path === '/api/studio/templates/team-web-template') {
        return {
          ...uploadedItem,
          files: uploadedDetail.files,
          fileTree: uploadedDetail.fileTree,
          versions: [{ ...uploadedDetail.versions[0], source: { sourceType: 'upload_zip' } }],
        } as T;
      }
      if (path === '/api/studio/registries') {
        return {
          items: [
            {
              id: 'reg-1',
              name: 'Team Registry',
              url: 'https://example.com/registry.json',
              templateCount: 2,
              enabled: true,
              canManage: true,
            },
          ],
          total: 1,
        } as T;
      }
      return {} as T;
    },
    async post<T>(path: string, body?: unknown) {
      calls.push({ method: 'POST', path, body });
      if (path === '/api/studio/templates/upload' || path === '/api/studio/templates/from-project' || path === '/api/studio/templates/from-git') {
        return { template: uploadedDetail, filteredFiles: ['.env'], warnings: [] } as T;
      }
      if (path === '/api/studio/templates/team-web-template/versions') {
        return { template: uploadedDetail, version: '1.0.1', filteredFiles: [] } as T;
      }
      if (path === '/api/studio/registries') {
        return { id: 'reg-1', name: 'Team Registry', url: 'https://example.com/registry.json', templateCount: 0, enabled: true } as T;
      }
      if (path === '/api/studio/registries/reg-1/sync') {
        return {
          registry: { id: 'reg-1', name: 'Team Registry', url: 'https://example.com/registry.json', templateCount: 2, enabled: true },
          synced: 2,
          created: 2,
          updated: 0,
          failed: [],
          total: 2,
        } as T;
      }
      if (path === '/api/studio/design-presets') {
        return {
          id: 'custom-aurora',
          name: 'Aurora',
          description: '',
          category: 'custom',
          tags: [],
          themeMode: 'dark',
          sourceType: 'custom',
          palette: { background: '#0b1020', foreground: '#e2e8f0', primary: '#38bdf8' },
          typography: { fontSans: 'Inter', baseSizePx: 14, radius: '8px' },
          previewSwatches: ['#0b1020'],
          designMarkdown: '# Aurora',
        } as T;
      }
      throw new Error(`unexpected POST ${path}`);
    },
    async patch<T>(path: string, body?: unknown) {
      calls.push({ method: 'PATCH', path, body });
      return { ...uploadedDetail, ...(body as object) } as T;
    },
    async put() {
      throw new Error('unexpected PUT');
    },
    async delete<T>(path: string) {
      calls.push({ method: 'DELETE', path });
      if (path.startsWith('/api/studio/registries/')) return { ok: true, deletedTemplates: 1 } as T;
      if (path.startsWith('/api/studio/design-presets/')) return { ok: true, id: 'custom-aurora' } as T;
      return { ok: true, deleted: true } as T;
    },
  };

  const api = createStudioApi(fakeClient);

  const list = await api.listMarketTemplates!({
    projectType: 'web',
    sourceType: 'upload_zip',
    visibility: 'team',
    tag: 'team',
    q: 'web',
    sort: 'recent',
    limit: 20,
    mine: true,
    cursor: '5',
  });
  assert.equal(list.total, 1);
  assert.equal(list.nextCursor, '1');
  assert.equal(list.items[0]?.id, 'team-web-template');
  assert.equal(list.items[0]?.usageCount, 0);
  assert.equal(list.items[0]?.status, 'published');
  const listCall = calls.find((c) => c.method === 'GET' && c.path === '/api/studio/templates');
  assert.deepEqual(listCall?.query, {
    projectType: 'web',
    sourceType: 'upload_zip',
    visibility: 'team',
    tag: 'team',
    q: 'web',
    sort: 'recent',
    limit: 20,
    mine: '1',
    cursor: '5',
  });

  const detail = await api.getTemplateDetail!('team-web-template');
  assert.deepEqual(detail.files, ['index.html', 'package.json', 'src/main.ts']);
  assert.equal(detail.fileTree[0]?.name, 'src');
  assert.equal(detail.fileTree[0]?.children?.[0]?.path, 'src/main.ts');
  assert.equal(detail.versions.length, 1);
  assert.equal(detail.versions[0]?.version, '1.0.0');
  assert.equal(detail.declarations.scripts.build, 'vite build');

  const uploaded = await api.uploadTemplateZip!({
    fileName: 'team-web.zip',
    contentBase64: SAMPLE_ZIP_BASE64,
    name: 'Team Web Template',
    visibility: 'team',
    teamId: 'team-a',
    tags: ['team', 'web'],
  });
  assert.equal(uploaded.template.id, 'team-web-template');
  assert.deepEqual(uploaded.filteredFiles, ['.env']);
  const uploadCall = calls.find((c) => c.method === 'POST' && c.path === '/api/studio/templates/upload');
  assert.deepEqual((uploadCall?.body as Record<string, unknown>)['contentBase64'], SAMPLE_ZIP_BASE64);
  assert.equal((uploadCall?.body as Record<string, unknown>)['visibility'], 'team');

  await api.createTemplateFromProject!({
    sourceProjectId: 'st-proj-1',
    sourcePath: 'C:\\work\\demo',
    name: 'Saved Site',
    visibility: 'team',
  });
  await api.createTemplateFromGit!({
    repoUrl: 'https://github.com/example/demo.git',
    ref: 'main',
    subdir: 'apps/site',
    visibility: 'team',
  });
  await api.updateTemplate!('team-web-template', { visibility: 'public', description: 'shared' });
  const versionRes = await api.addTemplateVersion!('team-web-template', {
    contentBase64: SAMPLE_ZIP_BASE64,
    fileName: 'v2.zip',
    changelog: 'v2',
  });
  assert.equal(versionRes.version, '1.0.1');
  assert.ok(calls.some((c) => c.method === 'PATCH' && c.path === '/api/studio/templates/team-web-template'));

  const registries = await api.listRegistries!();
  assert.equal(registries.items[0]?.id, 'reg-1');
  assert.equal(registries.items[0]?.templateCount, 2);
  const createdRegistry = await api.createRegistry!({ url: 'https://example.com/registry.json', name: 'Team Registry' });
  assert.equal(createdRegistry.id, 'reg-1');
  const syncRes = await api.syncRegistry!('reg-1');
  assert.equal(syncRes.synced, 2);
  assert.equal(syncRes.registry.templateCount, 2);
  const delReg = await api.deleteRegistry!('reg-1');
  assert.equal(delReg.deletedTemplates, 1);

  const preset = await api.createDesignPreset!({ name: 'Aurora', designMarkdown: '# Aurora', visibility: 'team' });
  assert.equal(preset.id, 'custom-aurora');
  assert.equal(preset.sourceType, 'custom');
  const delPreset = await api.deleteDesignPreset!('custom-aurora');
  assert.equal(delPreset.ok, true);
  const delTemplate = await api.deleteTemplate!('team-web-template');
  assert.equal(delTemplate.deleted, true);
});

test('端到端 DOM：模板市场拖拽上传 ZIP 并设为团队可见 → 详情声明 → 使用模板进入向导 → 创建并启动壳内实时预览', async () => {
  const env = setupDom();
  const state: {
    uploaded: StudioTemplateDetail | null;
    uploadCalls: unknown[];
    createCalls: unknown[];
    startCalls: string[];
    updateCalls: unknown[];
    deleted: string[];
  } = {
    uploaded: null,
    uploadCalls: [],
    createCalls: [],
    startCalls: [],
    updateCalls: [],
    deleted: [],
  };
  const api = createMarketMockApi(state);
  const { createRoot } = await import('react-dom/client');
  const { StudioPage } = await import('../src/features/studio/StudioPage.tsx');
  const root = createRoot(env.container);
  try {
    root.render(createElement(StudioPage, { api }));
    await waitFor(() => env.container.querySelector('[data-testid="studio-home"]'));

    // 1. 从工作台首页进入模板市场
    env.container.querySelector<HTMLButtonElement>('[data-testid="studio-entry-market-btn"]')!.click();
    await waitFor(() => env.container.querySelector('[data-testid="studio-template-market"]'));
    assert.ok(env.container.querySelector('[data-testid="studio-market-filters"]'));
    assert.ok(env.container.querySelector('[data-testid="studio-market-filter-project-type"]'));
    assert.ok(env.container.querySelector('[data-testid="studio-market-filter-source-type"]'));
    assert.ok(env.container.querySelector('[data-testid="studio-market-filter-tag"]'));

    // 2. 打开上传 ZIP 弹窗（拖拽落点 + 文件选择 + 团队可见）
    env.container.querySelector<HTMLButtonElement>('[data-testid="studio-market-upload-zip"]')!.click();
    await waitFor(() => env.container.querySelector('[data-testid="studio-template-zip-dialog"]'));
    assert.ok(env.container.querySelector('[data-testid="studio-template-zip-dropzone"]'));
    const fileInput = env.container.querySelector<HTMLInputElement>('[data-testid="studio-template-zip-file"]')!;
    const file = new env.window.File(['PK\u0003\u0004 demo zip bytes'], 'team-web.zip', {
      type: 'application/zip',
    });
    Object.defineProperty(fileInput, 'files', { value: [file], configurable: true });
    fileInput.dispatchEvent(new env.window.Event('change', { bubbles: true }));
    await waitFor(() =>
      (env.container.querySelector<HTMLInputElement>('[data-testid="studio-template-zip-name"]')?.value ?? '').includes('team-web'),
    );
    const nameInput = env.container.querySelector<HTMLInputElement>('[data-testid="studio-template-zip-name"]')!;
    setInputValue(env.window, nameInput, 'Team Web Template');
    const visibilitySelect = env.container.querySelector<HTMLSelectElement>('[data-testid="studio-template-zip-visibility"]')!;
    setSelectValue(env.window, visibilitySelect, 'team');
    const tagsInput = env.container.querySelector<HTMLInputElement>('[data-testid="studio-template-zip-tags"]')!;
    setInputValue(env.window, tagsInput, 'team, web');
    env.container.querySelector<HTMLButtonElement>('[data-testid="studio-template-zip-submit"]')!.click();

    // 3. 上传成功 → 市场中可见、详情展示第三方模板声明/目录树/版本
    await waitFor(() => state.uploaded);
    assert.equal(state.uploadCalls.length, 1);
    const uploadBody = state.uploadCalls[0] as Record<string, unknown>;
    assert.equal(uploadBody['fileName'], 'team-web.zip');
    assert.equal(uploadBody['visibility'], 'team');
    assert.equal(uploadBody['name'], 'Team Web Template');
    assert.ok(typeof uploadBody['contentBase64'] === 'string' && (uploadBody['contentBase64'] as string).length > 0);
    await waitFor(() => env.container.querySelector('[data-testid="studio-market-notice"]'));
    assert.match(
      env.container.querySelector('[data-testid="studio-market-notice"]')?.textContent ?? '',
      /团队可见/,
    );
    const detail = await waitFor(() => env.container.querySelector('[data-testid="studio-template-detail"]'));
    assert.ok(detail.querySelector('[data-testid="studio-template-third-party-warning"]'));
    assert.match(
      detail.querySelector('[data-testid="studio-template-detail-declarations"]')?.textContent ?? '',
      /react/,
    );
    assert.match(
      detail.querySelector('[data-testid="studio-template-detail-declarations"]')?.textContent ?? '',
      /vite build/,
    );
    assert.match(
      detail.querySelector('[data-testid="studio-template-detail-declarations"]')?.textContent ?? '',
      /devDependencies/,
    );
    assert.match(detail.textContent ?? '', /src/);
    assert.match(
      detail.querySelector('[data-testid="studio-template-detail-versions"]')?.textContent ?? '',
      /v1\.0\.0/,
    );
    await waitFor(() => env.container.querySelector('[data-testid="studio-market-card-team-web-template"]'));

    // 我的/团队模板 tab 展示管理入口（可见性调整）
    env.container.querySelector<HTMLButtonElement>('[data-testid="studio-market-tab-mine"]')!.click();
    await waitFor(() => env.container.querySelector('[data-testid="studio-mine-visibility-team-web-template"]'));
    const mineSelect = env.container.querySelector<HTMLSelectElement>('[data-testid="studio-mine-visibility-team-web-template"]')!;
    setSelectValue(env.window, mineSelect, 'public');
    await waitFor(() => state.updateCalls.length === 1);
    assert.deepEqual(state.updateCalls[0], { id: 'team-web-template', patch: { visibility: 'public' } });

    env.container.querySelector<HTMLButtonElement>('[data-testid="studio-market-tab-team"]')!.click();
    await waitFor(() => env.container.querySelector('[data-testid="studio-market-empty"]'));
    // 4. 使用此模板新建 → 向导默认选中该模板
    env.container.querySelector<HTMLButtonElement>('[data-testid="studio-market-tab-market"]')!.click();
    const useBtn = await waitFor(() => env.container.querySelector<HTMLButtonElement>('[data-testid="studio-market-use-team-web-template"]'));
    env.container.querySelector<HTMLButtonElement>('[data-testid="studio-preset-dark-tech"]')!.click();
    await waitFor(() => env.container.querySelector('[data-archetype][data-preset-id="dark-tech"]'));
    useBtn.click();
    await waitFor(() => env.container.querySelector('[data-testid="studio-create-wizard"]'));
    const selected = env.container.querySelector('[data-testid="studio-selected-template"]');
    assert.equal(selected?.getAttribute('data-template'), 'team-web-template');
    assert.equal(selected?.querySelector('[data-testid="studio-live-preview-canvas"]')?.getAttribute('data-preset-id'), 'dark-tech');
    assert.ok(!env.container.querySelector('[data-testid="studio-wizard-next"]'));

    // 5. 填写项目名与目录并创建 → 进入壳内工作台并自动启动实时预览
    const projectNameInput = env.container.querySelector<HTMLInputElement>('[data-testid="studio-wizard-name"]')!;
    setInputValue(env.window, projectNameInput, 'Team Market Site');
    const dirInput = env.container.querySelector<HTMLInputElement>('[data-testid="studio-wizard-dir"]')!;
    setInputValue(env.window, dirInput, 'C:\\work\\team-market-site');
    env.container.querySelector<HTMLButtonElement>('[data-testid="studio-wizard-submit"]')!.click();
    await waitFor(() => env.container.querySelector('[data-testid="studio-workspace"]'));
    assert.equal(state.createCalls.length, 1);
    assert.equal((state.createCalls[0] as { templateId?: string }).templateId, 'team-web-template');
    assert.equal((state.createCalls[0] as { designPresetId?: string }).designPresetId, 'dark-tech');
    const previewIframe = await waitFor(() => env.container.querySelector<HTMLIFrameElement>('[data-testid="studio-preview-iframe"]'));
    assert.ok(previewIframe, '进入工作台后应自动启动壳内实时预览 iframe');
    assert.equal(previewIframe.getAttribute('data-proxy-origin'), 'http://127.0.0.1:54321');
    assert.ok(state.startCalls.includes('st-created-1'), '应调用 S3 预览启动接口');

    // 6. 工作台顶部「另存为模板」入口存在
    assert.ok(env.container.querySelector('[data-testid="studio-save-as-template"]'));
  } finally {
    root.unmount();
    await flush(20);
    env.cleanup();
  }
});

test('DOM：市场源管理（添加并同步/删除）与自定义 DESIGN.md 上传/粘贴', async () => {
  const registry: StudioTemplateRegistryItem = {
    id: 'reg-1',
    name: 'Local Registry',
    url: 'https://example.com/registry.json',
    description: '',
    visibility: 'private',
    enabled: true,
    templateCount: 0,
    canManage: true,
  };
  let regList = [registry];
  const calls: Array<{ method: string; args: unknown[] }> = [];
  const api = createMockApi({
    async listRegistries() {
      return { items: regList.map((item) => ({ ...item })), total: regList.length };
    },
    async createRegistry(input) {
      calls.push({ method: 'createRegistry', args: [input] });
      return { ...registry, name: input.name ?? registry.name, url: input.url };
    },
    async syncRegistry(id) {
      calls.push({ method: 'syncRegistry', args: [id] });
      regList = [{ ...registry, templateCount: 2, lastSyncStatus: 'ok', lastSyncedAt: new Date().toISOString() }];
      return {
        registry: regList[0]!,
        synced: 2,
        created: 2,
        updated: 0,
        failed: [],
        total: 2,
      };
    },
    async deleteRegistry(id) {
      calls.push({ method: 'deleteRegistry', args: [id] });
      regList = [];
      return { ok: true, deletedTemplates: 2 };
    },
    async createDesignPreset(input) {
      calls.push({ method: 'createDesignPreset', args: [input] });
      const preset: StudioDesignPreset = {
        id: 'custom-aurora',
        name: input.name,
        description: input.description ?? '',
        category: 'custom',
        tags: input.tags ?? [],
        themeMode: input.themeMode ?? 'both',
        sourceType: 'custom',
        palette: { background: '#f7f7f5', foreground: '#181919', primary: '#242526' },
        typography: { fontSans: 'Inter', baseSizePx: 14, radius: '0.5rem' },
        previewSwatches: ['#181919', '#242526'],
        designMarkdown: input.designMarkdown,
      };
      return preset;
    },
    async deleteDesignPreset(id) {
      calls.push({ method: 'deleteDesignPreset', args: [id] });
      return { ok: true, id };
    },
  });

  let presetAdded = false;
  const env2 = setupDom();
  const { createRoot } = await import('react-dom/client');
  const { StudioTemplateMarket } = await import('../src/features/studio/templates/StudioTemplateMarket.tsx');
  const root = createRoot(env2.container);
  try {
    const render = (designPresets: readonly StudioDesignPreset[]) =>
      root.render(
        createElement(StudioTemplateMarket, {
          api,
          templates: [],
          designPresets,
          onBack: () => {},
          onUseTemplate: () => {},
          onDesignPresetsChanged: () => {
            presetAdded = true;
          },
        }),
      );
    render([...FALLBACK_DESIGN_PRESETS]);
    await waitFor(() => env2.container.querySelector('[data-testid="studio-template-market"]'));

    // 市场源
    env2.container.querySelector<HTMLButtonElement>('[data-testid="studio-market-tab-registries"]')!.click();
    await waitFor(() => env2.container.querySelector('[data-testid="studio-registry-tab"]'));
    await waitFor(() => env2.container.querySelector('[data-testid="studio-registry-row-reg-1"]'));
    const urlInput = env2.container.querySelector<HTMLInputElement>('[data-testid="studio-registry-url"]')!;
    setInputValue(env2.window, urlInput, 'https://example.com/registry.json');
    const regName = env2.container.querySelector<HTMLInputElement>('[data-testid="studio-registry-name"]')!;
    setInputValue(env2.window, regName, 'Local Registry');
    env2.container.querySelector<HTMLButtonElement>('[data-testid="studio-registry-create"]')!.click();
    await waitFor(() => calls.some((c) => c.method === 'syncRegistry'));
    assert.ok(calls.some((c) => c.method === 'createRegistry'));
    await waitFor(() => env2.container.querySelector('[data-testid="studio-market-notice"]'));
    assert.match(
      env2.container.querySelector('[data-testid="studio-market-notice"]')?.textContent ?? '',
      /同步完成/,
    );
    const removeRegistry = await waitFor(() => env2.container.querySelector<HTMLButtonElement>('[data-testid="studio-registry-delete-reg-1"]'));
    removeRegistry.click();
    await waitFor(() => calls.some((c) => c.method === 'deleteRegistry'));

    // 自定义 DESIGN.md
    env2.container.querySelector<HTMLButtonElement>('[data-testid="studio-market-tab-styles"]')!.click();
    await waitFor(() => env2.container.querySelector('[data-testid="studio-styles-tab"]'));
    const presetName = env2.container.querySelector<HTMLInputElement>('[data-testid="studio-design-preset-name"]')!;
    setInputValue(env2.window, presetName, 'Aurora');
    const markdownInput = env2.container.querySelector<HTMLTextAreaElement>('[data-testid="studio-design-preset-markdown"]')!;
    setInputValue(env2.window, markdownInput, '# Aurora\n\n- 主色 #38bdf8\n- 圆角 12px');
    const presetVisibility = env2.container.querySelector<HTMLSelectElement>('[data-testid="studio-design-preset-visibility"]')!;
    setSelectValue(env2.window, presetVisibility, 'team');
    env2.container.querySelector<HTMLButtonElement>('[data-testid="studio-design-preset-submit"]')!.click();
    await waitFor(() => calls.some((c) => c.method === 'createDesignPreset'));
    const presetCall = calls.find((c) => c.method === 'createDesignPreset');
    assert.equal((presetCall?.args[0] as { visibility?: string }).visibility, 'team');
    assert.match((presetCall?.args[0] as { designMarkdown?: string }).designMarkdown ?? '', /主色 #38bdf8/);
    await waitFor(() => presetAdded);
    // 模拟父组件刷新预设列表后，出现自定义预设与删除按钮
    render([
      ...FALLBACK_DESIGN_PRESETS,
      {
        id: 'custom-aurora',
        name: 'Aurora',
        description: '',
        category: 'custom',
        tags: ['team'],
        themeMode: 'dark',
        sourceType: 'custom',
        palette: { background: '#0b1020', foreground: '#e2e8f0', primary: '#38bdf8' },
        typography: { fontSans: 'Inter', baseSizePx: 14, radius: '12px' },
        previewSwatches: ['#0b1020', '#38bdf8'],
        designMarkdown: '# Aurora',
      },
    ]);
    const delPreset = await waitFor(() =>
      env2.container.querySelector<HTMLButtonElement>('[data-testid="studio-design-preset-delete-custom-aurora"]'),
    );
    delPreset.click();
    await waitFor(() => calls.some((c) => c.method === 'deleteDesignPreset'));
    // 官方内置预设不出现删除按钮
    assert.equal(
      env2.container.querySelector('[data-testid="studio-design-preset-delete-dark-tech"]'),
      null,
    );
  } finally {
    root.unmount();
    await flush(20);
    env2.cleanup();
  }
});
