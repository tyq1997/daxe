import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  canTransitionRuntimePhase,
  compareReloadLevel,
  createDefaultStudioProjectConfig,
  createHostToPreviewMessage,
  createPreviewToHostMessage,
  ElementSelectionPayloadSchema,
  ExecutionContextSchema,
  isRuntimePhaseActive,
  maxReloadLevel,
  parseHostToPreviewMessage,
  parsePreviewToHostMessage,
  PreviewTargetSchema,
  STUDIO_BRIDGE_CHANNEL,
  StudioAdapterRegistry,
  StudioAnnotationSchema,
  StudioDiagnosticSchema,
  StudioScreenshotRectSchema,
  type StudioAdapter,
} from '../src/index.ts';

const now = '2026-12-24T03:40:00.000Z';
const validNonce = 'studio-session-nonce-123456';

test('RuntimePhase 状态机迁移与活跃判定', () => {
  assert.equal(canTransitionRuntimePhase('idle', 'preparing'), true);
  assert.equal(canTransitionRuntimePhase('starting', 'ready'), true);
  assert.equal(canTransitionRuntimePhase('ready', 'reloading'), true);
  assert.equal(canTransitionRuntimePhase('ready', 'sleeping'), true);
  assert.equal(canTransitionRuntimePhase('stopped', 'ready'), false);
  assert.equal(canTransitionRuntimePhase('sleeping', 'building'), false);

  assert.equal(isRuntimePhaseActive('ready'), true);
  assert.equal(isRuntimePhaseActive('reloading'), true);
  assert.equal(isRuntimePhaseActive('sleeping'), false);
  assert.equal(isRuntimePhaseActive('stopped'), false);
});

test('ReloadLevel 排序比较与聚合取最大级别', () => {
  assert.ok(compareReloadLevel('L1_HMR', 'L2_RELOAD') < 0);
  assert.ok(compareReloadLevel('L4_FULL_BUILD', 'L3_REINSTALL_RESTART') > 0);
  assert.equal(maxReloadLevel([]), 'L1_HMR');
  assert.equal(
    maxReloadLevel(['L1_HMR', 'L3_REINSTALL_RESTART', 'L2_RELOAD']),
    'L3_REINSTALL_RESTART',
  );
});

test('ExecutionContext 预留 worktreeId 与 targetDeviceId 默认值', () => {
  const cfg = createDefaultStudioProjectConfig({ name: 'Web App' });
  const service = cfg.services[0];
  assert.ok(service);
  const ctx = ExecutionContextSchema.parse({
    projectId: 'proj-1',
    sessionId: 'sess-1',
    serviceId: service.id,
    projectRoot: '/workspace/demo',
    serviceCwd: '/workspace/demo',
    config: cfg,
    service,
  });
  assert.equal(ctx.worktreeId, null);
  assert.equal(ctx.targetDeviceId, 'local');

  const remoteCtx = ExecutionContextSchema.parse({
    projectId: 'proj-1',
    sessionId: 'sess-2',
    serviceId: service.id,
    projectRoot: '/workspace/demo',
    serviceCwd: '/workspace/demo',
    worktreeId: 'wt-tan-11272',
    targetDeviceId: 'cloud-pc-01',
    config: cfg,
    service,
  });
  assert.equal(remoteCtx.worktreeId, 'wt-tan-11272');
  assert.equal(remoteCtx.targetDeviceId, 'cloud-pc-01');
});

test('PreviewTarget 按预览承载面类型校验必填字段', () => {
  const webTarget = PreviewTargetSchema.parse({
    kind: 'web',
    sessionId: 'sess-1',
    serviceId: 'web',
    url: 'http://127.0.0.1:43101',
    proxyPort: 43101,
    sessionNonce: validNonce,
  });
  assert.equal(webTarget.route, '/');
  assert.equal(webTarget.capabilities.supportsInspector, true);

  // Web 缺少 url 必须报错
  assert.throws(
    () =>
      PreviewTargetSchema.parse({
        kind: 'web',
        sessionId: 'sess-1',
        serviceId: 'web',
      }),
    /url/,
  );

  // 非 Web 预览类型允许不填 url
  const deviceTarget = PreviewTargetSchema.parse({
    kind: 'device-stream',
    sessionId: 'sess-2',
    serviceId: 'ios-app',
    streamUrl: 'http://127.0.0.1:45000/stream',
  });
  assert.equal(deviceTarget.kind, 'device-stream');
});

test('StudioDiagnostic 与 StudioScreenshotRect 边界校验', () => {
  const diag = StudioDiagnosticSchema.parse({
    id: 'diag-1',
    source: 'typescript',
    message: "Property 'foo' does not exist on type 'Props'",
    file: 'src/App.tsx',
    line: 24,
    column: 9,
    timestamp: now,
  });
  assert.equal(diag.severity, 'error');
  assert.equal(diag.count, 1);

  assert.throws(() =>
    StudioDiagnosticSchema.parse({
      id: 'diag-2',
      source: 'runtime',
      message: 'err',
      line: 0,
      timestamp: now,
    }),
  );

  assert.doesNotThrow(() =>
    StudioScreenshotRectSchema.parse({ x: 0, y: 0, width: 1280, height: 720 }),
  );
  assert.throws(() => StudioScreenshotRectSchema.parse({ x: -1, y: 0, width: 100, height: 100 }));
  assert.throws(() => StudioScreenshotRectSchema.parse({ x: 0, y: 0, width: 0, height: 100 }));
});

