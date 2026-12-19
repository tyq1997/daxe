import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { brotliDecompressSync, gunzipSync } from 'node:zlib';
import { buildApp } from '../app.ts';

const AUTH = 'static-token';
const LARGE_CHUNK = 'chunks/LargePanel-BQ7ZK3M3.js';
const HASHED_CSS = 'chunks/theme-BX3K9zQ1.css';
const LARGE_CHUNK_SOURCE =
  Array.from(
    { length: 400 },
    (_, i) => `export const item${i} = 'daxe-static-compression-payload-${'x'.repeat(24)}-${i}';`,
  ).join('\n') + '\n';
const HASHED_CSS_SOURCE = '.panel { color: #112233; background: #f7f8fa; }\n'.repeat(80);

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
  writeFileSync(join(dir, 'main.js'), 'console.log("entry");\n', 'utf8');
  writeFileSync(
    join(dir, 'chunks/UnifiedWorkbench-VSIJ7M4P.js'),
    'export const lazy = true;\n',
    'utf8',
  );
  writeFileSync(join(dir, 'chunks/Panel-ABCDEFGH.js'), 'export const base32 = true;\n', 'utf8');
  writeFileSync(join(dir, 'chunks/my-component.js'), 'export const component = true;\n', 'utf8');
  writeFileSync(join(dir, 'chunks/shared.js'), 'export const shared = true;\n', 'utf8');
  writeFileSync(join(dir, LARGE_CHUNK), LARGE_CHUNK_SOURCE, 'utf8');
  writeFileSync(join(dir, HASHED_CSS), HASHED_CSS_SOURCE, 'utf8');
  writeFileSync(join(dir, 'data.json'), JSON.stringify({ items: 'daxe'.repeat(100) }), 'utf8');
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
  const base32Chunk = await app.inject({ method: 'GET', url: '/chunks/Panel-ABCDEFGH.js' });
  assert.equal(base32Chunk.headers['cache-control'], 'public, max-age=31536000, immutable');
  const namedChunk = await app.inject({ method: 'GET', url: '/chunks/my-component.js' });
  assert.equal(namedChunk.headers['cache-control'], 'no-cache');

  const missingChunk = await app.inject({
    method: 'GET',
    url: '/chunks/missing-VSIJ7M4P.js',
    headers: { accept: 'text/html' },
  });
  assert.equal(
    missingChunk.statusCode,
    404,
    '缺失的 JS 分片必须 404，不能被 SPA 回退成 index.html',
  );
});

test('静态托管：哈希分片带 long immutable 缓存并支持 gzip 压缩（解压后内容一致）', async (t) => {
  const dir = webDir(t);
  const app = appWithWeb(dir);
  t.after(async () => app.close());
  const source = readFileSync(join(dir, LARGE_CHUNK));

  const res = await app.inject({
    method: 'GET',
    url: `/${LARGE_CHUNK}`,
    headers: { 'accept-encoding': 'gzip' },
  });
  assert.equal(res.statusCode, 200);
  assert.equal(res.headers['cache-control'], 'public, max-age=31536000, immutable');
  assert.equal(res.headers['content-encoding'], 'gzip');
  assert.match(String(res.headers['vary']), /accept-encoding/i);
  assert.equal(Number(res.headers['content-length']), res.rawPayload.length);
  assert.equal(gunzipSync(res.rawPayload).toString('utf8'), source.toString('utf8'));
  assert.ok(res.rawPayload.length < source.length * 0.5, 'gzip 后体积应显著小于原文');

  // 同一文件再次请求复用已缓存的压缩结果，且响应完全一致。
  const again = await app.inject({
    method: 'GET',
    url: `/${LARGE_CHUNK}`,
    headers: { 'accept-encoding': 'gzip' },
  });
  assert.equal(again.headers['content-encoding'], 'gzip');
  assert.deepEqual(again.rawPayload, res.rawPayload);

  // 不带 Accept-Encoding 时返回原始字节，同时保留 Vary 供共享缓存区分。
  const identity = await app.inject({ method: 'GET', url: `/${LARGE_CHUNK}` });
  assert.equal(identity.headers['content-encoding'], undefined);
  assert.match(String(identity.headers['vary']), /accept-encoding/i);
  assert.equal(identity.rawPayload.length, source.length);
});

