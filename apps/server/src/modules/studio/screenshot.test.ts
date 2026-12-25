import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { AppError } from '../../http/errors.ts';
import {
  captureWithPlaywright,
  normalizeStudioPreviewUrl,
  StudioScreenshotService,
  type PlaywrightCaptureResult,
} from './screenshot.ts';
import { StudioScreenshotAssetStore } from './screenshot-assets.ts';
import { startStudioPreviewFixture, TINY_PNG, TINY_PNG_BASE64 } from './screenshot-test-helpers.ts';

function tempDir(t: TestContext, prefix = 'daex-studio-shot-'): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => {
    try {
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    } catch {
      // Windows 句柄延迟释放。
    }
  });
  return dir;
}

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function fakeHeadless(png = TINY_PNG): (options: { url: string }) => Promise<PlaywrightCaptureResult> {
  return async (options) => ({
    png,
    width: 1,
    height: 1,
    url: options.url,
    title: '',
    viewport: { width: 320, height: 240 },
    fullPage: false,
  });
}

test('TAN-11267 URL 校验：仅允许无凭据的 http(s) 预览地址', () => {
  assert.equal(normalizeStudioPreviewUrl('http://127.0.0.1:4173/preview'), 'http://127.0.0.1:4173/preview');
  for (const bad of ['', 'file:///C:/secret.txt', 'javascript:alert(1)', 'data:text/html,hi', 'http://user:pass@127.0.0.1/', 'not a url']) {
    assert.throws(() => normalizeStudioPreviewUrl(bad), AppError);
  }
});

test('TAN-11267 Playwright 无头降级：viewport 截图、独立临时 userDataDir、无残留进程', async (t) => {
  const fixture = await startStudioPreviewFixture(t);
  const root = tempDir(t);
  const shot = await captureWithPlaywright({
    url: fixture.url,
    viewport: { width: 320, height: 240 },
    userDataRoot: root,
    collectDiagnostics: true,
    timeoutMs: 20_000,
  });
  assert.equal(shot.width, 320);
  assert.equal(shot.height, 240);
  assert.equal(shot.fullPage, false);
  assert.equal(shot.url, fixture.url);
  assert.deepEqual([...shot.png.subarray(0, 8)], [137, 80, 78, 71, 13, 10, 26, 10]);
  const diagnostics = shot.diagnostics;
  assert.ok(diagnostics);
  assert.ok(['bundled', 'chrome', 'msedge'].includes(diagnostics.browserChannel));
  assert.ok(diagnostics.profileDirs.length >= 1, '每次截图都有单独的临时 profile 目录');
  assert.equal(diagnostics.profilesRemoved, true);
  assert.equal(diagnostics.browserClosed, true);
  assert.deepEqual(readdirSync(root), [], '临时 userDataDir 已删除');
  assert.ok(diagnostics.processIds.length >= 1, '诊断采集到了浏览器进程');
  const stillAlive = diagnostics.processIds.filter(isAlive);
  assert.deepEqual(stillAlive, [], '浏览器及其渲染/GPU 子进程已全部退出');
});

test('TAN-11267 Playwright 元素裁切与整页截图', async (t) => {
  const fixture = await startStudioPreviewFixture(t);
  const root = tempDir(t);
  const element = await captureWithPlaywright({
    url: fixture.url,
    viewport: { width: 320, height: 240 },
    selector: '#box',
    fullPage: true,
    userDataRoot: root,
    timeoutMs: 20_000,
  });
  assert.equal(element.width, 120);
  assert.equal(element.height, 60);
  assert.equal(element.selector, '#box');
  assert.equal(element.fullPage, false, 'selector 元素裁切优先于 fullPage');

  const fullPage = await captureWithPlaywright({
    url: fixture.url,
    viewport: { width: 320, height: 240 },
    fullPage: true,
    userDataRoot: root,
    timeoutMs: 20_000,
  });
  assert.equal(fullPage.width, 320);
  assert.equal(fullPage.height, 1560);
  assert.equal(fullPage.fullPage, true);
  assert.deepEqual(readdirSync(root), []);
});

