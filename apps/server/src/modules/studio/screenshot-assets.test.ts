import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { AppError } from '../../http/errors.ts';
import { readStudioPngSize } from './png.ts';
import {
  normalizeStudioSessionId,
  StudioScreenshotAssetStore,
} from './screenshot-assets.ts';
import { TINY_PNG } from './screenshot-test-helpers.ts';

function tempDir(t: TestContext): string {
  const dir = mkdtempSync(join(tmpdir(), 'daex-studio-assets-'));
  t.after(() => {
    try {
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    } catch {
      // Windows 句柄延迟释放。
    }
  });
  return dir;
}

test('TAN-11267 PNG 尺寸解析：合法 PNG 通过，截断/伪造 PNG 拒绝', () => {
  assert.deepEqual(readStudioPngSize(TINY_PNG), { width: 1, height: 1 });
  assert.throws(() => readStudioPngSize(Buffer.alloc(4)), AppError);
  const bad = Buffer.from(TINY_PNG);
  bad[0] = 0;
  assert.throws(() => readStudioPngSize(bad), AppError);
  const noHeader = Buffer.from(TINY_PNG);
  noHeader.write('NOPE', 12, 'ascii');
  assert.throws(() => readStudioPngSize(noHeader), AppError);
});

test('TAN-11267 会话 ID 校验：拒绝路径穿越/空白/过长', () => {
  assert.equal(normalizeStudioSessionId('studio-session_1.abc:xyz'), 'studio-session_1.abc:xyz');
  for (const bad of ['', ' ', '../other', 'a/b', 'a\\b', ' session', 'session ', 'x'.repeat(129), 'a\u0000b']) {
    assert.throws(() => normalizeStudioSessionId(bad), AppError, `应拒绝 ${JSON.stringify(bad)}`);
  }
});

test('TAN-11267 临时资产：保存/读取/列表/删除且会话隔离', async (t) => {
  const dir = tempDir(t);
  const store = new StudioScreenshotAssetStore(dir, { ttlMs: 60_000 });
  t.after(() => store.stopSweeper());
  const meta = await store.save({
    sessionId: 'session-a',
    channel: 'desktop-native',
    png: TINY_PNG,
    sourceUrl: 'http://127.0.0.1:4173/preview',
    rect: { x: 0, y: 0, width: 1, height: 1 },
  });
  assert.equal(meta.mimeType, 'image/png');
  assert.equal(meta.width, 1);
  assert.equal(meta.height, 1);
  assert.equal(meta.byteLength, TINY_PNG.length);
  assert.equal(meta.sessionId, 'session-a');
  assert.equal(meta.channel, 'desktop-native');
  assert.ok(Date.parse(meta.expiresAt) > Date.parse(meta.capturedAt));
  assert.equal(meta.url, `/api/studio/sessions/session-a/screenshots/${meta.assetId}`);

  const entry = await store.lookup('session-a', meta.assetId);
  assert.ok(entry);
  assert.equal(entry.meta.assetId, meta.assetId);
  assert.deepEqual(await readFile(entry.file), TINY_PNG);
  assert.equal(await store.lookup('session-b', meta.assetId), null, '跨会话不能读取资产');
  assert.equal(await store.lookup('session-a', '../meta'), null);
  assert.equal((await store.list('session-a')).length, 1);
  assert.equal((await store.list('session-b')).length, 0);

  assert.equal(await store.remove('session-b', meta.assetId), false);
  assert.equal(await store.lookup('session-a', meta.assetId) !== null, true);
  assert.equal(await store.remove('session-a', meta.assetId), true);
  assert.equal(await store.lookup('session-a', meta.assetId), null);
});

test('TAN-11267 过期资产：lookup/list 立即失效，后台清理删除文件', async (t) => {
  const dir = tempDir(t);
  let now = Date.parse('2026-12-24T00:00:00.000Z');
  const store = new StudioScreenshotAssetStore(dir, { ttlMs: 1_000, sweepIntervalMs: 60_000, now: () => now });
  t.after(() => store.stopSweeper());
  const first = await store.save({ sessionId: 'session-a', channel: 'playwright-headless', png: TINY_PNG });
  const second = await store.save({ sessionId: 'session-b', channel: 'desktop-native', png: TINY_PNG });
  assert.equal((await store.list('session-a')).length, 1);
  assert.equal(store.root, dir);
  assert.equal(readdirSync(dir).length, 2);

  now += 2_000;
  assert.equal(await store.lookup('session-a', first.assetId), null);
  assert.deepEqual(await store.list('session-b'), []);
  const cleanup = await store.cleanupExpired(now);
  assert.equal(cleanup.removed, 0, 'lookup/list 已先清理这两个资产');
  for (const sessionDirName of readdirSync(dir)) {
    assert.deepEqual(readdirSync(join(dir, sessionDirName)), [], '过期后 PNG/元数据文件均已删除');
  }
  assert.equal(await store.lookup('session-b', second.assetId), null);
});

test('TAN-11267 非法输入：非 PNG / 过期时间非法 / TTL 越界 / 未知通道均拒绝', async (t) => {
  const dir = tempDir(t);
  const store = new StudioScreenshotAssetStore(dir, { ttlMs: 60_000 });
  t.after(() => store.stopSweeper());
  await assert.rejects(
    store.save({ sessionId: 'session-a', channel: 'desktop-native', png: Buffer.from('not png') }),
    AppError,
  );
  await assert.rejects(
    store.save({ sessionId: 'session-a', channel: 'nope' as never, png: TINY_PNG }),
    AppError,
  );
  await assert.rejects(
    store.save({ sessionId: 'session-a', channel: 'desktop-native', png: TINY_PNG, capturedAt: 'not-a-date' }),
    AppError,
  );
  await assert.rejects(
    store.save({ sessionId: 'session-a', channel: 'desktop-native', png: TINY_PNG, ttlMs: 10 }),
    AppError,
  );
});