test('静态托管：brotli 优先协商、q 值降级与缓存失效', async (t) => {
  const dir = webDir(t);
  const app = appWithWeb(dir);
  t.after(async () => app.close());

  const br = await app.inject({
    method: 'GET',
    url: `/${HASHED_CSS}`,
    headers: { 'accept-encoding': 'gzip, deflate, br' },
  });
  assert.equal(br.statusCode, 200);
  assert.equal(br.headers['content-encoding'], 'br');
  assert.equal(br.headers['cache-control'], 'public, max-age=31536000, immutable');
  assert.equal(brotliDecompressSync(br.rawPayload).toString('utf8'), HASHED_CSS_SOURCE);
  assert.ok(br.rawPayload.length < HASHED_CSS_SOURCE.length * 0.5, 'brotli 后体积应显著小于原文');

  const gzipPreferred = await app.inject({
    method: 'GET',
    url: `/${HASHED_CSS}`,
    headers: { 'accept-encoding': 'br;q=0.2, gzip;q=0.9' },
  });
  assert.equal(gzipPreferred.headers['content-encoding'], 'gzip');
  assert.equal(gunzipSync(gzipPreferred.rawPayload).toString('utf8'), HASHED_CSS_SOURCE);

  const rejected = await app.inject({
    method: 'GET',
    url: `/${HASHED_CSS}`,
    headers: { 'accept-encoding': 'gzip;q=0, br;q=0' },
  });
  assert.equal(rejected.headers['content-encoding'], undefined);
  assert.equal(rejected.rawPayload.toString('utf8'), HASHED_CSS_SOURCE);

  // HTML/JSON 同样压缩，且 index.html 压缩后仍保持 no-cache。
  const index = await app.inject({
    method: 'GET',
    url: '/',
    headers: { accept: 'text/html', 'accept-encoding': 'gzip' },
  });
  assert.equal(index.headers['cache-control'], 'no-cache');
  assert.equal(index.headers['content-encoding'], 'gzip');
  assert.match(gunzipSync(index.rawPayload).toString('utf8'), /<div id="app">/);

  const json = await app.inject({
    method: 'GET',
    url: '/data.json',
    headers: { 'accept-encoding': 'br' },
  });
  assert.equal(json.headers['content-encoding'], 'br');
  assert.match(String(json.headers['content-type']), /application\/json/);
  assert.equal(
    brotliDecompressSync(json.rawPayload).toString('utf8'),
    JSON.stringify({ items: 'daxe'.repeat(100) }),
  );

  // 入口 main.js 无 hash，必须保持 no-cache（即便被压缩）。
  const entry = await app.inject({
    method: 'GET',
    url: '/main.js',
    headers: { 'accept-encoding': 'gzip' },
  });
  assert.equal(entry.statusCode, 200);
  assert.equal(entry.headers['cache-control'], 'no-cache');
  assert.equal(gunzipSync(entry.rawPayload).toString('utf8'), 'console.log("entry");\n');

  // 文件更新后缓存按 mtime/size 失效，不能继续返回旧压缩内容。
  const updated = 'export const lazy = "updated";\n'.repeat(40);
  const chunkPath = join(dir, LARGE_CHUNK);
  writeFileSync(chunkPath, updated, 'utf8');
  const future = new Date(Date.now() + 5_000);
  utimesSync(chunkPath, future, future);
  const refreshed = await app.inject({
    method: 'GET',
    url: `/${LARGE_CHUNK}`,
    headers: { 'accept-encoding': 'gzip' },
  });
  assert.equal(refreshed.headers['content-encoding'], 'gzip');
  assert.equal(gunzipSync(refreshed.rawPayload).toString('utf8'), updated);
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
