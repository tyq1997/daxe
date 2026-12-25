import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { JSDOM } from 'jsdom';
import { createElement } from 'react';
import { Shell } from '../src/components/layout/shell.ts';
import { breadcrumbs, pageLabel, parseRoute } from '../src/features/navigation/routes.ts';
import { buildCommands } from '../src/features/command/model.ts';
import { ROUTE_STYLE_NAMES } from '../src/lib/route-style.ts';
import {
  STUDIO_BRIDGE_CHANNEL,
  STUDIO_PREVIEW_SANDBOX,
  postMessageToPreviewIframe,
  validatePreviewIframeTarget,
  verifyStudioPreviewMessage,
} from '../src/features/studio/bridge-security.ts';
import {
  FALLBACK_DESIGN_PRESETS,
  FALLBACK_OFFICIAL_TEMPLATES,
  ProjectTypeRegistry,
  type PreviewTarget,
  type StudioProjectRecord,
  type StudioRuntimeStatus,
} from '../src/features/studio/contracts.ts';
import {
  advanceWizardStep,
  createInitialWizardState,
  inferWebProjectStructure,
  resolveTargetProjectPath,
  retreatWizardStep,
  sanitizeProjectFolderName,
  selectWizardProjectType,
  selectWizardTemplate,
} from '../src/features/studio/wizard-model.ts';
import {
  createStudioApi,
  dispatchStudioSseEvent,
  type StudioApi,
  type StudioSessionEventHandlers,
} from '../src/features/studio/studio-api.ts';
import type { ApiClient } from '../src/lib/api.ts';
import type { ChatTransport } from '../src/features/chat/useChatDock.ts';

const HERE = dirname(fileURLToPath(import.meta.url));
const WEB = resolve(HERE, '..');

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

const flush = (ms = 35) => new Promise((r) => setTimeout(r, ms));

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

function createMockStudioApi(overrides: Partial<StudioApi> = {}): StudioApi {
  return {
    async listTemplates() {
      return { items: [...FALLBACK_OFFICIAL_TEMPLATES], fromFallback: false };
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
      return [{ id: 'daxe-p1', name: '官网改版项目', description: '关联测试' }];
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
        daxeProjectId: input.daxeProjectId ?? null,
        templateId: input.templateId,
        designPresetId: input.designPresetId ?? null,
        adapter: 'vite-web',
        packageManager: 'pnpm',
        previewKind: 'web',
        services: [{ id: 'web', role: 'frontend', adapter: 'vite-web', cwd: '.', packageManager: 'pnpm' }],
        updatedAt: new Date().toISOString(),
      };
      return { project, session: null };
    },
    async detectLocalDirectory(projectRoot) {
      return inferWebProjectStructure({
        projectRoot,
        files: ['package.json', 'pnpm-lock.yaml', 'vite.config.ts', 'src/App.tsx'],
        packageJson: {
          name: 'demo-vite',
          dependencies: { react: '^19.0.0' },
          devDependencies: { vite: '^6.0.0' },
          scripts: { dev: 'vite', build: 'vite build' },
        },
      });
    },
    async importLocalProject(input) {
      return {
        project: {
          id: 'st-imported-1',
          name: input.name ?? 'demo-vite',
          projectType: 'web',
          rootPath: input.projectRoot,
          adapter: 'vite-web',
          packageManager: 'pnpm',
          previewKind: 'web',
          services: [{ id: 'web', role: 'frontend', adapter: 'vite-web', cwd: '.', packageManager: 'pnpm' }],
          updatedAt: new Date().toISOString(),
        },
        detection: null,
        session: null,
      };
    },
    async startPreview(projectId) {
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
      return [
        {
          name: 'src',
          path: 'src',
          kind: 'directory',
          children: [{ name: 'App.tsx', path: 'src/App.tsx', kind: 'file' }],
        },
        { name: 'package.json', path: 'package.json', kind: 'file' },
      ];
    },
    async readFile(_projectId, relPath) {
      return {
        path: relPath,
        content: `// ${relPath}\nexport function App() { return <h1>Hello Studio</h1>; }\n`,
      };
    },
    async subscribeSessionEvents() {},
    // TAN-11270 新增 API 的默认桩（单测按需 overrides）
    async beginAiTurn() {
      return {
        id: 'mock-turn-1',
        sessionId: 'sess-1',
        status: 'open' as const,
        createdAt: new Date().toISOString(),
        userDirtyFiles: [],
        changes: [],
        additions: 0,
        deletions: 0,
        baselineScreenshot: null,
      };
    },
    async finishAiTurn() {
      return {
        id: 'mock-turn-1',
        sessionId: 'sess-1',
        status: 'completed' as const,
        createdAt: new Date().toISOString(),
        userDirtyFiles: [],
        changes: [],
        additions: 0,
        deletions: 0,
        baselineScreenshot: null,
      };
    },
    async getAiTurnChanges() {
      return { turn: null, items: [], userDirtyFiles: [], canRollback: false };
    },
    async getAiFileDiff() {
      throw new Error('尚无 Diff');
    },
    async rollbackAiTurn() {
      throw new Error('尚无 AI 修改可撤销');
    },
    async getBuildState() {
      return null;
    },
    async buildSession() {
      return {
        ok: true,
        durationMs: 1,
        outputDir: 'dist',
        artifacts: [],
        diagnostics: [],
        logs: [],
      };
    },
    async startArtifactPreview() {
      return {
        sessionId: 'sess-1',
        url: 'http://127.0.0.1:59999',
        port: 59999,
        startedAt: new Date().toISOString(),
      };
    },
    async stopArtifactPreview() {},
    async getArtifactPreview() {
      return null;
    },
    async revealArtifacts() {},
    ...overrides,
  };
}

test('导航、路由、命令面板与按需样式：左侧栏工作区包含「开发工作台」并走懒加载路由', () => {
  const html = Shell('expanded', 'light');
  const workspaceNav = html.slice(html.indexOf('工作区导航'), html.indexOf('工作台导航'));
  assert.ok(workspaceNav.includes('开发工作台'), '工作区导航应新增「开发工作台」入口');
  assert.ok(workspaceNav.includes('href="#/studio"'), '开发工作台入口应指向 #/studio');

  assert.equal(parseRoute('#/studio').page, 'studio');
  assert.equal(parseRoute('#/studio?project=st-1').page, 'studio');
  assert.equal(pageLabel('studio'), '开发工作台');
  assert.deepEqual(
    breadcrumbs({ page: 'studio', teamId: null }).map((c) => c.label),
    ['daxe', '工作区', '开发工作台'],
  );

  const commands = buildCommands({ teamId: null });
  assert.ok(commands.some((c) => c.id === 'studio' && c.label === '开发工作台'));

  assert.ok((ROUTE_STYLE_NAMES as readonly string[]).includes('studio'));
  assert.ok(existsSync(resolve(WEB, 'src/styles/routes/studio.css')));
  assert.ok(existsSync(resolve(WEB, 'src/styles/routes/partials/studio.css')));

  const mainSource = readFileSync(resolve(WEB, 'src/main.ts'), 'utf8');
  assert.match(mainSource, /import\('\.\/features\/studio\/StudioPage\.tsx'\)/);
  assert.doesNotMatch(mainSource, /^import\s+.*StudioPage/m);
});

test('跨源安全校验：同源/非法协议预览 URL 严格拦截，跨源独立端口放行；非法 nonce/origin 消息 100% 忽略', () => {
  const hostOrigin = 'http://127.0.0.1:5180';

  // 同源必须拦截，杜绝预览页接触 localStorage['daex.token'] 或 window.daexDesktop
  const sameOrigin = validatePreviewIframeTarget('http://127.0.0.1:5180/index.html', hostOrigin);
  assert.equal(sameOrigin.ok, false);
  if (!sameOrigin.ok) assert.equal(sameOrigin.code, 'SAME_ORIGIN_FORBIDDEN');

  // 相对路径必然回落到同源，必须拦截
  const relativePath = validatePreviewIframeTarget('/preview/index.html', hostOrigin);
  assert.equal(relativePath.ok, false);

  // 非 http/https 协议必须拦截
  const jsProto = validatePreviewIframeTarget('javascript:alert(1)', hostOrigin);
  assert.equal(jsProto.ok, false);
  if (!jsProto.ok) assert.equal(jsProto.code, 'UNSAFE_PROTOCOL');

  // 独立跨源端口允许加载
  const proxyTarget = validatePreviewIframeTarget('http://127.0.0.1:54321/', hostOrigin);
  assert.equal(proxyTarget.ok, true);
  if (proxyTarget.ok) {
    assert.equal(proxyTarget.origin, 'http://127.0.0.1:54321');
    assert.equal(proxyTarget.port, '54321');
  }

  // postMessage 四重校验：source / origin / channel / sessionNonce
  const expectedOrigin = 'http://127.0.0.1:54321';
  const expectedNonce = 'nonce-studio-secret-123456';
  const fakeWindow = { id: 'iframe-win' };

  const valid = verifyStudioPreviewMessage(
    {
      origin: expectedOrigin,
      source: fakeWindow,
      data: {
        channel: STUDIO_BRIDGE_CHANNEL,
        version: 1,
        nonce: expectedNonce,
        type: 'hmr:update',
        payload: { status: 'updated', durationMs: 36, modules: ['src/App.tsx'] },
      },
    },
    { expectedOrigin, expectedNonce, expectedSource: fakeWindow },
  );
  assert.equal(valid.ok, true);

  // 非法 nonce 被拒
  const badNonce = verifyStudioPreviewMessage(
    {
      origin: expectedOrigin,
      source: fakeWindow,
      data: {
        channel: STUDIO_BRIDGE_CHANNEL,
        version: 1,
        nonce: 'wrong-nonce-00000000',
        type: 'nav:changed',
        payload: { url: 'http://127.0.0.1:54321/evil', route: '/evil' },
      },
    },
    { expectedOrigin, expectedNonce, expectedSource: fakeWindow },
  );
  assert.equal(badNonce.ok, false);
  if (!badNonce.ok) assert.equal(badNonce.reason, 'nonce_mismatch');

  // 非法 origin 被拒
  const badOrigin = verifyStudioPreviewMessage(
    {
      origin: 'http://127.0.0.1:9999',
      source: fakeWindow,
      data: {
        channel: STUDIO_BRIDGE_CHANNEL,
        version: 1,
        nonce: expectedNonce,
        type: 'nav:changed',
        payload: { url: 'http://127.0.0.1:9999/evil', route: '/evil' },
      },
    },
    { expectedOrigin, expectedNonce, expectedSource: fakeWindow },
  );
  assert.equal(badOrigin.ok, false);
  if (!badOrigin.ok) assert.equal(badOrigin.reason, 'origin_mismatch');

  // Host → Preview 发送严格禁止 '*' targetOrigin
  const sent: Array<{ msg: unknown; targetOrigin: string }> = [];
  const targetWin = { postMessage: (msg: unknown, targetOrigin: string) => sent.push({ msg, targetOrigin }) };
  assert.equal(postMessageToPreviewIframe(targetWin, '*', expectedNonce, 'preview:reload', { hard: false }), false);
  assert.equal(
    postMessageToPreviewIframe(targetWin, expectedOrigin, expectedNonce, 'preview:reload', { hard: false }),
    true,
  );
  assert.equal(sent.length, 1);
  assert.equal(sent[0]?.targetOrigin, expectedOrigin);
});

