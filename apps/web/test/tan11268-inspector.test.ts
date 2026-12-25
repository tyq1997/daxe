/**
 * TAN-11268：Context Chip 扩展（studio_element / studio_error）与 Studio Inspector 联动测试。
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { JSDOM } from 'jsdom';
import React from 'react';
import {
  collectChatContext,
  contextChips,
  contextToPromptText,
  removeContextItem,
  trimContext,
} from '../src/features/chat/context.ts';
import {
  STUDIO_BRIDGE_CHANNEL,
  STUDIO_BRIDGE_PROTOCOL_VERSION,
} from '../src/features/studio/bridge-security.ts';
import type {
  StudioAnnotationRecord,
  StudioProjectRecord,
  StudioRuntimeStatus,
} from '../src/features/studio/contracts.ts';
import type { StudioApi } from '../src/features/studio/studio-api.ts';

const flush = (ms = 35) => new Promise((r) => setTimeout(r, ms));

function setupDom(): { window: JSDOM['window']; cleanup: () => void } {
  const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', {
    url: 'http://127.0.0.1:5180/',
    pretendToBeVisual: true,
  });
  const { window } = dom;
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

  return {
    window,
    cleanup: () => {
      dom.window.close();
      for (const [key, desc] of prev.entries()) {
        if (desc) Object.defineProperty(globalThis, key, desc);
        else Reflect.deleteProperty(globalThis, key);
      }
    },
  };
}

test('TAN-11268 context.ts：studio_element 与 studio_error Chip 生成、移除与 token 预算裁剪', () => {
  const ctx = collectChatContext({
    route: 'studio:demo',
    selection: { type: 'project', id: 'p1', title: 'Demo App' },
    studioElements: [
      {
        id: 'el-1',
        componentName: 'HeroButton',
        tagName: 'button',
        file: 'src/components/HeroButton.tsx',
        line: 24,
        column: 7,
        elementPath: 'main > button#cta',
        textPreview: '立即开始',
        componentStack: ['HeroButton', 'App'],
        computedStyle: { backgroundColor: 'rgb(37, 99, 235)', borderRadius: '8px' },
        screenshotAssetId: 'shot-1',
        screenshotDataUrl: 'data:image/png;base64,AAAA',
      },
    ],
    studioErrors: [
      {
        id: 'err-1',
        source: 'runtime',
        severity: 'error',
        message: 'TypeError: Cannot read properties of undefined',
        file: 'src/App.tsx',
        line: 42,
        stack: 'Error stack line\n'.repeat(80),
      },
    ],
  });

  const chips = contextChips(ctx);
  const elChip = chips.find((c) => c.kind === 'studio_element');
  const errChip = chips.find((c) => c.kind === 'studio_error');
  assert.ok(elChip, '应生成 studio_element chip');
  assert.equal(elChip.label, 'HeroButton · HeroButton.tsx:24');
  assert.equal(elChip.thumbnailUrl, 'data:image/png;base64,AAAA');
  assert.ok(errChip, '应生成 studio_error chip');
  assert.equal(errChip.label, '⚠ runtime · App.tsx:42');

  const promptText = contextToPromptText(ctx);
  assert.ok(promptText.includes('src/components/HeroButton.tsx:24:7'));
  assert.ok(promptText.includes('HeroButton > App'));
  assert.ok(promptText.includes('shot-1'));
  assert.ok(promptText.includes('TypeError: Cannot read properties of undefined'));

  // 移除单个 chip
  const afterRemoveEl = removeContextItem(ctx, elChip.id);
  assert.equal(contextChips(afterRemoveEl).some((c) => c.kind === 'studio_element'), false);
  assert.equal(contextChips(afterRemoveEl).some((c) => c.kind === 'studio_error'), true);

  // token 预算裁剪：超预算时先剥离 error stack / element 样式详情，记录 dropped
  const trimmed = trimContext(ctx, 120);
  assert.equal(trimmed.budget?.truncated, true);
  assert.ok(trimmed.budget!.estimatedTokens <= 120 || trimmed.budget!.dropped.length > 0);
  assert.ok(
    trimmed.budget!.dropped.includes('studio_error') ||
      trimmed.budget!.dropped.includes('studio_element'),
  );
});

test('TAN-11268 StudioWorkspace：点选元素直达左侧 AI 对话 Chip + 截图、报错一键修复、批注创建与状态流转', async () => {
  const { cleanup } = setupDom();
  const { createRoot } = await import('react-dom/client');
  const { StudioWorkspace } = await import('../src/features/studio/StudioWorkspace.tsx');
  const rootEl = document.getElementById('root')!;
  const root = createRoot(rootEl);

  const nonce = 'nonce-workspace-test-9876543210';
  const proxyOrigin = 'http://127.0.0.1:43219';
  const sentPrompts: Array<{ prompt: string; system?: string }> = [];
  const annotationsStore: StudioAnnotationRecord[] = [];

  const project: StudioProjectRecord = {
    id: 'studio-proj-1',
    name: 'Demo Studio App',
    slug: 'demo-studio-app',
    projectType: 'web',
    rootPath: 'C:\\demo-app',
    adapter: 'vite-web',
    packageManager: 'pnpm',
    previewKind: 'web',
    services: [{ id: 'web', role: 'frontend', adapter: 'vite-web', cwd: '.', packageManager: 'pnpm' }],
    updatedAt: new Date().toISOString(),
  };

  const session: StudioRuntimeStatus = {
    sessionId: 'sess-1',
    serviceId: 'web',
    phase: 'ready',
    previewTarget: {
      kind: 'web',
      sessionId: 'sess-1',
      serviceId: 'web',
      url: `${proxyOrigin}/`,
      proxyPort: 43219,
      upstreamPort: 5173,
      sessionNonce: nonce,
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

  const mockApi: StudioApi = {
    checkEnvironment: async () => ({ ok: true, checkedAt: new Date().toISOString(), tools: [], warnings: [] }),
    listTemplates: async () => [],
    listDesignPresets: async () => [],
    listDaxeProjects: async () => [],
    listStudioProjects: async () => [project],
    createFromTemplate: async () => ({ project, session }),
    detectLocalProject: async () => ({
      projectRoot: project.rootPath,
      suggestedName: project.name,
      framework: 'React + Vite',
      adapter: 'vite-web',
      packageManager: 'pnpm',
      devCommand: 'pnpm dev',
      previewKind: 'web',
      hasDaxeConfig: true,
      confidence: 0.98,
      notes: [],
    }),
    importLocalProject: async () => ({ project, detection: null, session }),
    startPreview: async () => session,
    stopPreview: async () => {},
    reloadPreview: async () => {},
    getRuntimeStatus: async () => session,
    getDiagnostics: async () => [],
    listFiles: async () => [],
    readFile: async (_id, path) => ({ path, content: '' }),
    subscribeSessionEvents: async () => {},
    listAnnotations: async () => [...annotationsStore],
    createAnnotation: async (projectId, input) => {
      const now = new Date().toISOString();
      const created: StudioAnnotationRecord = {
        id: `ann-${annotationsStore.length + 1}`,
        projectId,
        sessionId: input.sessionId,
        route: input.route ?? '/',
        status: 'pending',
        severity: input.severity ?? 'issue',
        comment: input.comment,
        element: input.element,
        screenshotAssetId: input.screenshotAssetId,
        authorType: 'user',
        createdAt: now,
        updatedAt: now,
        resolvedAt: null,
      };
      annotationsStore.unshift(created);
      return created;
    },
    updateAnnotation: async (id, patch) => {
      const found = annotationsStore.find((a) => a.id === id)!;
      if (patch.status) found.status = patch.status;
      return { ...found };
    },
    deleteAnnotation: async (id) => {
      const idx = annotationsStore.findIndex((a) => a.id === id);
      if (idx >= 0) annotationsStore.splice(idx, 1);
    },
    captureElementScreenshot: async () => ({
      assetId: 'asset-crop-1',
      url: '/api/studio/sessions/sess-1/screenshots/asset-crop-1',
      dataUrl: 'data:image/png;base64,iVBORw0KGgo=',
    }),
  };

  try {
    root.render(
      React.createElement(StudioWorkspace, {
        api: mockApi,
        project,
        initialSession: session,
        hostOrigin: 'http://127.0.0.1:5180',
        chatTransport: {
          async send(prompt, { onDelta }, system) {
            sentPrompts.push({ prompt, system });
            onDelta('已按要求修改按钮样式');
          },
        },
        onBackHome: () => {},
      }),
    );
    await flush(80);

    const iframe = document.querySelector('[data-testid="studio-preview-iframe"]') as HTMLIFrameElement;
    assert.ok(iframe, '应渲染右侧预览 iframe');

    // 1. 开启 pick 模式并模拟右侧点击元素
    const pickBtn = document.querySelector('[data-testid="studio-inspector-pick"]') as HTMLButtonElement;
    assert.ok(
      pickBtn.querySelector('[data-testid="studio-cursor-icon"]'),
      '点选按钮应使用鼠标指针 SVG 图标',
    );
    assert.equal(pickBtn.textContent?.includes('📍'), false, '点选按钮不再使用图钉 emoji');
    pickBtn.click();
    await flush(30);
    assert.equal(pickBtn.getAttribute('aria-pressed'), 'true');

    window.dispatchEvent(
      new window.MessageEvent('message', {
        origin: proxyOrigin,
        source: iframe.contentWindow,
        data: {
          channel: STUDIO_BRIDGE_CHANNEL,
          version: STUDIO_BRIDGE_PROTOCOL_VERSION,
          nonce,
          type: 'inspector:select',
          payload: {
            mode: 'pick',
            element: {
              elementPath: 'main > button#cta',
              tagName: 'button',
              id: 'cta',
              classNames: ['btn-primary'],
              componentName: 'HeroButton',
              componentStack: ['HeroButton', 'App'],
              source: {
                file: 'src/components/HeroButton.tsx',
                line: 18,
                column: 7,
                componentName: 'HeroButton',
                framework: 'react',
                resolution: 'ast',
              },
              computedStyle: { backgroundColor: 'rgb(37, 99, 235)' },
              boundingBox: { x: 20, y: 30, width: 120, height: 40 },
            },
          },
        },
      }),
    );
    await flush(50);

    const elementChip = document.querySelector('[data-testid="studio-ctx-chip-studio_element"]');
    assert.ok(elementChip, '左侧对话框应立即出现 studio_element Context Chip');
    assert.ok(
      elementChip.querySelector('[data-testid="studio-cursor-icon"]'),
      '元素 Chip 应展示鼠标指针 SVG 图标',
    );
    assert.ok(
      elementChip.textContent?.includes('HeroButton · HeroButton.tsx:18'),
      `Chip 文案应包含组件与精确行号，实际：${elementChip.textContent}`,
    );
    assert.equal(elementChip.textContent?.includes('📍'), false, '元素 Chip 不再包含图钉 emoji');
    assert.ok(
      elementChip.querySelector('[data-testid="studio-ctx-chip-thumb"]'),
      'Chip 应包含联动 S5 裁剪的元素局部截图缩略图',
    );

    // 发送样式修改指令，验证 system prompt 包含源码定位与截图资产
    const textarea = document.querySelector('[data-testid="studio-chat-input"]') as HTMLTextAreaElement;
    const setter = Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, 'value')!.set!;
    setter.call(textarea, '把这个按钮改成圆角胶囊样式');
    textarea.dispatchEvent(new window.Event('input', { bubbles: true }));
    textarea.dispatchEvent(new window.Event('change', { bubbles: true }));
    await flush(30);
    const sendBtn = document.querySelector('[data-testid="studio-chat-send"]') as HTMLButtonElement;
    sendBtn.click();
    await flush(60);
    assert.equal(sentPrompts.length, 1);
    assert.ok(sentPrompts[0]!.system?.includes('src/components/HeroButton.tsx:18:7'));
    assert.ok(sentPrompts[0]!.system?.includes('asset-crop-1'));

    // 2. 模拟运行时报错 -> 展开错误面板 -> 点击「一键发给 AI 修复」
    window.dispatchEvent(
      new window.MessageEvent('message', {
        origin: proxyOrigin,
        source: iframe.contentWindow,
        data: {
          channel: STUDIO_BRIDGE_CHANNEL,
          version: STUDIO_BRIDGE_PROTOCOL_VERSION,
          nonce,
          type: 'runtime:error',
          payload: {
            diagnostic: {
              id: 'diag-rt-1',
              source: 'runtime',
              severity: 'error',
              message: 'ReferenceError: foo is not defined',
              file: 'src/App.tsx',
              line: 9,
              timestamp: new Date().toISOString(),
              count: 1,
            },
          },
        },
      }),
    );
    await flush(40);

    const errStatusBtn = document.querySelector('[data-testid="studio-status-errors"]') as HTMLButtonElement;
    errStatusBtn.click();
    await flush(40);
    const fixBtn = document.querySelector('[data-testid="studio-problem-fix-diag-rt-1"]') as HTMLButtonElement;
    assert.ok(fixBtn, '错误面板应渲染「一键发给 AI 修复」按钮');
    fixBtn.click();
    await flush(40);
    const errorChip = document.querySelector('[data-testid="studio-ctx-chip-studio_error"]');
    assert.ok(errorChip, '点击一键修复后左侧对话框应插入 studio_error Chip');
    assert.ok(errorChip.textContent?.includes('⚠ runtime · App.tsx:9'));

    // 3. 切换 annotate 模式 -> 点击元素 -> 创建批注 -> 流转状态到 resolved
    const annotateBtn = document.querySelector('[data-testid="studio-inspector-annotate"]') as HTMLButtonElement;
    annotateBtn.click();
    await flush(30);
    window.dispatchEvent(
      new window.MessageEvent('message', {
        origin: proxyOrigin,
        source: iframe.contentWindow,
        data: {
          channel: STUDIO_BRIDGE_CHANNEL,
          version: STUDIO_BRIDGE_PROTOCOL_VERSION,
          nonce,
          type: 'inspector:select',
          payload: {
            mode: 'annotate',
            element: {
              elementPath: 'header > h1',
              tagName: 'h1',
              classNames: [],
              componentName: 'Header',
              componentStack: ['Header', 'App'],
              source: {
                file: 'src/Header.tsx',
                line: 6,
                column: 5,
                componentName: 'Header',
                framework: 'react',
                resolution: 'ast',
              },
              computedStyle: { fontSize: '24px' },
              boundingBox: { x: 10, y: 10, width: 200, height: 32 },
            },
          },
        },
      }),
    );
    await flush(50);

    const annInput = document.querySelector(
      '[data-testid="studio-annotation-comment-input"]',
    ) as HTMLTextAreaElement;
    assert.ok(annInput, 'annotate 模式点击元素后应显示批注输入框');
    setter.call(annInput, '标题字号放大到 32px');
    annInput.dispatchEvent(new window.Event('input', { bubbles: true }));
    annInput.dispatchEvent(new window.Event('change', { bubbles: true }));
    await flush(30);
    const annSubmit = document.querySelector('[data-testid="studio-annotation-submit"]') as HTMLButtonElement;
    annSubmit.click();
    await flush(50);

    const card = document.querySelector('[data-testid="studio-annotation-card-ann-1"]');
    assert.ok(card, '提交后批注队列应显示新创建的批注卡片');
    assert.equal(card.getAttribute('data-status'), 'pending');

    const resolveBtn = document.querySelector('[data-testid="studio-annotation-resolve-ann-1"]') as HTMLButtonElement;
    resolveBtn.click();
    await flush(50);
    assert.equal(
      document.querySelector('[data-testid="studio-annotation-card-ann-1"]')?.getAttribute('data-status'),
      'resolved',
    );

    // 4. 批注队列悬浮窗：支持全软件窗口自由拖动（跨越预览区边界）、调整大小、最小化/展开
    const floatPanel = document.querySelector('[data-testid="studio-annotations-panel"]') as HTMLElement;
    assert.ok(floatPanel.classList.contains('st-annotations-panel--floating'), '批注队列应为悬浮显示框');
    const dragHandle = document.querySelector('[data-testid="studio-annotations-drag-handle"]') as HTMLElement;
    const initialTop = floatPanel.style.top;
    dragHandle.dispatchEvent(new window.MouseEvent('mousedown', { bubbles: true, button: 0, clientX: 1100, clientY: 160 }));
    window.dispatchEvent(new window.MouseEvent('mousemove', { bubbles: true, clientX: 300, clientY: 220 }));
    window.dispatchEvent(new window.MouseEvent('mouseup', { bubbles: true, clientX: 300, clientY: 220 }));
    await flush(20);
    assert.notEqual(floatPanel.style.top, initialTop, '拖动标题栏应更新悬浮窗位置');
    assert.ok(
      Number.parseInt(floatPanel.style.right, 10) >= 600,
      '悬浮窗应支持跨越右侧预览区拖到整个软件窗口左侧区域',
    );

    const resizeHandle = document.querySelector('[data-testid="studio-annotations-resize-sw"]') as HTMLElement;
    const initialWidth = floatPanel.style.width;
    resizeHandle.dispatchEvent(new window.MouseEvent('mousedown', { bubbles: true, button: 0, clientX: 500, clientY: 400 }));
    window.dispatchEvent(new window.MouseEvent('mousemove', { bubbles: true, clientX: 440, clientY: 460 }));
    window.dispatchEvent(new window.MouseEvent('mouseup', { bubbles: true, clientX: 440, clientY: 460 }));
    await flush(20);
    assert.notEqual(floatPanel.style.width, initialWidth, '拖动缩放手柄应调整悬浮窗尺寸');

    const minBtn = document.querySelector('[data-testid="studio-annotations-minimize"]') as HTMLButtonElement;
    minBtn.click();
    await flush(20);
    assert.equal(floatPanel.getAttribute('data-minimized'), 'true', '点击最小化应折叠批注列表');
    assert.equal(document.querySelector('[data-testid="studio-annotations-list"]'), null);
    minBtn.click();
    await flush(20);
    assert.equal(floatPanel.getAttribute('data-minimized'), 'false', '再次点击应展开批注列表');
    assert.ok(document.querySelector('[data-testid="studio-annotations-list"]'));

    // 5. 可视化「数据与权限」面板：切换数据表 / 角色管理 / 权限分配 / 全局权限矩阵，并一键发给 AI
    const dataTabBtn = document.querySelector('[data-testid="studio-right-tab-data"]') as HTMLButtonElement;
    assert.ok(dataTabBtn, '工作台顶部应包含「数据与权限」标签');
    dataTabBtn.click();
    await flush(40);

    assert.ok(
      document.querySelector('[data-testid="studio-data-access-panel"]'),
      '切换后应渲染可视化数据与权限中心',
    );
    (document.querySelector('[data-testid="studio-da-add-table"]') as HTMLButtonElement).click();
    await flush(25);
    (document.querySelector('[data-testid="studio-da-tab-roles"]') as HTMLButtonElement).click();
    await flush(25);
    (document.querySelector('[data-testid="studio-da-add-role"]') as HTMLButtonElement).click();
    await flush(25);
    (document.querySelector('[data-testid="studio-da-tab-permissions"]') as HTMLButtonElement).click();
    await flush(25);
    (document.querySelector('[data-testid="studio-da-perm-matrix-btn"]') as HTMLButtonElement).click();
    await flush(25);
    assert.ok(
      document.querySelector('[data-testid="studio-da-perm-matrix"]'),
      '应支持切换到全局权限一览矩阵',
    );

    const beforeSyncPrompts = sentPrompts.length;
    (document.querySelector('[data-testid="studio-da-sync-ai"]') as HTMLButtonElement).click();
    await flush(80);
    assert.ok(sentPrompts.length > beforeSyncPrompts, '点击「让 AI 生成/更新代码」应直接发送到左侧 AI 会话');
    assert.ok(
      sentPrompts[sentPrompts.length - 1]!.prompt.includes('数据表结构') &&
        sentPrompts[sentPrompts.length - 1]!.prompt.includes('角色与权限矩阵'),
      '发送给 AI 的提示词应包含完整数据表与角色权限摘要',
    );
  } finally {
    root.unmount();
    await flush(20);
    cleanup();
  }
});
