import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { buildApp } from '../../app.ts';
import { TINY_PNG, TINY_PNG_BASE64, startStudioPreviewFixture } from './screenshot-test-helpers.ts';

function tempDir(t: TestContext): string {
  const dir = mkdtempSync(join(tmpdir(), 'daex-studio-routes-'));
  t.after(() => {
    try {
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    } catch {
      // Windows 句柄延迟释放。
    }
  });
  return dir;
}

function appEnv(dir: string, extra: Record<string, string> = {}): Record<string, string> {
  return {
    DAEX_ALLOW_NO_AUTH: '1',
    LOG_LEVEL: 'silent',
    DAEX_DB_PATH: join(dir, 'daex.db'),
    DAEX_STUDIO_SCREENSHOTS_DIR: join(dir, 'screenshots'),
    ...extra,
  };
}

test('TAN-11267 路由集成：无桌面端自动 Playwright 截图 → 上传/读取/隔离/删除', async (t) => {
  const dir = tempDir(t);
  const fixture = await startStudioPreviewFixture(t);
  const app = buildApp({ env: appEnv(dir) });
  t.after(async () => {
    await app.close();
  });

  // 1) 统一 capture：无桌面壳且提供 selector → 自动走 Playwright，返回可读 PNG 资产。
  const captured = await app.inject({
    method: 'POST',
    url: '/api/studio/sessions/route-session/screenshots/capture',
    payload: { url: fixture.url, viewport: { width: 320, height: 240 }, selector: '#box' },
  });
  assert.equal(captured.statusCode, 201, captured.body);
  const meta = captured.json() as Record<string, unknown>;
  assert.equal(meta.sessionId, 'route-session');
  assert.equal(meta.channel, 'playwright-headless');
  assert.equal(meta.mimeType, 'image/png');
  assert.equal(meta.width, 120);
  assert.equal(meta.height, 60);
  assert.equal(meta.selector, '#box');
  assert.equal(meta.sourceUrl, fixture.url);
  assert.equal(typeof meta.assetId, 'string');
  assert.equal(meta.url, `/api/studio/sessions/route-session/screenshots/${String(meta.assetId)}`);
  assert.ok(Date.parse(String(meta.expiresAt)) > Date.parse(String(meta.capturedAt)));

  // 2) 读取：同会话 200 + image/png；跨会话/不存在 404。
  const image = await app.inject({ method: 'GET', url: String(meta.url) });
  assert.equal(image.statusCode, 200);
  assert.equal(image.headers['content-type'], 'image/png');
  assert.equal(image.headers['cache-control'], 'private, no-store, max-age=0');
  assert.equal(image.headers['x-studio-channel'], 'playwright-headless');
  assert.deepEqual([...image.rawPayload.subarray(0, 8)], [137, 80, 78, 71, 13, 10, 26, 10]);
  assert.equal(image.rawPayload.length, Number(image.headers['content-length']));
  const crossSession = await app.inject({
    method: 'GET',
    url: `/api/studio/sessions/another-session/screenshots/${String(meta.assetId)}`,
  });
  assert.equal(crossSession.statusCode, 404);
  assert.equal(crossSession.json().error.code, 'NOT_FOUND');
  const missing = await app.inject({
    method: 'GET',
    url: '/api/studio/sessions/route-session/screenshots/00000000-0000-4000-8000-000000000000',
  });
  assert.equal(missing.statusCode, 404);

  // 3) 列表只包含本会话未过期资产。
  const list = await app.inject({ method: 'GET', url: '/api/studio/sessions/route-session/screenshots' });
  assert.equal(list.statusCode, 200);
  assert.equal(list.json().items.length, 1);
  assert.equal(list.json().items[0].assetId, meta.assetId);
  const otherList = await app.inject({ method: 'GET', url: '/api/studio/sessions/another-session/screenshots' });
  assert.equal(otherList.json().items.length, 0);

  // 4) 渲染进程原生截图上传（PNG Base64）→ desktop-native 资产。
  const native = await app.inject({
    method: 'POST',
    url: '/api/studio/sessions/route-session/screenshots/native',
    payload: {
      pngBase64: TINY_PNG_BASE64,
      sourceUrl: fixture.url,
      rect: { x: 700, y: 120, width: 520, height: 640 },
      capturedAt: '2026-12-24T00:00:00.000Z',
    },
  });
  assert.equal(native.statusCode, 201, native.body);
  const nativeMeta = native.json() as Record<string, unknown>;
  assert.equal(nativeMeta.channel, 'desktop-native');
  assert.equal(nativeMeta.width, 1);
  assert.equal(nativeMeta.height, 1);
  assert.deepEqual(nativeMeta.rect, { x: 700, y: 120, width: 520, height: 640 });
  const nativeImage = await app.inject({ method: 'GET', url: String(nativeMeta.url) });
  assert.equal(nativeImage.statusCode, 200);
  assert.deepEqual(nativeImage.rawPayload, TINY_PNG);
  assert.equal(nativeImage.headers['x-studio-channel'], 'desktop-native');

  // 5) 非法输入/非法 URL/非法 Base64 拒绝。
  const badUrl = await app.inject({
    method: 'POST',
    url: '/api/studio/sessions/route-session/screenshots/capture',
    payload: { url: 'file:///C:/Windows/win.ini' },
  });
  assert.equal(badUrl.statusCode, 400);
  assert.equal(badUrl.json().error.code, 'VALIDATION_ERROR');
  const badPng = await app.inject({
    method: 'POST',
    url: '/api/studio/sessions/route-session/screenshots/native',
    payload: { pngBase64: 'a'.repeat(16) },
  });
  assert.equal(badPng.statusCode, 400);
  assert.equal(badPng.json().error.code, 'VALIDATION_ERROR');
  const badSession = await app.inject({ method: 'GET', url: '/api/studio/sessions/%2E%2E%2Fother/screenshots' });
  assert.equal(badSession.statusCode, 400);

  // 6) DELETE 删除后可读性消失。
  const deleted = await app.inject({ method: 'DELETE', url: String(meta.url) });
  assert.equal(deleted.statusCode, 204);
  const gone = await app.inject({ method: 'GET', url: String(meta.url) });
  assert.equal(gone.statusCode, 404);
});

test('TAN-11267 写接口仍受全局鉴权保护（无 token 401）', async (t) => {
  const dir = tempDir(t);
  const app = buildApp({ env: appEnv(dir, { DAEX_ALLOW_NO_AUTH: '', AUTH_TOKEN: 'secret-token' }) });
  t.after(async () => {
    await app.close();
  });
  const res = await app.inject({
    method: 'POST',
    url: '/api/studio/sessions/protected/screenshots/native',
    payload: { pngBase64: TINY_PNG_BASE64 },
  });
  assert.equal(res.statusCode, 401);
  assert.equal(res.json().error.code, 'UNAUTHORIZED');
  const del = await app.inject({
    method: 'DELETE',
    url: '/api/studio/sessions/protected/screenshots/00000000-0000-4000-8000-000000000000',
  });
  assert.equal(del.statusCode, 401);
});
