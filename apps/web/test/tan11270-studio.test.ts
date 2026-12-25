import assert from 'node:assert/strict';
import test from 'node:test';
import { JSDOM } from 'jsdom';
import { createElement } from 'react';
import {
  FALLBACK_DESIGN_PRESETS,
  FALLBACK_OFFICIAL_TEMPLATES,
  type StudioAiTurn,
  type StudioProjectRecord,
  type StudioRuntimeStatus,
} from '../src/features/studio/contracts.ts';
import {
  dispatchStudioSseEvent,
  normalizeAiTurn,
  normalizeArtifactPreview,
  normalizeBuildResult,
  normalizeBuildState,
  type StudioApi,
  type StudioSessionEventHandlers,
} from '../src/features/studio/studio-api.ts';

function setupDom() {
  const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', {
    url: 'http://127.0.0.1:5180/#/studio',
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
  return { window, container: window.document.querySelector<HTMLElement>('#root')!, cleanup };
}

const flush = (ms = 35) => new Promise((resolve) => setTimeout(resolve, ms));

function setRangeValue(input: HTMLInputElement, value: string): void {
  const setter = Object.getOwnPropertyDescriptor(globalThis.HTMLInputElement.prototype, 'value')?.set;
  setter?.call(input, value);
  input.dispatchEvent(new Event('input', { bubbles: true }));
  input.dispatchEvent(new Event('change', { bubbles: true }));
}

function setTextareaValue(input: HTMLTextAreaElement, value: string): void {
  const setter = Object.getOwnPropertyDescriptor(globalThis.HTMLTextAreaElement.prototype, 'value')?.set;
  setter?.call(input, value);
  input.dispatchEvent(new Event('input', { bubbles: true }));
  input.dispatchEvent(new Event('change', { bubbles: true }));
}

function createBaseApi(overrides: Partial<StudioApi> = {}): StudioApi {
  return {
    async listTemplates() {
      return { items: [...FALLBACK_OFFICIAL_TEMPLATES], fromFallback: false };
    },
    async listDesignPresets() {
      return { items: [...FALLBACK_DESIGN_PRESETS], fromFallback: false };
    },
    async checkEnv() {
      return { ok: true, checkedAt: new Date().toISOString(), tools: [], warnings: [] };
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
      return {
        project: {
          id: 'st-created',
          name: input.name,
          projectType: 'web',
          rootPath: input.targetPath ?? 'C:\\work\\studio-demo',
          adapter: 'vite-web',
          packageManager: 'pnpm',
          previewKind: 'web',
          services: [],
          updatedAt: new Date().toISOString(),
        },
        session: null,
      };
    },
    async detectLocalDirectory() {
      throw new Error('not used');
    },
    async importLocalProject() {
      throw new Error('not used');
    },
    async startPreview() {
      throw new Error('not used');
    },
    async stopPreview() {},
    async reloadPreview() {},
    async getRuntimeStatus() {
      return null;
    },
    async getDiagnostics() {
      return [];
    },
    async getLogs() {
      return [];
    },
    async listFiles() {
      return [];
    },
    async readFile(_projectId, relPath) {
      return { path: relPath, content: '' };
    },
    async subscribeSessionEvents() {},
    async beginAiTurn() {
      throw new Error('not used');
    },
    async finishAiTurn() {
      throw new Error('not used');
    },
    async getAiTurnChanges() {
      return { turn: null, items: [], userDirtyFiles: [], canRollback: false };
    },
    async getAiFileDiff() {
      throw new Error('not used');
    },
    async rollbackAiTurn() {
      throw new Error('not used');
    },
    async getBuildState() {
      return null;
    },
    async buildSession() {
      throw new Error('not used');
    },
    async startArtifactPreview() {
      throw new Error('not used');
    },
    async stopArtifactPreview() {},
    async getArtifactPreview() {
      return null;
    },
    async revealArtifacts() {},
    ...overrides,
  };
}