test('TAN-11267 自动通道：桌面原生不可用/抛错时自动降级 Playwright 并保存资产', async (t) => {
  const dir = tempDir(t);
  const store = new StudioScreenshotAssetStore(dir, { ttlMs: 60_000 });
  t.after(() => store.stopSweeper());
  let nativeCalls = 0;
  let headlessCalls = 0;
  const fixture = await startStudioPreviewFixture(t);

  const unavailable = new StudioScreenshotService(store, {
    nativeCapture: async () => {
      nativeCalls += 1;
      return null;
    },
    headlessCapture: async (options) => {
      headlessCalls += 1;
      return fakeHeadless()(options);
    },
  });
  const rect = { x: 0, y: 0, width: 320, height: 240 };
  const fallback = await unavailable.capturePreview({
    sessionId: 'session-auto',
    url: fixture.url,
    rect,
    viewport: { width: 320, height: 240 },
  });
  assert.equal(nativeCalls, 1);
  assert.equal(headlessCalls, 1);
  assert.equal(fallback.channel, 'playwright-headless');
  assert.equal(fallback.rect, undefined);
  assert.equal(fallback.sourceUrl, fixture.url);
  assert.ok(await store.lookup('session-auto', fallback.assetId));

  const throwing = new StudioScreenshotService(store, {
    nativeCapture: async () => {
      nativeCalls += 1;
      throw new Error('window hidden');
    },
    headlessCapture: async (options) => {
      headlessCalls += 1;
      return fakeHeadless()(options);
    },
  });
  const recovered = await throwing.capturePreview({
    sessionId: 'session-auto',
    url: fixture.url,
    rect,
  });
  assert.equal(recovered.channel, 'playwright-headless');
  assert.equal(nativeCalls, 2);
  assert.equal(headlessCalls, 2);
});

test('TAN-11267 桌面原生成功时零无头开销；强制通道与上传接口可用', async (t) => {
  const dir = tempDir(t);
  const store = new StudioScreenshotAssetStore(dir, { ttlMs: 60_000 });
  t.after(() => store.stopSweeper());
  let nativeCalls = 0;
  let headlessCalls = 0;
  const service = new StudioScreenshotService(store, {
    nativeCapture: async () => {
      nativeCalls += 1;
      return { png: TINY_PNG, width: 1, height: 1 };
    },
    headlessCapture: async () => {
      headlessCalls += 1;
      throw new Error('桌面原生成功时不应调用 Playwright');
    },
  });
  const rect = { x: 10, y: 20, width: 120, height: 60 };
  const native = await service.capturePreview({
    sessionId: 'session-native',
    url: 'http://127.0.0.1:4173/preview',
    rect,
    viewport: { width: 1280, height: 800 },
  });
  assert.equal(native.channel, 'desktop-native');
  assert.deepEqual(native.rect, rect);
  assert.equal(nativeCalls, 1);
  assert.equal(headlessCalls, 0);
  assert.ok(await store.lookup('session-native', native.assetId));

  // 强制 Playwright：即使有 rect 也不调用原生。
  const forced = await new StudioScreenshotService(store, {
    nativeCapture: async () => {
      nativeCalls += 1;
      return { png: TINY_PNG, width: 1, height: 1 };
    },
    headlessCapture: fakeHeadless(),
  }).capturePreview({
    sessionId: 'session-native',
    url: 'http://127.0.0.1:4173/preview',
    rect,
    channel: 'playwright-headless',
  });
  assert.equal(forced.channel, 'playwright-headless');
  assert.equal(nativeCalls, 1);

  await assert.rejects(
    service.capturePreview({ sessionId: 'session-native', url: 'http://127.0.0.1:4173/preview', channel: 'desktop-native' }),
    (error: unknown) => error instanceof AppError && error.code === 'VALIDATION_ERROR',
  );
  const noNative = new StudioScreenshotService(store, {
    nativeCapture: async () => null,
    headlessCapture: fakeHeadless(),
  });
  await assert.rejects(
    noNative.capturePreview({
      sessionId: 'session-native',
      url: 'http://127.0.0.1:4173/preview',
      rect,
      channel: 'desktop-native',
    }),
    (error: unknown) => error instanceof AppError && error.code === 'SERVICE_UNAVAILABLE',
  );

  const uploaded = await service.uploadNative({
    sessionId: 'session-native',
    pngBase64: TINY_PNG_BASE64,
    sourceUrl: 'http://127.0.0.1:4173/preview',
    capturedAt: '2026-12-24T00:00:00.000Z',
    rect,
  });
  assert.equal(uploaded.channel, 'desktop-native');
  assert.equal(uploaded.capturedAt, '2026-12-24T00:00:00.000Z');
  assert.equal(uploaded.width, 1);
  await assert.rejects(
    service.uploadNative({ sessionId: 'session-native', pngBase64: 'a'.repeat(16) }),
    AppError,
  );
});
