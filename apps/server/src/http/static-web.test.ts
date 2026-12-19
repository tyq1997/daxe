import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { buildApp } from '../app.ts';

const AUTH = 'static-token';

function webDir(t: TestContext): string {
  const dir = mkdtempSync(join(tmpdir(), 'daex-web-'));
  t.after(() => {
    try {
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    } catch {
      // 忽略清理失败
    }
  });
  writeFileSync(
    join(dir, 'index.html'),
    '<!doctype html><html><body><div id="app">daex</div></body></html>',
    'utf8',
  );
  mkdirSync(join(dir, 'assets'), { recursive: true });
  mkdirSync(join(dir, 'chunks'), { recursive: true });
  writeFileSync(join(dir, 'assets/app-abcdef12.js'), 'console.log("versioned");', 'utf8');
  writeFileSync(join(dir, 'assets/app.js'), 'console.log("daex");\n', 'utf8');
  writeFileSync(join(dir, 'chunks/UnifiedWorkbench-VSIJ7M4P.js'), 'export const lazy = true;\n', 'utf8');
  writeFileSync(join(dir, 'chunks/shared.js'), 'export const shared = true;\n', 'utf8');
  return dir;
}

function appWithWeb(webRoot: string) {
  return buildApp({
    env: {
      AUTH_TOKEN: AUTH,
      LOG_LEVEL: 'silent',
      DAEX_WEB_DIST: webRoot,
      DAEX_DB_PATH: join(webRoot, 'daex.db'),
    },
  });
}

test('静态托管：GET / 返回 index.html，assets 带正确 MIME 与长缓存', async (t) => {
  const app = appWithWeb(webDir(t));
  t.after(async () => app.close());

  const index = await app.inject({ method: 'GET', url: '/', headers: { accept: 'text/html' } });
  assert.equal(index.statusCode, 200);
  assert.match(String(index.headers['content-type']), /text\/html/);
  assert.match(index.body, /<div id="app">/);
  assert.equal(index.headers['cache-control'], 'no-cache');

  const asset = await app.inject({ method: 'GET', url: '/assets/app.js' });
  assert.equal(asset.statusCode, 200);
  assert.match(String(asset.headers['content-type']), /javascript/);
  assert.equal(asset.headers['cache-control'], 'no-cache');
  const versioned = await app.inject({ method: 'GET', url: '/assets/app-abcdef12.js' });
  assert.equal(versioned.statusCode, 200);
  assert.match(String(versioned.headers['cache-control']), /immutable/);

  // TAN-11218：esbuild 的动态分片位于 chunks/*.js；带 hash 的可长缓存，未带 hash 的不能长缓存。
  const chunk = await app.inject({ method: 'GET', url: '/chunks/UnifiedWorkbench-VSIJ7M4P.js' });
  assert.equal(chunk.statusCode, 200);
  assert.match(String(chunk.headers['content-type']), /javascript/);
  assert.match(String(chunk.headers['cache-control']), /immutable/);
  const unhashedChunk = await app.inject({ method: 'GET', url: '/chunks/shared.js' });
  assert.equal(unhashedChunk.statusCode, 200);
  assert.equal(unhashedChunk.headers['cache-control'], 'no-cache');

  const missingChunk = await app.inject({
    method: 'GET',
    url: '/chunks/missing-VSIJ7M4P.js',
    headers: { accept: 'text/html' },
  });
  assert.equal(missingChunk.statusCode, 404, '缺失的 JS 分片必须 404，不能被 SPA 回退成 index.html');
});

test('静态托管：SPA 深链回退 index.html，但 /api 不被吞', async (t) => {
  const app = appWithWeb(webDir(t));
  t.after(async () => app.close());

  const deepLink = await app.inject({
    method: 'GET',
    url: '/issue/DCL-1',
    headers: { accept: 'text/html' },
  });
  assert.equal(deepLink.statusCode, 200);
  assert.match(deepLink.body, /<div id="app">/);

  const api = await app.inject({
    method: 'GET',
    url: '/api/not-found',
    headers: { accept: 'text/html' },
  });
  assert.equal(api.statusCode, 404);
  assert.doesNotMatch(api.body, /<div id="app">/);
});

test('静态托管：页面同源调用 /api/issues 返回 200（桌面壳的核心前提）', async (t) => {
  const app = appWithWeb(webDir(t));
  t.after(async () => app.close());

  const issues = await app.inject({
    method: 'GET',
    url: '/api/issues',
    headers: { 'x-daex-token': AUTH, accept: 'application/json' },
  });
  assert.equal(issues.statusCode, 200, issues.body);
  assert.ok(Array.isArray((issues.json() as { items?: unknown[] }).items));
});

test('静态托管：目录穿越被拒绝', async (t) => {
  const dir = webDir(t);
  writeFileSync(join(dir, '..', 'secret.txt'), 'top-secret', 'utf8');
  const app = appWithWeb(dir);
  t.after(async () => app.close());

  const traversal = await app.inject({ method: 'GET', url: '/%2e%2e/secret.txt' });
  assert.ok([403, 404].includes(traversal.statusCode), `应拒绝越界：${traversal.statusCode}`);
  assert.doesNotMatch(traversal.body, /top-secret/);

  // 未配置 DAEX_WEB_DIST 时不注册静态路由（纯 API 场景不受影响）
  const apiOnly = buildApp({ env: { AUTH_TOKEN: AUTH, LOG_LEVEL: 'silent' } });
  t.after(async () => apiOnly.close());
  const root = await apiOnly.inject({ method: 'GET', url: '/' });
  assert.equal(root.statusCode, 404);
});