const baseTurn: StudioAiTurn = {
  id: 'turn-1',
  sessionId: 'sess-1',
  status: 'completed',
  createdAt: '2026-12-24T06:00:00.000Z',
  finishedAt: '2026-12-24T06:00:03.000Z',
  userDirtyFiles: ['src/a.txt'],
  changes: [
    { path: 'src/b.ts', kind: 'modify', additions: 2, deletions: 1 },
    { path: 'src/c.ts', kind: 'create', additions: 3, deletions: 0, userDirty: true },
  ],
  additions: 5,
  deletions: 1,
  baselineScreenshot: { assetId: 'asset-1', sessionId: 'sess-1', width: 1280, height: 720 },
};

test('TAN-11270 契约归一化与 SSE：AI 轮次 / 构建日志 / 构建状态 / 产物预览', () => {
  const turn = normalizeAiTurn(baseTurn);
  assert.equal(turn?.changes.length, 2);
  assert.equal(turn?.changes[0]?.kind, 'modify');
  assert.equal(turn?.changes[1]?.userDirty, true);
  assert.equal(turn?.baselineScreenshot?.assetId, 'asset-1');
  assert.deepEqual(turn?.userDirtyFiles, ['src/a.txt']);

  const buildResult = normalizeBuildResult({
    ok: true,
    durationMs: 1234,
    outputDir: 'dist',
    artifacts: [{ path: 'dist/assets/index.js', sizeBytes: 2048 }],
    diagnostics: [],
    logs: ['vite build done'],
  });
  assert.equal(buildResult?.outputDir, 'dist');
  assert.equal(buildResult?.artifacts[0]?.sizeBytes, 2048);

  const build = normalizeBuildState({
    sessionId: 'sess-1',
    status: 'success',
    startedAt: '2026-12-24T06:00:00.000Z',
    durationMs: 1234,
    result: buildResult,
    logs: [{ stream: 'stdout', line: 'building', timestamp: '2026-12-24T06:00:00.000Z', serviceId: 'web' }],
  });
  assert.equal(build?.status, 'success');
  assert.equal(build?.logs?.[0]?.category, 'build');
  assert.equal(build?.result?.ok, true);

  const preview = normalizeArtifactPreview({
    sessionId: 'sess-1',
    url: 'http://127.0.0.1:59999',
    port: 59999,
    pid: 123,
    outputDir: 'dist',
    startedAt: '2026-12-24T06:00:05.000Z',
  });
  assert.equal(preview?.port, 59999);

  const events: string[] = [];
  const handlers: StudioSessionEventHandlers = {
    onBuildLog: (entry) => events.push(`log:${entry.category}:${entry.line}`),
    onBuildStatus: (state) => events.push(`status:${state.status}:${state.result?.ok}`),
    onTurn: ({ phase, turn: received }) => events.push(`turn:${phase}:${received.changes.length}`),
  };
  dispatchStudioSseEvent('studio.build.log', { sessionId: 's', entry: { stream: 'stdout', line: 'vite v6', serviceId: 'web', timestamp: new Date().toISOString() } }, handlers);
  dispatchStudioSseEvent('studio.build.status', { sessionId: 's', build: { sessionId: 's', status: 'success', result: buildResult } }, handlers);
  dispatchStudioSseEvent('studio.turn', { sessionId: 's', phase: 'finish', turn: baseTurn }, handlers);
  assert.deepEqual(events, ['log:build:vite v6', 'status:success:true', 'turn:finish:2']);
});