test('数据驱动向导模型：ProjectTypeRegistry 校验、步骤流转与目录自动探测', () => {
  const registry = new ProjectTypeRegistry();
  assert.equal(registry.isEnabled('web'), true);
  assert.equal(registry.isEnabled('app'), false);
  assert.equal(registry.isEnabled('game'), false);

  let state = createInitialWizardState({ registry });
  assert.equal(state.step, 1);
  assert.equal(state.projectType, 'web');

  // 未启用扩展占位类型不会被误选中
  state = selectWizardProjectType(state, 'app', registry, FALLBACK_OFFICIAL_TEMPLATES);
  assert.equal(state.projectType, 'web');

  // 步骤 1 → 2
  const step2 = advanceWizardStep(state, { registry, templates: FALLBACK_OFFICIAL_TEMPLATES });
  assert.equal(step2.validation.ok, true);
  assert.equal(step2.state.step, 2);

  // 步骤 2 切换模板与视觉预设 → 步骤 3
  state = selectWizardTemplate(step2.state, FALLBACK_OFFICIAL_TEMPLATES[1]!, FALLBACK_DESIGN_PRESETS);
  assert.equal(state.templateId, 'web-admin-vite');
  assert.equal(state.designPresetId, 'enterprise-dense');

  const step3 = advanceWizardStep(state, { registry, templates: FALLBACK_OFFICIAL_TEMPLATES });
  assert.equal(step3.validation.ok, true);
  assert.equal(step3.state.step, 3);

  // 返回上一步
  assert.equal(retreatWizardStep(step3.state).step, 2);

  // 目录自动探测：Vite + React + pnpm 与纯静态 HTML
  const viteDet = inferWebProjectStructure({
    projectRoot: 'C:\\work\\my-site',
    files: ['package.json', 'pnpm-lock.yaml', 'vite.config.ts'],
    packageJson: {
      name: 'my-site',
      dependencies: { react: '^19.0.0' },
      devDependencies: { vite: '^6.0.0' },
      scripts: { dev: 'vite', build: 'vite build' },
    },
  });
  assert.equal(viteDet.adapter, 'vite-web');
  assert.equal(viteDet.packageManager, 'pnpm');
  assert.equal(viteDet.framework, 'React + Vite');
  assert.equal(viteDet.devCommand, 'pnpm run dev');

  const staticDet = inferWebProjectStructure({
    projectRoot: '/tmp/landing',
    files: ['index.html', 'style.css'],
    packageJson: null,
  });
  assert.equal(staticDet.adapter, 'generic-web');
  assert.equal(staticDet.packageManager, 'none');
});

test('向导组件 DOM 测试：项目首页、3 步新建向导流转（含 chooseDirectory）与「我的项目」手动导入探测', async () => {
  const env = setupDom('http://127.0.0.1:5180/#/studio');

  let chosenDirCalls = 0;
  (env.window as unknown as { daexDesktop?: { chooseDirectory: () => Promise<string> } }).daexDesktop = {
    chooseDirectory: async () => {
      chosenDirCalls += 1;
      return 'C:\\work\\studio-demo';
    },
  };

  let submittedInput: unknown = null;
  const api = createMockStudioApi({
    async createFromTemplate(input) {
      submittedInput = input;
      return createMockStudioApi().createFromTemplate(input);
    },
  });

  const { createRoot } = await import('react-dom/client');
  const { StudioPage } = await import('../src/features/studio/StudioPage.tsx');
  const root = createRoot(env.container);
  try {
    root.render(createElement(StudioPage, { api }));
    await flush(80);

    assert.match(env.container.querySelector('[data-testid="studio-home"] h1')!.textContent!, /我的项目/);
    assert.match(env.container.querySelector('[data-testid="studio-entry-market-btn"]')!.textContent!, /模板库/);
    assert.ok(env.container.querySelector('[data-testid="studio-home-import"]'));
    assert.ok(env.container.querySelector('[data-testid="studio-entry-create-btn"]'));
    assert.ok(env.container.querySelector('[data-testid="studio-entry-projects-btn"]'));
    assert.ok(env.container.querySelector('[data-testid="studio-entry-market-btn"]'));

    // 2. 点击「新建项目」→ 第 1 步：Web 启用，App/游戏/后端/AI 禁用占位
    env.container.querySelector<HTMLButtonElement>('[data-testid="studio-entry-create-btn"]')!.click();
    await flush(40);
    assert.ok(env.container.querySelector('[data-testid="studio-wizard-step-1"]'));
    assert.equal(
      env.container.querySelector('[data-testid="studio-type-web"]')?.getAttribute('data-enabled'),
      'true',
    );
    assert.equal(
      env.container.querySelector<HTMLButtonElement>('[data-testid="studio-type-app"]')?.disabled,
      true,
    );
    assert.equal(
      env.container.querySelector<HTMLButtonElement>('[data-testid="studio-type-game"]')?.disabled,
      true,
    );

    // 下一步 → 第 2 步：选择模板与 DESIGN.md 视觉风格卡片
    env.container.querySelector<HTMLButtonElement>('[data-testid="studio-wizard-next"]')!.click();
    await flush(40);
    assert.ok(env.container.querySelector('[data-testid="studio-wizard-step-2"]'));
    env.container.querySelector<HTMLButtonElement>('[data-testid="studio-template-web-admin-vite"]')!.click();
    env.container.querySelector<HTMLButtonElement>('[data-testid="studio-preset-dark-tech"]')!.click();
    await flush(30);

    // 下一步 → 第 3 步：调用桌面端 chooseDirectory 并提交创建
    env.container.querySelector<HTMLButtonElement>('[data-testid="studio-wizard-next"]')!.click();
    await flush(40);
    assert.ok(env.container.querySelector('[data-testid="studio-wizard-step-3"]'));

    const nameInput = env.container.querySelector<HTMLInputElement>('[data-testid="studio-wizard-name"]')!;
    setInputValue(env.window, nameInput, '控制台演示');
    await flush(20);
    env.container.querySelector<HTMLButtonElement>('[data-testid="studio-wizard-choose-dir"]')!.click();
    await flush(50);
    assert.equal(chosenDirCalls, 1);
    assert.equal(
      env.container.querySelector<HTMLInputElement>('[data-testid="studio-wizard-dir"]')?.value,
      'C:\\work\\studio-demo',
    );

    env.container.querySelector<HTMLButtonElement>('[data-testid="studio-wizard-submit"]')!.click();
    await flush(100);

    assert.ok(submittedInput, '提交向导应调用 createFromTemplate');
    assert.equal((submittedInput as { name?: string }).name, '控制台演示');
    assert.ok(env.container.querySelector('[data-testid="studio-workspace"]'), '创建成功后应直接进入壳内直嵌工作台');

    // 3. 返回首页 → 进入「我的项目」→ 检查环境状态并测试手动添加项目自动探测
    env.container.querySelector<HTMLButtonElement>('[data-testid="studio-workspace-back"]')!.click();
    await flush(40);
    env.container.querySelector<HTMLButtonElement>('[data-testid="studio-entry-projects-btn"]')!.click();
    await flush(60);
    assert.ok(env.container.querySelector('[data-testid="studio-projects-view"]'));
    assert.match(env.container.querySelector('[data-testid="studio-env-status"]')?.textContent ?? '', /就绪/);
    env.container.querySelector<HTMLButtonElement>('[data-testid="studio-entry-import-btn"]')!.click();
    await flush(40);
    assert.ok(env.container.querySelector('[data-testid="studio-import-wizard"]'));
    const importPath = env.container.querySelector<HTMLInputElement>('[data-testid="studio-import-path"]')!;
    setInputValue(env.window, importPath, 'C:\\work\\existing-vite');
    await flush(30);
    env.container.querySelector<HTMLButtonElement>('[data-testid="studio-import-detect-btn"]')!.click();
    await flush(60);
    assert.equal(
      env.container.querySelector('[data-testid="studio-detect-framework"]')?.textContent,
      'React + Vite',
    );
    assert.equal(
      env.container.querySelector('[data-testid="studio-detect-pm"]')?.textContent,
      'pnpm',
    );
  } finally {
    root.unmount();
    await flush(10);
    env.cleanup();
  }
});