test('StudioAdapterRegistry 注册、筛选与重复防护', () => {
  const registry = new StudioAdapterRegistry();
  const mockAdapter: StudioAdapter = {
    id: 'vite-web',
    name: 'Vite Web Adapter',
    projectTypes: ['web'],
    previewKind: 'web',
    async detect() {
      return { matched: true, confidence: 0.95 };
    },
    async start() {
      return { phase: 'ready', previewTarget: null };
    },
    async stop() {},
    async reload() {},
    classifyChange() {
      return 'L1_HMR';
    },
    async getStatus() {
      return null;
    },
  };

  registry.register(mockAdapter);
  assert.equal(registry.has('vite-web'), true);
  assert.equal(registry.list({ projectType: 'web', previewKind: 'web' }).length, 1);
  assert.equal(registry.list({ projectType: 'game' }).length, 0);
  assert.throws(() => registry.register(mockAdapter), /已注册/);
  assert.doesNotThrow(() => registry.register(mockAdapter, { override: true }));
});

test('ElementSelectionPayload 与 StudioAnnotation 校验与静态降级支持', () => {
  const astElement = ElementSelectionPayloadSchema.parse({
    elementPath: 'main > section.hero > button.cta',
    tagName: 'button',
    classNames: ['cta', 'primary'],
    textPreview: '立即体验',
    componentName: 'HeroSection',
    componentStack: ['App', 'HomePage', 'HeroSection'],
    source: {
      file: 'src/components/HeroSection.tsx',
      line: 42,
      column: 7,
      componentName: 'HeroSection',
      framework: 'react',
      resolution: 'ast',
    },
    computedStyle: { color: 'rgb(255, 255, 255)', fontSize: '16px' },
    boundingBox: { x: 120, y: 240, width: 140, height: 44, devicePixelRatio: 2 },
    route: '/',
    capturedAt: now,
  });
  assert.equal(astElement.source?.line, 42);

  // 静态页降级（无 source / componentStack）同样合法
  const staticElement = ElementSelectionPayloadSchema.parse({
    elementPath: 'body > header > h1',
    tagName: 'h1',
    boundingBox: { x: 0, y: 0, width: 320, height: 48 },
  });
  assert.equal(staticElement.source, undefined);
  assert.deepEqual(staticElement.componentStack, []);

  // 负数宽高必须报错
  assert.throws(() =>
    ElementSelectionPayloadSchema.parse({
      elementPath: 'div',
      tagName: 'div',
      boundingBox: { x: 0, y: 0, width: -10, height: 20 },
    }),
  );

  // 批注覆盖全部 4 种状态
  for (const status of ['pending', 'in_progress', 'resolved', 'dismissed'] as const) {
    const ann = StudioAnnotationSchema.parse({
      id: `ann-${status}`,
      projectId: 'proj-1',
      status,
      comment: '把按钮圆角改为 8px 并增大内边距',
      element: astElement,
      createdAt: now,
      updatedAt: now,
    });
    assert.equal(ann.status, status);
  }

  // 空批注内容报错
  assert.throws(() =>
    StudioAnnotationSchema.parse({
      id: 'ann-empty',
      projectId: 'proj-1',
      comment: '   ',
      element: staticElement,
      createdAt: now,
      updatedAt: now,
    }),
  );
});

test('Inspector / Bridge 双向 postMessage 契约校验（channel + nonce + 严格载荷）', () => {
  const hostMsg = createHostToPreviewMessage(validNonce, 'inspector:set-mode', {
    mode: 'pick',
  });
  assert.equal(hostMsg.channel, STUDIO_BRIDGE_CHANNEL);
  const parsedHost = parseHostToPreviewMessage(hostMsg, validNonce);
  assert.equal(parsedHost.ok, true);
  if (parsedHost.ok) {
    assert.equal(parsedHost.message.type, 'inspector:set-mode');
    assert.equal(parsedHost.message.payload.mode, 'pick');
  }

  const previewMsg = createPreviewToHostMessage(validNonce, 'bridge:ready', {
    url: 'http://127.0.0.1:43101/',
    route: '/',
    title: 'Demo',
    viewport: { width: 1280, height: 800, devicePixelRatio: 1 },
    supportsAstLoc: true,
  });
  const parsedPreview = parsePreviewToHostMessage(previewMsg, validNonce);
  assert.equal(parsedPreview.ok, true);
  if (parsedPreview.ok && parsedPreview.message.type === 'bridge:ready') {
    assert.equal(parsedPreview.message.payload.supportsAstLoc, true);
  }

  // 非法 channel 被忽略
  const badChannel = parsePreviewToHostMessage(
    { ...previewMsg, channel: 'other-channel' },
    validNonce,
  );
  assert.equal(badChannel.ok, false);
  if (!badChannel.ok) assert.equal(badChannel.reason, 'invalid_channel');

  // 非法 nonce 被拒绝
  const badNonce = parsePreviewToHostMessage(previewMsg, 'wrong-session-nonce-99999');
  assert.equal(badNonce.ok, false);
  if (!badNonce.ok) assert.equal(badNonce.reason, 'nonce_mismatch');

  // 方向错配（把 Host 消息喂给 Preview→Host 解析器）返回 invalid_payload
  const wrongDirection = parsePreviewToHostMessage(hostMsg, validNonce);
  assert.equal(wrongDirection.ok, false);
  if (!wrongDirection.ok) assert.equal(wrongDirection.reason, 'invalid_payload');

  // 携带多余字段被 strict 拒绝
  const extraField = parseHostToPreviewMessage({ ...hostMsg, injected: true }, validNonce);
  assert.equal(extraField.ok, false);
  if (!extraField.ok) assert.equal(extraField.reason, 'invalid_payload');
});