test('TAN-11270 工作台 DOM：Diff Tab / 左右与滑块对比 / 二次确认撤销 / 构建摘要与产物预览', async () => {
  const env = setupDom();
  env.window.localStorage.clear();
  const project: StudioProjectRecord = {
    id: 'st-proj-1',
    name: 'Studio 对比演示站',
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

  let rollbackCalls = 0;
  let buildCalls = 0;
  let revealCalls = 0;
  let startPreviewCalls = 0;
  let stopPreviewCalls = 0;
  const rolledBackTurn: StudioAiTurn = {
    ...baseTurn,
    status: 'rolled-back',
    rollback: {
      ok: true,
      at: '2026-12-24T06:01:00.000Z',
      restored: ['src/b.ts'],
      deleted: ['src/c.ts'],
      skipped: [],
      conflicts: [],
      message: '已撤销本轮 AI 修改：还原 1 个文件，删除 1 个新增文件',
    },
  };
  const api = createBaseApi({
    async getAiTurnChanges() {
      return {
        turn: baseTurn,
        items: baseTurn.changes,
        userDirtyFiles: baseTurn.userDirtyFiles,
        canRollback: true,
      };
    },
    async getAiFileDiff(_projectId, _sessionId, path) {
      return {
        path,
        diff: `diff --git a/${path} b/${path}\n@@ -1,2 +1,2 @@\n-old-${path}\n+new-${path}\n`,
        kind: 'modify',
        additions: 1,
        deletions: 1,
        binary: false,
      };
    },
    async rollbackAiTurn() {
      rollbackCalls += 1;
      return {
        turnId: 'turn-1',
        ok: true,
        at: '2026-12-24T06:01:00.000Z',
        restored: ['src/b.ts'],
        deleted: ['src/c.ts'],
        skipped: [],
        conflicts: [],
        message: '已撤销本轮 AI 修改：还原 1 个文件，删除 1 个新增文件',
        turn: rolledBackTurn,
      };
    },
    async buildSession() {
      buildCalls += 1;
      return {
        ok: true,
        durationMs: 1234,
        outputDir: 'dist',
        artifacts: [
          { path: 'dist/assets/index-abc.js', sizeBytes: 204800 },
          { path: 'dist/index.html', sizeBytes: 512 },
        ],
        diagnostics: [],
        logs: ['vite v6 building', 'built in 1.23s'],
      };
    },
    async startArtifactPreview() {
      startPreviewCalls += 1;
      return {
        sessionId: 'sess-1',
        url: 'http://127.0.0.1:59999',
        port: 59999,
        pid: 123,
        outputDir: 'dist',
        startedAt: '2026-12-24T06:02:00.000Z',
      };
    },
    async stopArtifactPreview() {
      stopPreviewCalls += 1;
    },
    async revealArtifacts() {
      revealCalls += 1;
    },
  });

  const { createRoot } = await import('react-dom/client');
  const { StudioWorkspace } = await import('../src/features/studio/StudioWorkspace.tsx');
  const root = createRoot(env.container);
  try {
    root.render(
      createElement(StudioWorkspace, {
        api,
        project,
        initialSession,
        hostOrigin: 'http://127.0.0.1:5180',
        onBackHome: () => {},
      }),
    );
    await flush(300);

    // 1) 顶部撤销按钮 / 右侧 Diff Tab / 对比模式（基线截图已就绪时可切换）
    const undoButton = env.container.querySelector<HTMLButtonElement>('[data-testid="studio-undo-ai"]')!;
    assert.ok(undoButton);
    assert.equal(undoButton.disabled, false);
    assert.match(undoButton.getAttribute('aria-label') ?? '', /撤销本次 AI 修改/);
    assert.match(undoButton.getAttribute('aria-label') ?? '', /2/);
    assert.ok(env.container.querySelector('[data-testid="studio-right-tab-diff"]'));
    assert.equal(env.container.querySelector('[data-testid="studio-compare-mode-slider"]'), null);
    assert.equal(env.container.querySelector('[data-testid="studio-compare-mode-side"]'), null);

    // 2) Diff Tab：文件清单 + 单文件 Unified Diff 着色
    env.container.querySelector<HTMLButtonElement>('[data-testid="studio-right-tab-diff"]')!.click();
    await flush(300);
    assert.ok(env.container.querySelector('[data-testid="studio-diff-panel"]'));
    const diffList = env.container.querySelector('[data-testid="studio-diff-file-list"]')?.textContent ?? '';
    assert.match(diffList, /src\/b\.ts/);
    assert.match(diffList, /src\/c\.ts/);
    assert.match(diffList, /含你的未提交改动/);
    assert.match(env.container.querySelector('[data-testid="studio-diff-total-stat"]')?.textContent ?? '', /2 个文件/);
    const diffCode = env.container.querySelector('[data-testid="studio-diff-code"]')?.textContent ?? '';
    assert.match(diffCode, /diff --git a\/src\/b\.ts/);
    assert.match(diffCode, /\+new-src\/b\.ts/);
    assert.ok(env.container.querySelector('.st-diff-line.is-add'));
    // 点击第二个文件后应重新请求并渲染对应 diff
    env.container.querySelector<HTMLButtonElement>('[data-testid="studio-diff-file-src/c.ts"]')!.click();
    await flush(300);
    assert.match(
      env.container.querySelector('[data-testid="studio-diff-code"]')?.textContent ?? '',
      /\+new-src\/c\.ts/,
    );

    // 3) 回到实时预览：已移除左右对比与滑块对比模式
    env.container.querySelector<HTMLButtonElement>('[data-testid="studio-right-tab-preview"]')!.click();
    await flush(20);
    assert.equal(env.container.querySelector('[data-testid="studio-compare-mode-slider"]'), null);
    assert.equal(env.container.querySelector('[data-testid="studio-compare-mode-side"]'), null);

    // 4) 一键撤销：先弹二次确认 + 影响文件清单，再确认调用 API，成功后关闭并显示结果
    undoButton.click();
    await flush(40);
    const dialog = env.container.querySelector('[data-testid="studio-rollback-dialog"]');
    assert.ok(dialog);
    const dialogText = dialog?.textContent ?? '';
    assert.match(dialogText, /确认撤销本次 AI 修改/);
    assert.match(dialogText, /src\/b\.ts/);
    assert.match(dialogText, /src\/c\.ts/);
    assert.match(dialogText, /src\/a\.txt/);
    assert.equal(rollbackCalls, 0, '二次确认前不得调用回滚接口');
    env.container.querySelector<HTMLButtonElement>('[data-testid="studio-rollback-confirm"]')!.click();
    await flush(120);
    assert.equal(rollbackCalls, 1);
    assert.equal(env.container.querySelector('[data-testid="studio-rollback-dialog"]'), null);
    assert.match(
      env.container.querySelector('[data-testid="studio-rollback-message"]')?.textContent ?? '',
      /已撤销本轮 AI 修改/,
    );
    assert.equal(
      env.container.querySelector<HTMLButtonElement>('[data-testid="studio-undo-ai"]')?.disabled,
      true,
      '已撤销后不应再可点撤销',
    );

    // 5) 构建：调用 build()、打开底部构建面板、展示状态/耗时/产物目录/主要文件体积
    env.container.querySelector<HTMLButtonElement>('[data-testid="studio-build-button"]')!.click();
    await flush(120);
    assert.equal(buildCalls, 1);
    const bottom = env.container.querySelector('[data-testid="studio-bottom-panel"]');
    assert.equal(bottom?.getAttribute('data-open'), 'true');
    assert.ok(env.container.querySelector('[data-testid="studio-bottom-tab-build"]')?.className.includes('is-active'));
    const summary = env.container.querySelector('[data-testid="studio-build-summary"]');
    assert.equal(summary?.getAttribute('data-status'), 'success');
    assert.match(env.container.querySelector('[data-testid="studio-build-status"]')?.textContent ?? '', /构建成功/);
    assert.match(env.container.querySelector('[data-testid="studio-build-duration"]')?.textContent ?? '', /1\.23s/);
    assert.match(env.container.querySelector('[data-testid="studio-build-output-dir"]')?.textContent ?? '', /dist/);
    const artifactsText = env.container.querySelector('[data-testid="studio-build-artifacts"]')?.textContent ?? '';
    assert.match(artifactsText, /dist\/assets\/index-abc\.js/);
    assert.match(artifactsText, /200\.0 KB/);
    assert.match(artifactsText, /512 B/);

    // 打开产物目录 & 启动产物预览（vite preview）
    env.container.querySelector<HTMLButtonElement>('[data-testid="studio-build-open-dir"]')!.click();
    await flush(30);
    assert.equal(revealCalls, 1);
    env.container.querySelector<HTMLButtonElement>('[data-testid="studio-build-start-preview"]')!.click();
    await flush(80);
    assert.equal(startPreviewCalls, 1);
    assert.ok(env.container.querySelector('[data-testid="studio-artifact-preview-banner"]'));
    assert.match(
      env.container.querySelector('[data-testid="studio-artifact-preview-banner"]')?.textContent ?? '',
      /http:\/\/127\.0\.0\.1:59999/,
    );
    assert.ok(env.container.querySelector('[data-testid="studio-preview-source"]'));
    const artifactIframe = env.container.querySelector<HTMLIFrameElement>('[data-testid="studio-preview-iframe"]');
    assert.equal(artifactIframe?.getAttribute('src'), 'http://127.0.0.1:59999/');
    // 停止产物预览
    env.container.querySelector<HTMLButtonElement>('[data-testid="studio-artifact-preview-stop"]')!.click();
    await flush(80);
    assert.equal(stopPreviewCalls, 1);
    assert.equal(env.container.querySelector('[data-testid="studio-artifact-preview-banner"]'), null);
  } finally {
    root.unmount();
    await flush(10);
    env.cleanup();
  }
});

test('TAN-11270 聊天生命周期：发送前先留存基线、AI 完成后才收尾本轮改动集', async () => {
  const env = setupDom();
  env.window.localStorage.clear();
  const project: StudioProjectRecord = {
    id: 'st-proj-chat',
    name: 'Studio 生命周期测试',
    projectType: 'web',
    rootPath: 'C:\\work\\studio-chat',
    adapter: 'vite-web',
    packageManager: 'pnpm',
    previewKind: 'web',
    services: [{ id: 'web', role: 'frontend', adapter: 'vite-web', cwd: '.', packageManager: 'pnpm' }],
    updatedAt: new Date().toISOString(),
  };
  const initialSession: StudioRuntimeStatus = {
    sessionId: 'sess-chat',
    serviceId: 'web',
    phase: 'ready',
    previewTarget: {
      kind: 'web',
      sessionId: 'sess-chat',
      serviceId: 'web',
      url: 'http://127.0.0.1:54322/',
      proxyPort: 54322,
      sessionNonce: 'studio-nonce-chat-12345678',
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
  const events: string[] = [];
  const openTurn: StudioAiTurn = {
    id: 'turn-chat-1',
    sessionId: 'sess-chat',
    status: 'open',
    createdAt: '2026-12-24T06:10:00.000Z',
    userDirtyFiles: [],
    changes: [],
    additions: 0,
    deletions: 0,
    baselineScreenshot: null,
  };
  const api = createBaseApi({
    async getAiTurnChanges() {
      return { turn: null, items: [], userDirtyFiles: [], canRollback: false };
    },
    async beginAiTurn(_projectId, _sessionId, input) {
      events.push(`begin:${input?.prompt ?? ''}`);
      return { ...openTurn };
    },
    async finishAiTurn() {
      events.push('finish');
      return {
        ...openTurn,
        status: 'completed',
        changes: [{ path: 'src/App.tsx', kind: 'modify', additions: 2, deletions: 1 }],
        additions: 2,
        deletions: 1,
      };
    },
  });
  const transport = {
    async send(prompt: string, handlers: { onDelta: (text: string) => void }) {
      events.push(`transport:${prompt}`);
      handlers.onDelta('已调整首页布局');
    },
  };

  const { createRoot } = await import('react-dom/client');
  const { StudioWorkspace } = await import('../src/features/studio/StudioWorkspace.tsx');
  const root = createRoot(env.container);
  try {
    root.render(
      createElement(StudioWorkspace, {
        api,
        project,
        initialSession,
        chatTransport: transport,
        hostOrigin: 'http://127.0.0.1:5180',
        onBackHome: () => {},
      }),
    );
    await flush(200);
    const textarea = env.container.querySelector<HTMLTextAreaElement>('[data-testid="studio-chat-input"]')!;
    assert.ok(textarea);
    setTextareaValue(textarea, '把卡片调整成两列');
    await flush(40);
    env.container.querySelector<HTMLButtonElement>('[data-testid="studio-chat-send"]')!.click();
    await flush(300);
    assert.deepEqual(events, ['begin:把卡片调整成两列', 'transport:把卡片调整成两列', 'finish']);
    assert.match(env.container.querySelector('[data-testid="studio-chat-panel"]')?.textContent ?? '', /已调整首页布局/);
    // 收尾后本轮改动集已回填 → 撤销按钮/变更 Tab 可用
    const undo = env.container.querySelector<HTMLButtonElement>('[data-testid="studio-undo-ai"]')!;
    assert.equal(undo.disabled, false);
    assert.match(env.container.querySelector('[data-testid="studio-right-tab-diff"]')?.textContent ?? '', /变更 \(1\)/);
  } finally {
    root.unmount();
    await flush(10);
    env.cleanup();
  }
});