test('工作台布局、沙箱 iframe 安全隔离、非法 nonce 忽略与聊天引擎复用 DOM 测试', async () => {
  const env = setupDom('http://127.0.0.1:5180/#/studio');
  env.window.localStorage.clear();

  const project: StudioProjectRecord = {
    id: 'st-proj-1',
    name: 'Studio 演示站',
    projectType: 'web',
    rootPath: 'C:\\work\\studio-demo',
    adapter: 'vite-web',
    packageManager: 'pnpm',
    previewKind: 'web',
    services: [{ id: 'web', role: 'frontend', adapter: 'vite-web', cwd: '.', packageManager: 'pnpm' }],
    updatedAt: new Date().toISOString(),
  };

  const sessionNonce = 'studio-nonce-secure-abcdef01';
  const proxyOrigin = 'http://127.0.0.1:54321';
  const initialSession: StudioRuntimeStatus = {
    sessionId: 'sess-1',
    serviceId: 'web',
    phase: 'ready',
    previewTarget: {
      kind: 'web',
      sessionId: 'sess-1',
      serviceId: 'web',
      url: `${proxyOrigin}/`,
      proxyPort: 54321,
      sessionNonce,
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

  const sentPrompts: string[] = [];
  const mockTransport: ChatTransport = {
    async send(prompt, { onDelta }) {
      sentPrompts.push(prompt);
      onDelta('已将首页主标题修改为「Daxe Studio 实时热更新」。');
    },
  };

  const { createRoot } = await import('react-dom/client');
  const { StudioWorkspace } = await import('../src/features/studio/StudioWorkspace.tsx');
  const root = createRoot(env.container);
  try {
    root.render(
      createElement(StudioWorkspace, {
        api: createMockStudioApi(),
        project,
        initialSession,
        chatTransport: mockTransport,
        hostOrigin: 'http://127.0.0.1:5180',
        onBackHome: () => {},
      }),
    );
    await flush(80);

    // 1. 默认专注模式：无文件树、左 AI 对话 + 右跨源沙箱 iframe
    assert.equal(env.container.querySelector('[data-testid="studio-workspace"]')?.getAttribute('data-mode'), 'focus');
    assert.equal(env.container.querySelector('[data-testid="studio-file-tree-pane"]'), null);
    assert.ok(env.container.querySelector('[data-testid="studio-chat-pane"]'));

    const iframe = env.container.querySelector<HTMLIFrameElement>('[data-testid="studio-preview-iframe"]');
    assert.ok(iframe, '跨源独立端口代理应渲染沙箱 iframe');
    assert.equal(iframe.getAttribute('sandbox'), STUDIO_PREVIEW_SANDBOX);
    assert.equal(iframe.getAttribute('sandbox')?.includes('allow-top-navigation'), false);
    assert.equal(iframe.getAttribute('referrerpolicy'), 'no-referrer');
    assert.equal(iframe.getAttribute('data-proxy-origin'), proxyOrigin);
    assert.notEqual(iframe.getAttribute('data-proxy-origin'), 'http://127.0.0.1:5180');

    // 2. 非法 nonce 与错误 origin 消息必须被静默忽略
    const iframeWin = iframe.contentWindow;
    env.window.dispatchEvent(
      new env.window.MessageEvent('message', {
        origin: proxyOrigin,
        source: iframeWin,
        data: {
          channel: STUDIO_BRIDGE_CHANNEL,
          version: 1,
          nonce: 'forged-bad-nonce-999999',
          type: 'nav:changed',
          payload: { url: `${proxyOrigin}/hacked`, route: '/hacked' },
        },
      }),
    );
    env.window.dispatchEvent(
      new env.window.MessageEvent('message', {
        origin: 'http://127.0.0.1:5180',
        source: iframeWin,
        data: {
          channel: STUDIO_BRIDGE_CHANNEL,
          version: 1,
          nonce: sessionNonce,
          type: 'runtime:error',
          payload: { diagnostic: { message: 'spoofed error' } },
        },
      }),
    );
    await flush(40);
    assert.equal(
      env.container.querySelector<HTMLInputElement>('[data-testid="studio-route-input"]')?.value,
      '/',
      '非法 nonce 的 nav:changed 必须被忽略',
    );
    assert.match(
      env.container.querySelector('[data-testid="studio-status-errors"]')?.textContent ?? '',
      /错误 0/,
      '错误 origin 的 runtime:error 必须被忽略',
    );
    assert.match(
      env.container.querySelector('[data-testid="studio-bridge-rejected-count"]')?.textContent ?? '',
      /已拦截 2/,
    );

    // 3. 合法 origin + 正确 sessionNonce 消息应正常更新路由、HMR 耗时与错误状态
    env.window.dispatchEvent(
      new env.window.MessageEvent('message', {
        origin: proxyOrigin,
        source: iframeWin,
        data: {
          channel: STUDIO_BRIDGE_CHANNEL,
          version: 1,
          nonce: sessionNonce,
          type: 'nav:changed',
          payload: { url: `${proxyOrigin}/pricing`, route: '/pricing' },
        },
      }),
    );
    env.window.dispatchEvent(
      new env.window.MessageEvent('message', {
        origin: proxyOrigin,
        source: iframeWin,
        data: {
          channel: STUDIO_BRIDGE_CHANNEL,
          version: 1,
          nonce: sessionNonce,
          type: 'hmr:update',
          payload: { status: 'updated', durationMs: 42, modules: ['src/App.tsx'] },
        },
      }),
    );
    env.window.dispatchEvent(
      new env.window.MessageEvent('message', {
        origin: proxyOrigin,
        source: iframeWin,
        data: {
          channel: STUDIO_BRIDGE_CHANNEL,
          version: 1,
          nonce: sessionNonce,
          type: 'runtime:error',
          payload: { diagnostic: { source: 'runtime', message: 'ReferenceError: foo is not defined' } },
        },
      }),
    );
    await flush(50);
    assert.equal(
      env.container.querySelector<HTMLInputElement>('[data-testid="studio-route-input"]')?.value,
      '/pricing',
    );
    assert.match(env.container.querySelector('[data-testid="studio-status-hmr"]')?.textContent ?? '', /42ms/);
    assert.match(env.container.querySelector('[data-testid="studio-status-errors"]')?.textContent ?? '', /错误 1/);

    // 4. 一键切换开发模式：文件树出现 + 右侧预览/代码/日志标签 + 视口切换 + 底部面板展开
    env.container.querySelector<HTMLButtonElement>('[data-testid="studio-mode-dev"]')!.click();
    await flush(80);
    assert.equal(env.container.querySelector('[data-testid="studio-workspace"]')?.getAttribute('data-mode'), 'dev');
    assert.ok(env.container.querySelector('[data-testid="studio-file-tree-pane"]'));
    assert.ok(env.container.querySelector('[data-testid="studio-right-tab-code"]'));
    assert.equal(env.window.localStorage.getItem('daex.studio.layoutMode'), 'dev');

    // 切换移动端视口
    env.container.querySelector<HTMLButtonElement>('[data-testid="studio-viewport-mobile"]')!.click();
    await flush(30);
    assert.equal(
      env.container.querySelector('[data-testid="studio-preview-stage"]')?.getAttribute('data-viewport'),
      'mobile',
    );

    // 点击状态条「错误 1」展开底部面板并查看错误问题
    env.container.querySelector<HTMLButtonElement>('[data-testid="studio-status-errors"]')!.click();
    await flush(30);
    assert.equal(env.container.querySelector('[data-testid="studio-bottom-panel"]')?.getAttribute('data-open'), 'true');
    assert.match(env.container.querySelector('[data-testid="studio-problems-list"]')?.textContent ?? '', /ReferenceError/);

    // 5. 左侧复用聊天引擎发送消息并渲染助手流式回复
    const chatInput = env.container.querySelector<HTMLTextAreaElement>('[data-testid="studio-chat-input"]')!;
    setInputValue(env.window, chatInput, '把首页标题改为 Daxe Studio 实时热更新');
    await flush(25);
    env.container.querySelector<HTMLButtonElement>('[data-testid="studio-chat-send"]')!.click();
    await flush(60);
    assert.equal(sentPrompts.length, 1);
    assert.match(env.container.querySelector('[data-testid="studio-chat-panel"]')?.textContent ?? '', /实时热更新/);
  } finally {
    root.unmount();
    await flush(10);
    env.cleanup();
  }
});

test('PreviewSurface 安全拦截与多形态分发：同源目标禁止渲染 iframe，非 Web 形态按 kind 分发', async () => {
  const env = setupDom('http://127.0.0.1:5180/#/studio');

  const { createRoot } = await import('react-dom/client');
  const { PreviewSurface } = await import('../src/features/studio/PreviewSurface.tsx');
  const root = createRoot(env.container);
  try {
    // 1. 同源目标严禁渲染 iframe
    const sameOriginTarget: PreviewTarget = {
      kind: 'web',
      sessionId: 's-bad',
      serviceId: 'web',
      url: 'http://127.0.0.1:5180/evil',
      sessionNonce: 'nonce-12345678',
      route: '/',
      capabilities: {
        supportsInspector: true,
        supportsScreenshot: true,
        supportsHmr: true,
        supportsViewportSwitch: true,
        supportsAnnotations: true,
      },
    };
    root.render(
      createElement(PreviewSurface, {
        target: sameOriginTarget,
        phase: 'ready',
        viewport: 'desktop',
        route: '/',
        reloadNonce: 0,
        hostOrigin: 'http://127.0.0.1:5180',
      }),
    );
    await flush(40);
    assert.equal(env.container.querySelector('[data-testid="studio-preview-iframe"]'), null, '同源目标绝不可渲染 iframe');
    assert.ok(env.container.querySelector('[data-testid="studio-preview-security-block"]'));

    // 2. device-stream / api-console 按 kind 分发扩展承载面
    root.render(
      createElement(PreviewSurface, {
        target: {
          ...sameOriginTarget,
          kind: 'device-stream',
          url: undefined,
          streamUrl: 'ws://127.0.0.1:56000/stream',
        },
        phase: 'ready',
        viewport: 'desktop',
        route: '/',
        reloadNonce: 0,
      }),
    );
    await flush(40);
    assert.ok(env.container.querySelector('[data-testid="studio-preview-device-stream"]'));

    root.render(
      createElement(PreviewSurface, {
        target: {
          ...sameOriginTarget,
          kind: 'api-console',
          url: 'http://127.0.0.1:54322',
        },
        phase: 'ready',
        viewport: 'desktop',
        route: '/',
        reloadNonce: 0,
      }),
    );
    await flush(40);
    assert.ok(env.container.querySelector('[data-testid="studio-preview-api-console"]'));
  } finally {
    root.unmount();
    await flush(10);
    env.cleanup();
  }
});

test('S2/S3 严格契约对齐：新建/导入请求体零多余键、自动向 S3 注册、预览 start 与文件内容走真实路由', async () => {
  const calls: Array<{ method: string; path: string; body?: unknown; query?: unknown }> = [];
  const fakeClient: ApiClient = {
    async request() {
      throw new Error('unexpected direct request');
    },
    async get<T>(path: string, options?: { query?: Record<string, unknown> }) {
      calls.push({ method: 'GET', path, query: options?.query });
      if (path === '/api/studio/projects/s3-proj-99/files/content') {
        return {
          path: 'src/App.tsx',
          sizeBytes: 48,
          mtimeMs: Date.now(),
          encoding: 'utf8',
          binary: false,
          truncated: false,
          content: 'export default function App() { return <h1>Hi</h1>; }',
        } as T;
      }
      if (path === '/api/studio/projects/s3-proj-99/files') {
        return {
          root: '.',
          entries: [
            {
              name: 'src',
              path: 'src',
              type: 'dir',
              children: [{ name: 'App.tsx', path: 'src/App.tsx', type: 'file', sizeBytes: 48 }],
            },
          ],
        } as T;
      }
      return {} as T;
    },
    async post<T>(path: string, body?: unknown) {
      calls.push({ method: 'POST', path, body });
      if (path === '/api/studio/env/check') {
        return {
          ok: true,
          platform: 'win32',
          arch: 'x64',
          tools: {
            node: { tool: 'node', available: true, version: '22.14.0', rawOutput: 'v22.14.0', meetsMinVersion: true },
            pnpm: { tool: 'pnpm', available: true, version: '10.34.9', rawOutput: '10.34.9', meetsMinVersion: true },
            npm: { tool: 'npm', available: true, version: '10.9.0', rawOutput: '10.9.0', meetsMinVersion: true },
            git: { tool: 'git', available: false, version: null, rawOutput: null, meetsMinVersion: false, hint: '请安装 Git' },
          },
          recommendedPackageManager: 'pnpm',
          missingHints: ['请安装 Git'],
          checkedAt: '2026-12-24T06:00:00.000Z',
        } as T;
      }
      if (path === '/api/studio/projects/from-template') {
        return {
          taskId: 'task-001',
          targetDir: 'C:\\work\\my-site',
          template: {
            id: 'web-react-vite',
            name: 'React + Vite',
            version: '1.0.0',
            sourceType: 'builtin',
            projectType: 'web',
            adapter: 'vite-web',
          },
          designPreset: { id: 'minimal-mono', name: '极简黑白', category: 'minimal' },
          config: { schemaVersion: 1, project: { name: '我的官网', type: 'web' }, services: [] },
          writtenFiles: ['package.json'],
          envCheck: null,
          git: null,
          install: null,
          daxeProject: { projectId: 'daxe-p1', teamId: 'team-1', created: false },
          memory: { written: true },
        } as T;
      }
      if (path === '/api/studio/projects/import') {
        const b = body as { dirPath: string; dryRun?: boolean };
        return {
          dirPath: b.dirPath,
          dryRun: Boolean(b.dryRun),
          detected: {
            detectorId: 'vite-web',
            projectType: 'web',
            framework: 'React + Vite',
            adapter: 'vite-web',
            role: 'frontend',
            previewKind: 'web',
            packageManager: 'pnpm',
            commands: { dev: 'pnpm run dev', build: 'pnpm run build' },
            confidence: 0.96,
            reason: '检测到 vite.config.ts',
          },
          config: { schemaVersion: 1, project: { name: 'imported-site', type: 'web' }, services: [] },
          existingConfigPreserved: false,
          writtenFiles: b.dryRun ? [] : ['.daxe/project.yaml'],
          daxeProject: null,
          memory: null,
        } as T;
      }
      if (path === '/api/studio/projects') {
        const b = body as { workspacePath: string; name?: string; projectId?: string | null; adapterId?: string };
        return {
          id: 's3-proj-99',
          projectId: b.projectId ?? null,
          teamId: null,
          name: b.name ?? 'studio',
          slug: 'my-site',
          workspacePath: b.workspacePath,
          projectType: 'web',
          previewKind: 'web',
          adapterId: b.adapterId ?? 'vite-web',
          configSummary: { hasConfigFile: true, services: [{ id: 'web', role: 'frontend', adapter: 'vite-web', cwd: '.', packageManager: 'pnpm', autoStart: true }] },
          configHash: 'abc',
          lastOpenedAt: null,
          createdAt: '2026-12-24T06:00:00.000Z',
          updatedAt: '2026-12-24T06:00:00.000Z',
          version: 1,
        } as T;
      }
      if (path === '/api/studio/projects/s3-proj-99/sessions/start') {
        return {
          session: {
            id: 's3-sess-1',
            sessionId: 's3-sess-1',
            studioProjectId: 's3-proj-99',
            serviceId: 'web',
            adapterId: 'vite-web',
            phase: 'ready',
            proxyPort: 54888,
            previewUrl: 'http://127.0.0.1:54888',
            sessionNonce: 'real-s3-nonce-12345678',
          },
          status: {
            sessionId: 's3-sess-1',
            serviceId: 'web',
            phase: 'ready',
            previewTarget: {
              kind: 'web',
              sessionId: 's3-sess-1',
              serviceId: 'web',
              url: 'http://127.0.0.1:54888',
              proxyPort: 54888,
              sessionNonce: 'real-s3-nonce-12345678',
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
          },
          previewTarget: {
            kind: 'web',
            sessionId: 's3-sess-1',
            serviceId: 'web',
            url: 'http://127.0.0.1:54888',
            proxyPort: 54888,
            sessionNonce: 'real-s3-nonce-12345678',
            route: '/',
            capabilities: {
              supportsInspector: true,
              supportsScreenshot: true,
              supportsHmr: true,
              supportsViewportSwitch: true,
              supportsAnnotations: true,
            },
          },
        } as T;
      }
      throw new Error(`unexpected POST ${path}`);
    },
    async patch() {
      throw new Error('unexpected PATCH');
    },
    async put() {
      throw new Error('unexpected PUT');
    },
    async delete() {
      throw new Error('unexpected DELETE');
    },
  };

  const api = createStudioApi(fakeClient);

  // 1. S2 env/check 对象形态 tools 归一化
  const envReport = await api.checkEnv();
  assert.equal(envReport.tools.length, 4);
  assert.equal(envReport.tools.find((t) => t.id === 'node')?.version, '22.14.0');
  assert.equal(envReport.tools.find((t) => t.id === 'git')?.available, false);
  assert.deepEqual(envReport.warnings, ['请安装 Git']);

  // 2. 新建项目：严格对齐 S2 ScaffoldFromTemplateBodySchema.strict() 并立即注册到 S3
  const created = await api.createFromTemplate({
    name: '我的官网',
    slug: 'my-site',
    projectType: 'web',
    platform: 'web',
    templateId: 'web-react-vite',
    designPresetId: 'minimal-mono',
    baseDirectory: 'C:\\work',
    daxeProjectId: 'daxe-p1',
    variables: { siteTitle: '测试' },
    options: {
      gitInit: true,
      installDeps: false,
      autoStartPreview: true,
      writeProjectMemory: true,
    },
  });
  const scaffoldCall = calls.find((c) => c.path === '/api/studio/projects/from-template');
  assert.ok(scaffoldCall);
  const scaffoldKeys = Object.keys(scaffoldCall.body as Record<string, unknown>).sort();
  assert.deepEqual(scaffoldKeys, [
    'autoResolveTargetDir',
    'daxeProjectId',
    'designPresetId',
    'initGit',
    'installDeps',
    'projectName',
    'projectSlug',
    'targetDir',
    'templateId',
    'variables',
    'writeProjectMemory',
  ]);
  const registerCall = calls.find((c) => c.method === 'POST' && c.path === '/api/studio/projects');
  assert.ok(registerCall, '创建后必须立即向 S3 POST /api/studio/projects 注册项目');
  assert.deepEqual(registerCall.body, {
    workspacePath: 'C:\\work\\my-site',
    name: '我的官网',
    slug: 'my-site',
    projectId: 'daxe-p1',
    projectType: 'web',
    adapterId: 'vite-web',
    upsert: true,
  });
  assert.equal(created.project.id, 's3-proj-99');

  // 3. 本地探测：必须调用 POST /api/studio/projects/import { dirPath, dryRun: true }
  const detected = await api.detectLocalDirectory('C:\\work\\existing');
  assert.equal(detected.framework, 'React + Vite');
  assert.equal(detected.devCommand, 'pnpm run dev');
  const dryRunCall = calls.find(
    (c) => c.path === '/api/studio/projects/import' && (c.body as { dryRun?: boolean }).dryRun === true,
  );
  assert.deepEqual(dryRunCall?.body, { dirPath: 'C:\\work\\existing', dryRun: true });

  // 4. 真实导入：严格对齐 ImportLocalProjectBodySchema.strict() 并向 S3 注册
  const imported = await api.importLocalProject({
    projectRoot: 'C:\\work\\existing',
    name: '已有站点',
    daxeProjectId: 'daxe-p1',
    autoStartPreview: true,
  });
  const importCall = calls.find(
    (c) => c.path === '/api/studio/projects/import' && (c.body as { dryRun?: boolean }).dryRun === false,
  );
  assert.deepEqual(importCall?.body, {
    dirPath: 'C:\\work\\existing',
    name: '已有站点',
    dryRun: false,
    daxeProjectId: 'daxe-p1',
  });
  assert.equal(imported.project.id, 's3-proj-99');

  // 5. 预览启动与文件树/文件内容均命中真实 S3 路由
  const started = await api.startPreview(created.project.id, 'web');
  assert.equal(started.sessionId, 's3-sess-1');
  assert.equal(started.previewTarget?.url, 'http://127.0.0.1:54888');
  assert.equal(started.previewTarget?.sessionNonce, 'real-s3-nonce-12345678');

  const tree = await api.listFiles(created.project.id);
  assert.equal(tree[0]?.kind, 'directory');
  assert.equal(tree[0]?.children?.[0]?.path, 'src/App.tsx');

  const content = await api.readFile(created.project.id, 'src/App.tsx');
  assert.match(content.content, /<h1>Hi<\/h1>/);
  assert.ok(
    calls.some((c) => c.method === 'GET' && c.path === '/api/studio/projects/s3-proj-99/files/content'),
    '读取文件必须请求 S3 的 /files/content 路由',
  );
});

test('S3 SSE 实时事件分发与分栏拖拽累积宽度回归测试', async () => {
  // Part A: 直接校验 S3 全部 SSE 事件名（studio.snapshot / studio.status / studio.log / studio.diagnostic / studio.diagnostics.cleared / studio.bridge）
  const seen: string[] = [];
  const handlers: StudioSessionEventHandlers = {
    onSnapshot: (snap) => {
      seen.push(`snapshot:${snap.status?.phase}:${snap.logs.length}:${snap.diagnostics.length}`);
    },
    onStatus: (status) => seen.push(`status:${status.phase}`),
    onLog: (entry) => seen.push(`log:${entry.stream}:${entry.line}`),
    onDiagnostic: (diag) => seen.push(`diag:${diag.source}:${diag.message}`),
    onClearDiagnostics: (sources) => seen.push(`clear:${sources ? sources.join(',') : 'all'}`),
    onBridgeEvent: (evt) => seen.push(`bridge:${evt.type}:${String(evt.payload['route'] ?? evt.payload['status'])}`),
  };

  dispatchStudioSseEvent(
    'studio.snapshot',
    {
      sessionId: 's1',
      status: { sessionId: 's1', serviceId: 'web', phase: 'starting', previewTarget: null, errorCount: 0, warningCount: 0 },
      logs: [{ stream: 'stdout', line: 'VITE v6 ready', timestamp: '2026-12-24T06:00:00.000Z', serviceId: 'web' }],
      diagnostics: [],
    },
    handlers,
  );
  dispatchStudioSseEvent(
    'studio.status',
    {
      sessionId: 's1',
      studioProjectId: 'p1',
      status: { sessionId: 's1', serviceId: 'web', phase: 'ready', previewTarget: null, errorCount: 0, warningCount: 0 },
    },
    handlers,
  );
  dispatchStudioSseEvent(
    'studio.log',
    { sessionId: 's1', entry: { stream: 'stderr', line: 'TS2322 error', timestamp: '2026-12-24T06:00:01.000Z', serviceId: 'web' } },
    handlers,
  );
  dispatchStudioSseEvent(
    'studio.diagnostic',
    { sessionId: 's1', diagnostic: { id: 'd1', source: 'typescript', severity: 'error', message: 'Type mismatch', timestamp: '2026-12-24T06:00:01.000Z', count: 1 } },
    handlers,
  );
  dispatchStudioSseEvent('studio.diagnostics.cleared', { sessionId: 's1', sources: ['typescript'] }, handlers);
  dispatchStudioSseEvent(
    'studio.bridge',
    { sessionId: 's1', type: 'hmr:update', payload: { status: 'updated', durationMs: 28, modules: ['src/App.tsx'] } },
    handlers,
  );

  assert.deepEqual(seen, [
    'snapshot:starting:1:0',
    'status:ready',
    'log:stderr:TS2322 error',
    'diag:typescript:Type mismatch',
    'clear:typescript',
    'bridge:hmr:update:updated',
  ]);

  // Part B: 分栏拖拽多帧 mousemove 必须持续累积并持久化（修复闭包陈旧值缺陷）
  const env = setupDom('http://127.0.0.1:5180/#/studio');
  env.window.localStorage.clear();
  const { createRoot } = await import('react-dom/client');
  const { StudioWorkspace } = await import('../src/features/studio/StudioWorkspace.tsx');
  const root = createRoot(env.container);
  try {
    const project: StudioProjectRecord = {
      id: 'st-drag-1',
      name: '拖拽测试',
      projectType: 'web',
      rootPath: 'C:\\work\\drag',
      adapter: 'vite-web',
      packageManager: 'pnpm',
      previewKind: 'web',
      services: [{ id: 'web', role: 'frontend', adapter: 'vite-web', cwd: '.', packageManager: 'pnpm' }],
      updatedAt: new Date().toISOString(),
    };
    root.render(
      createElement(StudioWorkspace, {
        api: createMockStudioApi(),
        project,
        chatTransport: { async send() {} },
        onBackHome: () => {},
      }),
    );
    await flush(60);

    const split = env.container.querySelector<HTMLElement>('[data-testid="studio-split-layout"]')!;
    split.getBoundingClientRect = () => ({
      width: 1000,
      height: 700,
      top: 0,
      left: 0,
      right: 1000,
      bottom: 700,
      x: 0,
      y: 0,
      toJSON: () => ({}),
    });

    const resizer = env.container.querySelector<HTMLElement>('[data-testid="studio-resizer-chat"]')!;
    const chatPane = env.container.querySelector<HTMLElement>('[data-testid="studio-chat-pane"]')!;
    assert.equal(chatPane.style.width, '36%');

    // 从 clientX=360 连续拖到 410 → 460 → 510（+150px / 1000px = +15% => 51%）
    resizer.dispatchEvent(new env.window.MouseEvent('mousedown', { bubbles: true, clientX: 360 }));
    env.window.dispatchEvent(new env.window.MouseEvent('mousemove', { bubbles: true, clientX: 410 }));
    await flush(15);
    assert.equal(chatPane.style.width, '41%');
    env.window.dispatchEvent(new env.window.MouseEvent('mousemove', { bubbles: true, clientX: 460 }));
    await flush(15);
    assert.equal(chatPane.style.width, '46%');
    env.window.dispatchEvent(new env.window.MouseEvent('mousemove', { bubbles: true, clientX: 510 }));
    await flush(15);
    assert.equal(chatPane.style.width, '51%');
    env.window.dispatchEvent(new env.window.MouseEvent('mouseup', { bubbles: true, clientX: 510 }));
    await flush(15);

    assert.equal(env.window.localStorage.getItem('daex.studio.focusChatRatio'), '51');
  } finally {
    root.unmount();
    await flush(10);
    env.cleanup();
  }
});

test('UX 回归：首页不自动读取/展示已有 Daxe 项目，支持手动添加；切回工作台保留现场与草稿；批注面板独立边框侧栏', async () => {
  // 1. 样式与路由 Keep-Alive 契约校验
  const studioCss = readFileSync(resolve(WEB, 'src/styles/routes/partials/studio.css'), 'utf8');
  assert.match(studioCss, /\.st-right-canvas\s*\{[^}]*flex-direction:\s*row;/);
  assert.match(studioCss, /\.st-annotations-panel\s*\{[^}]*border:\s*1\.5px solid/);
  assert.match(studioCss, /\.st-annotations-panel\s*\{[^}]*box-shadow:/);
  assert.match(studioCss, /\.st-annotations-panel--floating\s*\{[^}]*position:\s*fixed;/);
  const mainTs = readFileSync(resolve(WEB, 'src/main.ts'), 'utf8');
  assert.ok(mainTs.includes('studio-keepalive-host'), 'main.ts 应对开发工作台启用 Keep-Alive 宿主容器');
  assert.ok(mainTs.includes('daex:studio-route-activated'), '切回开发工作台时应触发激活恢复事件');

  // 2. 首页不自动拉取已有 Daxe 项目、不渲染自动关联卡片，且提供手动添加按钮
  const env = setupDom('http://127.0.0.1:5180/#/studio');
  env.window.localStorage.clear();
  const { createRoot } = await import('react-dom/client');
  const { StudioPage, STUDIO_ROUTE_ACTIVATED_EVENT } = await import('../src/features/studio/StudioPage.tsx');
  const root = createRoot(env.container);
  let daxeListCalls = 0;
  const studioProj: StudioProjectRecord = {
    id: 'st-manual-1',
    name: 'my-studio-app',
    projectType: 'web',
    rootPath: 'D:\\work\\my-studio-app',
    adapter: 'vite-web',
    packageManager: 'pnpm',
    previewKind: 'web',
    services: [{ id: 'web', role: 'frontend', adapter: 'vite-web', cwd: '.', packageManager: 'pnpm' }],
    updatedAt: new Date().toISOString(),
  };
  const api = createMockStudioApi({
    async listStudioProjects() {
      return [studioProj];
    },
    async listDaxeProjects() {
      daxeListCalls += 1;
      return [{ id: 'daxe-big', name: 'daxe', description: '超长描述'.repeat(200) }];
    },
  });

  try {
    root.render(createElement(StudioPage, { api }));
    await flush(80);

    assert.equal(daxeListCalls, 0, '工作台首页不得自动调用 listDaxeProjects 读取已有 Daxe 项目');
    assert.equal(
      env.container.querySelector('[data-testid="studio-unlinked-daxe-projects"]'),
      null,
      '首页不得自动展示已有 Daxe 项目大卡片',
    );
    assert.match(env.container.querySelector('[data-testid="studio-home"] h1')!.textContent!, /我的项目/);
    assert.match(env.container.querySelector('[data-testid="studio-entry-market-btn"]')!.textContent!, /模板库/);
    assert.ok(env.container.querySelector('[data-testid="studio-home-import"]'));

    // 3. 点击「我的项目」→ 不自动读取已有 Daxe 项目，展示手动添加入口与工作台项目
    env.container.querySelector<HTMLButtonElement>('[data-testid="studio-entry-projects-btn"]')!.click();
    await flush(60);
    assert.equal(daxeListCalls, 0, '进入「我的项目」也不得自动读取已有 Daxe 项目');
    assert.ok(
      env.container.querySelector('[data-testid="studio-entry-import-btn"]'),
      '「我的项目」页应提供手动添加项目入口',
    );

    // 4. 进入工作台 -> 输入草稿 -> 模拟切走再点侧栏 #/studio 切回 -> 保留工作台与输入草稿
    const openBtn = env.container.querySelector<HTMLButtonElement>('[data-testid="studio-open-project-st-manual-1"]')!;
    assert.ok(openBtn, '应展示已手动创建/添加的 Studio 项目');
    openBtn.click();
    await flush(80);

    const textarea = env.container.querySelector<HTMLTextAreaElement>('[data-testid="studio-chat-input"]')!;
    assert.ok(textarea, '应进入工作台并渲染 AI 对话输入框');
    setInputValue(env.window, textarea, '帮我把顶部按钮间距调宽一些');
    await flush(30);

    // 模拟用户切走后再次点击侧栏「开发工作台」（#/studio）
    env.window.dispatchEvent(
      new env.window.CustomEvent(STUDIO_ROUTE_ACTIVATED_EVENT, { detail: { hash: '#/studio' } }),
    );
    await flush(30);

    assert.ok(
      env.container.querySelector('[data-testid="studio-workspace"]'),
      '切回 #/studio 后应保留原工作台界面，不回到首页',
    );
    assert.equal(
      env.container.querySelector<HTMLTextAreaElement>('[data-testid="studio-chat-input"]')?.value,
      '帮我把顶部按钮间距调宽一些',
      '切回后应完整保留已输入草稿',
    );
    assert.equal(
      env.window.localStorage.getItem('daex.studio.chat.st-manual-1.draft'),
      '帮我把顶部按钮间距调宽一些',
      '草稿也应持久化到 storage 防止重载丢失',
    );

    // 5. 返回首页 → 进入「我的项目」→ 点击手动添加项目 -> 进入导入向导
    env.container.querySelector<HTMLButtonElement>('[data-testid="studio-workspace-back"]')!.click();
    await flush(40);
    env.container.querySelector<HTMLButtonElement>('[data-testid="studio-entry-projects-btn"]')!.click();
    await flush(40);
    env.container.querySelector<HTMLButtonElement>('[data-testid="studio-entry-import-btn"]')!.click();
    await flush(60);
    assert.ok(
      env.container.querySelector('[data-testid="studio-import-wizard"]'),
      '点击手动添加项目应进入导入向导',
    );
    // 取消导入返回「我的项目」
    env.container.querySelector<HTMLButtonElement>('[data-testid="studio-import-back-home"]')!.click();
    await flush(40);
    assert.ok(
      env.container.querySelector('[data-testid="studio-projects-view"]'),
      '从「我的项目」进入导入后返回应回到「我的项目」',
    );
  } finally {
    root.unmount();
    await flush(10);
    env.cleanup();
  }
});

test('UX 回归 2：动态可视化模板预览随视觉风格与参数实时切换；打开项目自动开启实时预览；对话框隐藏默认项目/路由 Chip', async () => {
  const env = setupDom('http://127.0.0.1:5180/#/studio');
  env.window.localStorage.clear();
  const { createRoot } = await import('react-dom/client');
  const { StudioPage } = await import('../src/features/studio/StudioPage.tsx');
  const root = createRoot(env.container);

  const startedProjects: string[] = [];
  const studioProj: StudioProjectRecord = {
    id: 'st-autostart-1',
    name: 'my-studio-app',
    projectType: 'web',
    rootPath: 'D:\\work\\my-studio-app',
    adapter: 'vite-web',
    packageManager: 'pnpm',
    previewKind: 'web',
    services: [{ id: 'web', role: 'frontend', adapter: 'vite-web', cwd: '.', packageManager: 'pnpm' }],
    updatedAt: new Date().toISOString(),
  };

  const templatesWithVars = FALLBACK_OFFICIAL_TEMPLATES.map((tpl) =>
    tpl.id === 'web-static-vite'
      ? {
          ...tpl,
          variables: [
            {
              key: 'pageTitle',
              label: '页面标题',
              type: 'string' as const,
              required: true,
              defaultValue: 'Quick Tool',
            },
          ],
        }
      : tpl,
  );

  const api = createMockStudioApi({
    async listTemplates() {
      return { items: templatesWithVars, fromFallback: false };
    },
    async listStudioProjects() {
      return [studioProj];
    },
    async startPreview(projectId) {
      startedProjects.push(projectId);
      return createMockStudioApi().startPreview(projectId);
    },
  });

  try {
    root.render(createElement(StudioPage, { api }));
    await flush(80);

    // 1. 进入新建向导第 2 步：可视化模板卡片与实时画布随视觉风格动态变化
    env.container.querySelector<HTMLButtonElement>('[data-testid="studio-entry-create-btn"]')!.click();
    await flush(40);
    env.container.querySelector<HTMLButtonElement>('[data-testid="studio-wizard-next"]')!.click();
    await flush(40);

    const stage = env.container.querySelector<HTMLElement>('[data-testid="studio-live-preview-canvas"]')!;
    const reactThumb = env.container.querySelector<HTMLElement>('[data-testid="studio-template-thumb-web-react-vite"]')!;
    assert.ok(stage, '第 2 步应渲染放大实时可视化预览画布');
    assert.ok(reactThumb, '每张模板卡片应内置实时可视化缩略图');

    // 切换到「深色开发者科技风」→ 所有模板缩略图与实时预览立即切换为 dark-tech 深色主题
    env.container.querySelector<HTMLButtonElement>('[data-testid="studio-preset-dark-tech"]')!.click();
    await flush(30);
    assert.equal(stage.getAttribute('data-preset-id'), 'dark-tech');
    assert.equal(stage.getAttribute('data-theme-mode'), 'dark');
    assert.equal(reactThumb.getAttribute('data-preset-id'), 'dark-tech');
    assert.equal(stage.style.getPropertyValue('--vp-bg'), '#0b0d10');

    // 用户已显式选择视觉风格后，切换模板仍保留该视觉风格，且模板参数实时反映到预览中
    env.container.querySelector<HTMLButtonElement>('[data-testid="studio-template-web-static-vite"]')!.click();
    await flush(30);
    const updatedStage = env.container.querySelector<HTMLElement>('[data-testid="studio-live-preview-canvas"]')!;
    assert.equal(updatedStage.getAttribute('data-preset-id'), 'dark-tech');
    assert.equal(updatedStage.getAttribute('data-archetype'), 'tool');

    const titleInput = env.container.querySelector<HTMLInputElement>('[data-testid="studio-template-variables"] input')!;
    setInputValue(env.window, titleInput, '动态工具预览');
    await flush(30);
    assert.ok(
      updatedStage.textContent?.includes('动态工具预览'),
      '修改模板参数后实时可视化预览应同步更新文案',
    );

    // 2. 返回首页 → 打开「我的项目」→ 点击「打开工作台」自动开启实时预览，且对话框不显示默认项目/路由 Chip
    env.container.querySelector<HTMLButtonElement>('[data-testid="studio-wizard-back-home"]')!.click();
    await flush(40);
    env.container.querySelector<HTMLButtonElement>('[data-testid="studio-entry-projects-btn"]')!.click();
    await flush(40);
    env.container.querySelector<HTMLButtonElement>('[data-testid="studio-open-project-st-autostart-1"]')!.click();
    await flush(120);

    assert.deepEqual(startedProjects, ['st-autostart-1'], '打开项目时应自动调用 startPreview 开启实时预览');
    assert.ok(
      env.container.querySelector('[data-testid="studio-preview-iframe"]'),
      '自动启动预览后右侧应直接呈现实时预览 iframe',
    );
    assert.equal(
      env.container.querySelector('[data-testid="studio-ctx-chip-selection"]'),
      null,
      '默认不应展示带项目 UUID 的 selection Chip',
    );
    assert.equal(
      env.container.querySelector('[data-testid="studio-chat-context-chips"]'),
      null,
      '无点选元素且无报错时，输入框上方不应展示默认路由/项目 Chip 栏',
    );

    // 3. 验证侧边栏自动收起逻辑（与会话页一致）与默认修改指令
    const mainTs = readFileSync(resolve(WEB, 'src/main.ts'), 'utf8');
    assert.ok(
      mainTs.includes("hash === '#/studio'"),
      'main.ts 应在进入 #/studio 时像 #/chat 一样默认收起左侧边栏',
    );
    const { STUDIO_DEFAULT_EDIT_DIRECTIVE } = await import('../src/features/studio/StudioChatPanel.tsx');
    assert.match(STUDIO_DEFAULT_EDIT_DIRECTIVE, /默认均是对当前项目的直接修改或修复要求/);
  } finally {
    root.unmount();
    await flush(10);
    env.cleanup();
  }
});

test('UX 回归 3：「我的项目」支持删除项目（二次确认后调用 deleteStudioProject 并从列表移除）', async () => {
  const env = setupDom('http://127.0.0.1:5180/#/studio?view=projects');
  env.window.localStorage.clear();
  const { createRoot } = await import('react-dom/client');
  const { StudioPage } = await import('../src/features/studio/StudioPage.tsx');
  const root = createRoot(env.container);

  const deletedIds: string[] = [];
  const studioProj: StudioProjectRecord = {
    id: 'st-del-1',
    name: '待删除站点',
    projectType: 'web',
    rootPath: 'D:\\work\\to-delete',
    adapter: 'vite-web',
    packageManager: 'pnpm',
    previewKind: 'web',
    services: [{ id: 'web', role: 'frontend', adapter: 'vite-web', cwd: '.', packageManager: 'pnpm' }],
    updatedAt: new Date().toISOString(),
  };

  const api = createMockStudioApi({
    async listStudioProjects() {
      return [studioProj];
    },
    async deleteStudioProject(projectId) {
      deletedIds.push(projectId);
    },
  });

  try {
    root.render(createElement(StudioPage, { api }));
    await flush(80);

    const delBtn = env.container.querySelector<HTMLButtonElement>('[data-testid="studio-delete-project-st-del-1"]');
    assert.ok(delBtn, '项目行应显示「删除」按钮');
    delBtn.click();
    await flush(30);

    const dialog = env.container.querySelector('[data-testid="studio-delete-project-dialog"]');
    assert.ok(dialog, '点击删除应弹出二次确认框');
    assert.ok(dialog.textContent?.includes('不会删除'), '确认框应明确说明不删除本机源码目录');

    env.container.querySelector<HTMLButtonElement>('[data-testid="studio-delete-project-confirm"]')!.click();
    await flush(60);

    assert.deepEqual(deletedIds, ['st-del-1'], '确认后应调用 deleteStudioProject');
    assert.equal(
      env.container.querySelector('[data-testid="studio-project-row-st-del-1"]'),
      null,
      '删除后该项目应从列表中消失',
    );
    assert.ok(
      env.container.querySelector('[data-testid="studio-projects-empty"]'),
      '无剩余项目时应展示空态',
    );
  } finally {
    root.unmount();
    await flush(10);
    env.cleanup();
  }
});

test('UX 回归 4：非空目录按项目名新建文件夹、收起侧边栏悬停临时展开与工作台对话区紧凑适配', () => {
  // 1. 项目文件夹名清洗（保留中文、过滤非法字符与 Windows 保留名）
  assert.equal(sanitizeProjectFolderName('我的电商官网', 'my-web-app'), '我的电商官网');
  assert.equal(sanitizeProjectFolderName('demo:app/v1?', 'demo-app'), 'demo-app-v1');
  assert.equal(sanitizeProjectFolderName('CON', 'safe-slug'), 'safe-slug');
  assert.equal(
    resolveTargetProjectPath('D:\\daxe-项目测试', sanitizeProjectFolderName('测试站点1', 'my-web-app')),
    'D:\\daxe-项目测试\\测试站点1',
  );

  // 2. 侧边栏收起态悬停临时展开（CSS + main.ts 事件）
  const inputCss = readFileSync(resolve(WEB, 'src/styles/input.css'), 'utf8');
  const mainTs = readFileSync(resolve(WEB, 'src/main.ts'), 'utf8');
  assert.match(inputCss, /\.app-shell\.is-sidebar-mini\.is-sidebar-hover\s+\.sidebar/);
  assert.match(inputCss, /\.app-shell\.is-sidebar-mini\s*>\s*\.workspace[\s\S]*grid-column:\s*2/);
  assert.match(mainTs, /setSidebarHoverExpanded/);
  assert.match(mainTs, /sidebarElement\?\.addEventListener\('mouseenter'/);

  // 3. 工作台对话区 UI 适配：覆盖全局 40px select min-height，避免挤占输入框与顶栏
  const studioCss = readFileSync(resolve(WEB, 'src/styles/routes/partials/studio.css'), 'utf8');
  assert.match(studioCss, /\.st-select--xs\s*\{[\s\S]*?min-height:\s*0/);
  assert.match(studioCss, /\.st-chat__textarea\s*\{[\s\S]*?min-height:\s*70px/);
  assert.match(studioCss, /\.st-route-bar__input\s*\{[\s\S]*?min-height:\s*0/);
  assert.match(studioCss, /\.st-chat__head-row--sub/);
});

test('UX 回归 5：流式输出期间持续显示「正在思考中」、支持左右/上下双屏切换与持久化、切换智能体实时刷新模型', async () => {
  const env = setupDom('http://127.0.0.1:5180/#/studio');
  env.window.localStorage.clear();
  const { createRoot } = await import('react-dom/client');
  const { StudioWorkspace } = await import('../src/features/studio/StudioWorkspace.tsx');
  const root = createRoot(env.container);

  let releaseFirstDelta!: () => void;
  let releaseDone!: () => void;
  const transport: ChatTransport = {
    async send(_prompt, { onDelta }) {
      await new Promise<void>((r) => {
        releaseFirstDelta = r;
      });
      onDelta('正在修改首页按钮…');
      await new Promise<void>((r) => {
        releaseDone = r;
      });
    },
  };

  const project: StudioProjectRecord = {
    id: 'st-ux5',
    name: '双屏与思考态测试',
    projectType: 'web',
    rootPath: 'D:\\work\\ux5',
    adapter: 'vite-web',
    packageManager: 'pnpm',
    previewKind: 'web',
    services: [{ id: 'web', role: 'frontend', adapter: 'vite-web', cwd: '.', packageManager: 'pnpm' }],
    updatedAt: new Date().toISOString(),
  };

  try {
    root.render(
      createElement(StudioWorkspace, {
        api: createMockStudioApi(),
        project,
        chatTransport: transport,
        onBackHome: () => {},
      }),
    );
    await flush(60);

    // 1. 默认左右双屏 → 点击「上下双屏」切换到 vertical 并持久化
    const splitEl = env.container.querySelector('[data-testid="studio-split-layout"]');
    assert.equal(splitEl?.getAttribute('data-split-direction'), 'horizontal');

    const verticalBtn = env.container.querySelector<HTMLButtonElement>('[data-testid="studio-split-vertical"]');
    assert.ok(verticalBtn, '顶栏应提供「上下双屏」切换按钮');
    verticalBtn.click();
    await flush(30);

    assert.equal(
      env.container.querySelector('[data-testid="studio-split-layout"]')?.getAttribute('data-split-direction'),
      'vertical',
    );
    assert.ok(
      env.container.querySelector('[data-testid="studio-resizer-vertical"]'),
      '上下双屏应渲染水平拖拽分栏条',
    );
    assert.equal(env.window.localStorage.getItem('daex.studio.splitDirection'), 'vertical');

    // 2. 发送消息后：首 token 前和持续输出中都应在输出区展示「正在思考中」
    const input = env.container.querySelector<HTMLTextAreaElement>('[data-testid="studio-chat-input"]');
    assert.ok(input);
    setInputValue(env.window, input, '优化按钮配色');
    await flush(20);
    env.container.querySelector<HTMLButtonElement>('[data-testid="studio-chat-send"]')?.click();
    await flush(40);

    const thinkingBefore = env.container.querySelector('[data-testid="studio-chat-thinking"]');
    assert.ok(thinkingBefore, '等待首 token 时应展示思考态提示');
    assert.match(thinkingBefore.textContent ?? '', /正在思考中/);

    releaseFirstDelta();
    await flush(40);
    const thinkingDuring = env.container.querySelector('[data-testid="studio-chat-thinking"]');
    assert.ok(thinkingDuring, '输出流式内容期间也应持续展示思考态提示');
    assert.match(thinkingDuring.textContent ?? '', /正在思考/);

    releaseDone();
    await flush(40);
    assert.equal(
      env.container.querySelector('[data-testid="studio-chat-thinking"]'),
      null,
      '生成结束后应自动收起思考态提示',
    );

    // 3. 验证智能体切换立即清空旧设置并强制重绘模型下拉框
    const chatPanelSrc = readFileSync(resolve(WEB, 'src/features/studio/StudioChatPanel.tsx'), 'utf8');
    assert.match(chatPanelSrc, /handleSelectAgent/);
    assert.match(chatPanelSrc, /key=\{`model:\$\{selectedAgentId\}/);
    assert.match(chatPanelSrc, /setNativeSettings\(null\)/);
  } finally {
    root.unmount();
    await flush(10);
    env.cleanup();
  }
});

test('UX 回归 6：可视化路由自动探测与点击跳转、双会话焦点提醒、批注单条/多选直接插话发送到焦点会话', async () => {
  const env = setupDom('http://127.0.0.1:5180/#/studio');
  env.window.localStorage.clear();
  const { createRoot } = await import('react-dom/client');
  const { StudioWorkspace } = await import('../src/features/studio/StudioWorkspace.tsx');
  const root = createRoot(env.container);

  const sentPrompts: string[] = [];
  const transport: ChatTransport = {
    async send(prompt, { onDelta }) {
      sentPrompts.push(prompt);
      onDelta('已处理修改');
    },
  };

  const mockAnnotations = [
    {
      id: 'ann-a',
      studioProjectId: 'st-ux6',
      route: '/',
      severity: 'issue' as const,
      status: 'pending' as const,
      comment: '这里改为粉红色背景',
      element: {
        elementPath: 'header > span.badge',
        tagName: 'span',
        classNames: ['badge'],
        componentName: 'Badge',
        source: { file: 'src/badge.tsx', line: 26, column: 3, resolution: 'ast' as const },
      },
      createdAt: '2026-12-25T03:00:00.000Z',
      updatedAt: '2026-12-25T03:00:00.000Z',
    },
    {
      id: 'ann-b',
      studioProjectId: 'st-ux6',
      route: '/build',
      severity: 'issue' as const,
      status: 'pending' as const,
      comment: '删掉这行小字',
      element: {
        elementPath: 'section > p.desc',
        tagName: 'p',
        classNames: ['desc'],
        componentName: 'CardDescription',
        source: { file: 'src/card.tsx', line: 22, column: 5, resolution: 'ast' as const },
      },
      createdAt: '2026-12-25T03:01:00.000Z',
      updatedAt: '2026-12-25T03:01:00.000Z',
    },
  ];

  const api = createMockStudioApi({
    async listFiles() {
      return [
        {
          name: 'src',
          path: 'src',
          kind: 'directory',
          children: [
            { name: 'App.tsx', path: 'src/App.tsx', kind: 'file' },
            {
              name: 'pages',
              path: 'src/pages',
              kind: 'directory',
              children: [{ name: 'PricingPage.tsx', path: 'src/pages/PricingPage.tsx', kind: 'file' }],
            },
          ],
        },
      ];
    },
    async readFile(_projectId, relPath) {
      if (relPath === 'src/App.tsx') {
        return {
          path: relPath,
          content: `
            export function App() {
              if (window.location.pathname === '/build') return <BuildPage />;
              return <a href="/about">关于</a>;
            }
          `,
          language: 'tsx',
        };
      }
      return { path: relPath, content: '', language: 'tsx' };
    },
    async listAnnotations() {
      return mockAnnotations;
    },
    async updateAnnotation(annotationId, patch) {
      const hit = mockAnnotations.find((a) => a.id === annotationId)!;
      return { ...hit, ...patch, updatedAt: new Date().toISOString() };
    },
  });

  const project: StudioProjectRecord = {
    id: 'st-ux6',
    name: '多选批注与双会话焦点测试',
    projectType: 'web',
    rootPath: 'D:\\work\\ux6',
    adapter: 'vite-web',
    packageManager: 'pnpm',
    previewKind: 'web',
    services: [{ id: 'web', role: 'frontend', adapter: 'vite-web', cwd: '.', packageManager: 'pnpm' }],
    updatedAt: new Date().toISOString(),
  };

  try {
    root.render(
      createElement(StudioWorkspace, {
        api,
        project,
        chatTransport: transport,
        onBackHome: () => {},
      }),
    );
    await flush(100);

    // 1. 可视化路由：自动探测出 /、/build、/about、/pricing，点击 /build 直接跳转
    const routesBar = env.container.querySelector('[data-testid="studio-visual-routes"]');
    assert.ok(routesBar, '预览区应渲染可视化路由条');
    const buildChip = env.container.querySelector<HTMLButtonElement>('[data-testid="studio-route-chip-/build"]');
    const pricingChip = env.container.querySelector<HTMLButtonElement>('[data-testid="studio-route-chip-/pricing"]');
    assert.ok(buildChip, '应从源码探测出 /build 路由胶囊');
    assert.ok(pricingChip, '应从 pages 目录探测出 /pricing 路由胶囊');
    buildChip.click();
    await flush(30);
    const routeInput = env.container.querySelector<HTMLInputElement>('[data-testid="studio-route-input"]');
    assert.equal(routeInput?.value, '/build', '点击可视化路由胶囊应直接跳转到该路由');

    // 2. 开启「双会话」并切换焦点到会话 2
    env.container.querySelector<HTMLButtonElement>('[data-testid="studio-chat-split-dual"]')?.click();
    await flush(40);
    assert.ok(env.container.querySelector('[data-testid="studio-chat-dual-container"]'));
    const focusPrimary = env.container.querySelector('[data-testid="studio-chat-panel"]');
    const focusSecondary = env.container.querySelector('[data-testid="studio-chat-panel-secondary"]');
    assert.equal(focusPrimary?.getAttribute('data-focused'), 'true');
    assert.equal(focusSecondary?.getAttribute('data-focused'), 'false');

    env.container.querySelector<HTMLButtonElement>('[data-testid="studio-chat-set-focus-secondary"]')?.click();
    await flush(40);
    assert.equal(
      env.container.querySelector('[data-testid="studio-chat-panel-secondary"]')?.getAttribute('data-focused'),
      'true',
      '点击设为焦点后会话 2 应成为当前焦点',
    );

    // 3. 打开批注队列，验证焦点目标显示「会话 2」
    env.container.querySelector<HTMLButtonElement>('[data-testid="studio-annotations-toggle"]')?.click();
    await flush(40);
    const targetBadge = env.container.querySelector('[data-testid="studio-annotations-focus-target"]');
    assert.match(targetBadge?.textContent ?? '', /会话 2/, '批注队列应明确显示当前焦点会话');

    // 4. 多选 2 条批注并点击「批量发给 AI」→ 直接发送（无需按回车）到焦点会话 2
    env.container.querySelector<HTMLInputElement>('[data-testid="studio-annotation-check-ann-a"]')?.click();
    env.container.querySelector<HTMLInputElement>('[data-testid="studio-annotation-check-ann-b"]')?.click();
    await flush(30);
    const batchBtn = env.container.querySelector<HTMLButtonElement>('[data-testid="studio-annotations-batch-send"]');
    assert.ok(batchBtn && !batchBtn.disabled);
    assert.match(batchBtn.textContent ?? '', /批量发给 AI \(2\)/);
    batchBtn.click();
    await flush(80);

    assert.equal(sentPrompts.length, 1, '点击批量发给 AI 应立即直接发送，无需再点发送按钮');
    assert.match(sentPrompts[0]!, /这里改为粉红色背景/);
    assert.match(sentPrompts[0]!, /删掉这行小字/);
    // 验证消息确实落在了焦点会话 2，而不是会话 1
    assert.match(
      env.container.querySelector('[data-testid="studio-chat-panel-secondary"]')?.textContent ?? '',
      /这里改为粉红色背景/,
    );
    assert.doesNotMatch(
      env.container.querySelector('[data-testid="studio-chat-panel"]')?.textContent ?? '',
      /这里改为粉红色背景/,
    );
  } finally {
    root.unmount();
    await flush(10);
    env.cleanup();
  }
});

test('UX 回归 7：实时预览界面部署与服务器配置（默认本地）及代码仓库一键推送', async () => {
  const env = setupDom('http://127.0.0.1:5180/#/studio');
  env.window.localStorage.clear();
  const { createRoot } = await import('react-dom/client');
  const { StudioWorkspace } = await import('../src/features/studio/StudioWorkspace.tsx');
  const root = createRoot(env.container);

  const { DEFAULT_STUDIO_DEPLOY_CONFIG } = await import('../src/features/studio/contracts.ts');
  let deployState = {
    config: { ...DEFAULT_STUDIO_DEPLOY_CONFIG },
    localRuntime: null as null | {
      running: boolean;
      url: string;
      port: number;
      host: string;
      outputDir: string;
      startedAt: string;
    },
    history: [] as Array<{
      id: string;
      mode: 'local' | 'ssh' | 'custom';
      targetLabel: string;
      ok: boolean;
      url?: string;
      outputDir: string;
      durationMs: number;
      startedAt: string;
      finishedAt: string;
      message: string;
      logs: string[];
    }>,
  };
  let repoStatus = {
    isGitRepo: true,
    branch: 'main',
    branches: ['main'],
    remoteName: 'origin',
    remoteUrl: 'https://gitee.com/demo/site.git',
    provider: 'gitee' as const,
    dirtyCount: 2,
    stagedCount: 0,
    untrackedCount: 1,
    changedFiles: [
      { status: 'M', path: 'src/App.tsx' },
      { status: '??', path: 'src/BuildPage.tsx' },
    ],
    ahead: 0,
    behind: 0,
    lastCommit: null,
    userName: 'Tester',
    userEmail: 'tester@daxe.local',
    defaultCommitMessage: '',
  };
  let pushedCount = 0;

  const api = createMockStudioApi({
    async getDeployState() {
      return deployState;
    },
    async saveDeployConfig(_projectId, nextConfig) {
      deployState = { ...deployState, config: nextConfig };
      return deployState;
    },
    async runDeploy() {
      deployState = {
        ...deployState,
        localRuntime: {
          running: true,
          url: 'http://127.0.0.1:4173',
          port: 4173,
          host: '127.0.0.1',
          outputDir: 'D:\\work\\ux7\\dist',
          startedAt: new Date().toISOString(),
        },
        history: [
          {
            id: 'dep-1',
            mode: 'local',
            targetLabel: '本地服务器 (http://127.0.0.1:4173)',
            ok: true,
            url: 'http://127.0.0.1:4173',
            outputDir: 'dist',
            durationMs: 120,
            startedAt: new Date().toISOString(),
            finishedAt: new Date().toISOString(),
            message: '本地部署成功：http://127.0.0.1:4173',
            logs: ['[local] started'],
          },
        ],
      };
      return { record: deployState.history[0]!, state: deployState };
    },
    async getRepoStatus() {
      return repoStatus;
    },
    async pushRepo() {
      pushedCount += 1;
      repoStatus = { ...repoStatus, dirtyCount: 0, changedFiles: [] };
      return {
        ok: true,
        committed: true,
        commitSha: 'abc1234',
        branch: 'main',
        remoteName: 'origin',
        remoteUrl: repoStatus.remoteUrl,
        pushed: true,
        message: '已提交（abc1234）并推送至 origin/main',
        output: ['To https://gitee.com/demo/site.git'],
        status: repoStatus,
      };
    },
  });

  const project: StudioProjectRecord = {
    id: 'st-ux7',
    name: '部署与仓库测试',
    projectType: 'web',
    rootPath: 'D:\\work\\ux7',
    adapter: 'vite-web',
    packageManager: 'pnpm',
    previewKind: 'web',
    services: [{ id: 'web', role: 'frontend', adapter: 'vite-web', cwd: '.', packageManager: 'pnpm' }],
    updatedAt: new Date().toISOString(),
  };

  try {
    root.render(
      createElement(StudioWorkspace, {
        api,
        project,
        onBackHome: () => {},
      }),
    );
    await flush(80);

    // 1. 打开部署弹窗，默认选中本地模式并一键部署到本地
    env.container.querySelector<HTMLButtonElement>('[data-testid="studio-deploy-open"]')?.click();
    await flush(40);
    assert.equal(
      env.container.querySelector('[data-testid="studio-deploy-mode-local"]')?.getAttribute('aria-checked'),
      'true',
      '部署弹窗应默认选中「本地服务器」',
    );
    env.container.querySelector<HTMLButtonElement>('[data-testid="studio-deploy-run"]')?.click();
    await flush(60);
    assert.ok(
      env.container.querySelector('[data-testid="studio-deploy-local-live"]'),
      '一键部署本地后应显示运行中访问地址横幅',
    );
    assert.match(
      env.container.querySelector('[data-testid="studio-deploy-open"]')?.textContent ?? '',
      /:4173/,
    );

    // 2. 切到代码仓库页签，点击一键提交并推送
    env.container.querySelector<HTMLButtonElement>('[data-testid="studio-deploy-tab-repo"]')?.click();
    await flush(40);
    env.container.querySelector<HTMLButtonElement>('[data-testid="studio-repo-push-btn"]')?.click();
    await flush(60);
    assert.equal(pushedCount, 1);
    assert.match(
      env.container.querySelector('[data-testid="studio-repo-push-result"]')?.textContent ?? '',
      /推送成功/,
    );
  } finally {
    root.unmount();
    await flush(10);
    env.cleanup();
  }
});

test('UX 回归 8：顶栏展示项目名与布局菜单、提示词部署直发焦点会话、批注右下无确认批量删除与AI完成自动标已解决', async () => {
  const env = setupDom('http://127.0.0.1:5180/#/studio');
  env.window.localStorage.clear();
  const { createRoot } = await import('react-dom/client');
  const { StudioWorkspace } = await import('../src/features/studio/StudioWorkspace.tsx');
  const root = createRoot(env.container);

  const sentPrompts: string[] = [];
  const deletedIds: string[] = [];
  const statusUpdates: Array<{ id: string; status: string }> = [];
  const transport: ChatTransport = {
    async send(prompt, { onDelta }) {
      sentPrompts.push(prompt);
      onDelta('已按要求完成');
    },
  };

  let annotations = [
    {
      id: 'ann-auto-1',
      studioProjectId: 'st-ux8',
      route: '/',
      severity: 'issue' as const,
      status: 'pending' as const,
      comment: '调整主按钮圆角',
      element: {
        elementPath: 'button.primary',
        tagName: 'button',
        classNames: ['primary'],
        componentName: 'Button',
      },
      createdAt: '2026-12-25T03:50:00.000Z',
      updatedAt: '2026-12-25T03:50:00.000Z',
    },
    {
      id: 'ann-del-2',
      studioProjectId: 'st-ux8',
      route: '/',
      severity: 'suggestion' as const,
      status: 'pending' as const,
      comment: '多余的辅助卡片',
      element: {
        elementPath: 'div.extra',
        tagName: 'div',
        classNames: ['extra'],
      },
      createdAt: '2026-12-25T03:51:00.000Z',
      updatedAt: '2026-12-25T03:51:00.000Z',
    },
  ];

  const api = createMockStudioApi({
    async listAnnotations() {
      return annotations;
    },
    async updateAnnotation(annotationId, patch) {
      statusUpdates.push({ id: annotationId, status: String(patch.status) });
      annotations = annotations.map((a) =>
        a.id === annotationId ? { ...a, ...patch, updatedAt: new Date().toISOString() } : a,
      );
      return annotations.find((a) => a.id === annotationId)!;
    },
    async deleteAnnotation(annotationId) {
      deletedIds.push(annotationId);
      annotations = annotations.filter((a) => a.id !== annotationId);
    },
  });

  const project: StudioProjectRecord = {
    id: 'st-ux8',
    name: '提示词部署与批注闭环测试',
    projectType: 'web',
    rootPath: 'D:\\work\\ux8',
    adapter: 'vite-web',
    packageManager: 'pnpm',
    previewKind: 'web',
    services: [{ id: 'web', role: 'frontend', adapter: 'vite-web', cwd: '.', packageManager: 'pnpm' }],
    updatedAt: new Date().toISOString(),
  };

  try {
    root.render(
      createElement(StudioWorkspace, {
        api,
        project,
        chatTransport: transport,
        onBackHome: () => {},
      }),
    );
    await flush(80);

    // 1. 顶栏显示项目名，单/双会话归入布局菜单，隐藏完整路径。
    const identity = env.container.querySelector('.st-workspace__identity');
    assert.ok(identity);
    assert.ok(identity.querySelector('.st-workspace__name')?.textContent);
    assert.equal(identity.querySelector('.st-workspace__path'), null);
    assert.ok(env.container.querySelector('.st-layout-menu [data-testid="studio-chat-split-switcher"]'));

    // 2. 部署弹窗模式卡片已去掉描述小字，主按钮为「提示词部署」，点击直接发给焦点会话并关闭弹窗
    env.container.querySelector<HTMLButtonElement>('[data-testid="studio-deploy-open"]')?.click();
    await flush(40);
    const localCard = env.container.querySelector('[data-testid="studio-deploy-mode-local"]');
    assert.equal(localCard?.querySelector('span'), null, '部署模式卡片不应再显示描述小字');
    const promptDeployBtn = env.container.querySelector<HTMLButtonElement>('[data-testid="studio-deploy-prompt-run"]');
    assert.ok(promptDeployBtn, '部署弹窗应提供主按钮「提示词部署」');
    promptDeployBtn.click();
    await flush(60);
    assert.equal(
      env.container.querySelector('[data-testid="studio-deploy-repo-dialog"]'),
      null,
      '点击提示词部署后应自动关闭弹窗',
    );
    assert.equal(sentPrompts.length, 1);
    assert.match(sentPrompts[0]!, /本地服务器/);

    // 3. 批注队列发给 AI 处理完成后自动标为已解决 (resolved)
    env.container.querySelector<HTMLButtonElement>('[data-testid="studio-annotations-toggle"]')?.click();
    await flush(40);
    env.container.querySelector<HTMLButtonElement>('[data-testid="studio-annotation-send-ann-auto-1"]')?.click();
    await flush(90);
    assert.ok(
      statusUpdates.some((u) => u.id === 'ann-auto-1' && u.status === 'resolved'),
      '批注发给 AI 处理完成后应自动标记为已解决',
    );
    assert.equal(
      env.container.querySelector('[data-testid="studio-annotation-card-ann-auto-1"]')?.getAttribute('data-status'),
      'resolved',
    );

    // 4. 批注队列多选 + 右下「删除」按钮无二次确认直接删除
    env.container.querySelector<HTMLInputElement>('[data-testid="studio-annotation-check-ann-del-2"]')?.click();
    await flush(20);
    const batchDelBtn = env.container.querySelector<HTMLButtonElement>('[data-testid="studio-annotations-batch-delete"]');
    assert.ok(batchDelBtn && !batchDelBtn.disabled);
    batchDelBtn.click();
    await flush(50);
    assert.deepEqual(deletedIds, ['ann-del-2']);
    assert.equal(env.container.querySelector('[data-testid="studio-annotation-card-ann-del-2"]'), null);

    // 5. 输入框不再渲染冗余 placeholder 小字，且持久化后的会话不会残留重复 streaming 状态
    const chatInput = env.container.querySelector<HTMLTextAreaElement>('[data-testid="studio-chat-input"]');
    assert.equal(chatInput?.getAttribute('placeholder'), null, '输入框不应显示冗余提示小字');
    const streamingMessages = env.container.querySelectorAll('.chat-message[data-status="streaming"]');
    assert.equal(streamingMessages.length, 0, '回复完成后不应残留 streaming 状态消息');
  } finally {
    root.unmount();
    await flush(10);
    env.cleanup();
  }
});
