import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { Readable } from 'node:stream';
import { buildApp } from '../../app.ts';
import { closeDatabase, openDatabase } from '../../db/client.ts';
import { migrateDatabase } from '../../db/migrate.ts';
import { seedDatabase } from '../../scripts/seed.ts';
import {
  AttachmentError,
  AttachmentStore,
  MAX_ATTACHMENT_BYTES,
  validateAttachmentName,
  validateAttachmentSize,
} from './attachments.ts';

const AUTH = 'test-token';

function tempDir(t: TestContext): string {
  const dir = mkdtempSync(join(tmpdir(), 'daex-attach-'));
  t.after(() => {
    try {
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    } catch {
      // Windows 句柄延迟
    }
  });
  return dir;
}

test('白名单：允许图片/PDF/文本/zip，拒绝 exe 与无扩展名', () => {
  assert.equal(validateAttachmentName('shot.PNG', 'image/png'), '.png');
  assert.equal(validateAttachmentName('doc.pdf', 'application/pdf'), '.pdf');
  assert.equal(validateAttachmentName('notes.md', 'text/markdown'), '.md');
  assert.throws(() => validateAttachmentName('evil.exe', 'application/octet-stream'), AttachmentError);
  assert.throws(() => validateAttachmentName('noext'), /不支持的文件类型/);
  assert.throws(() => validateAttachmentName('../etc/passwd'), /文件名不合法/);
  assert.throws(() => validateAttachmentName('a.png', 'text/html'), /类型不匹配/);
});

test('大小：20MB 上限，0 与超限都拒绝', () => {
  assert.doesNotThrow(() => validateAttachmentSize(1024));
  assert.throws(() => validateAttachmentSize(0), /空文件/);
  assert.throws(() => validateAttachmentSize(MAX_ATTACHMENT_BYTES + 1), /20 MB/);
});

test('AttachmentStore：写入/列表/删除，落盘名不含原文件名', async (t) => {
  const root = tempDir(t);
  const store = new AttachmentStore(root);
  const meta = await store.save('issue-1', '截图.png', 'image/png', Readable.from([Buffer.from('png-bytes')]));
  assert.equal(meta.name, '截图.png');
  assert.equal(meta.size, 9);

  const list = await store.list('issue-1');
  assert.equal(list.length, 1);
  assert.equal(list[0]?.ext, '.png');
  assert.equal(list[0]?.name, '截图.png', '列表必须返回原始文件名（不是 UUID 落盘名）');
  assert.equal(list[0]?.mime, 'image/png');

  await store.remove('issue-1', meta.id);
  assert.deepEqual(await store.list('issue-1'), []);
});

test('AttachmentStore：超过 20MB 的流被截断并抛 TOO_LARGE，不落盘', async (t) => {
  const root = tempDir(t);
  const store = new AttachmentStore(root);
  const big = Buffer.alloc(1024 * 1024);
  const chunks = Array.from({ length: 21 }, () => Readable.from([big]));
  async function* stream(): AsyncGenerator<Buffer> {
    for (const chunk of chunks) {
      for await (const piece of chunk) yield piece as Buffer;
    }
  }
  await assert.rejects(
    () => store.save('issue-1', 'big.png', 'image/png', Readable.from(stream())),
    /20 MB/,
  );
  assert.deepEqual(await store.list('issue-1'), []);
});

test('路由：非法类型 415 / 超限 413 / 正常上传 201（含可读提示）', async (t) => {
  const path = join(tempDir(t), 'daex.db');
  const handle = openDatabase(path);
  migrateDatabase(handle);
  seedDatabase(handle);
  closeDatabase(handle);

  const attachmentsDir = join(tempDir(t), 'attachments');
  const app = buildApp({
    env: {
      AUTH_TOKEN: AUTH,
      LOG_LEVEL: 'silent',
      DAEX_DB_PATH: path,
      DAEX_ATTACHMENTS_DIR: attachmentsDir,
    },
  });
  t.after(async () => {
    await app.close();
  });

  const issueId = 'issue-1';

  const bad = await app.inject({
    method: 'POST',
    url: `/api/issues/${issueId}/attachments`,
    headers: { 'x-daex-token': AUTH, 'x-file-name': 'evil.exe', 'content-type': 'application/octet-stream' },
    payload: Buffer.from('MZ'),
  });
  assert.equal(bad.statusCode, 415);
  assert.match(bad.body, /不支持的文件类型/);

  const bigFile = join(tempDir(t), 'big.png');
  writeFileSync(bigFile, Buffer.alloc(MAX_ATTACHMENT_BYTES + 10));
  const big = await app.inject({
    method: 'POST',
    url: `/api/issues/${issueId}/attachments`,
    headers: {
      'x-daex-token': AUTH,
      'x-file-name': 'big.png',
      'x-file-mime': 'image/png',
      'content-type': 'application/octet-stream',
    },
    payload: Buffer.alloc(MAX_ATTACHMENT_BYTES + 10),
  });
  assert.equal(big.statusCode, 413);
  // 复用全局 octet-stream parser 时错误文案为「20MB」，这里两者都接受（均为可读提示）。
  assert.match(big.body, /20 ?MB/);

  const ok = await app.inject({
    method: 'POST',
    url: `/api/issues/${issueId}/attachments`,
    headers: {
      'x-daex-token': AUTH,
      'x-file-name': '笔记.md',
      'x-file-mime': 'text/markdown',
      'content-type': 'application/octet-stream',
    },
    payload: Buffer.from('# 标题'),
  });
  assert.equal(ok.statusCode, 201, ok.body);
  const meta = ok.json() as { id: string; name: string; size: number };
  assert.equal(meta.name, '笔记.md');
  assert.equal(meta.size, 8, 'UTF-8 字节数：# + 空格 + 2 个汉字');

  const listed = await app.inject({
    method: 'GET',
    url: `/api/issues/${issueId}/attachments`,
    headers: { 'x-daex-token': AUTH },
  });
  assert.equal(listed.statusCode, 200);
  const listedItems = (listed.json() as { items: Array<{ id: string; name: string }> }).items;
  assert.equal(listedItems.length, 1);
  assert.equal(listedItems[0]?.name, '笔记.md', '刷新后仍显示原始文件名');

  const download = await app.inject({
    method: 'GET',
    url: `/api/issues/${issueId}/attachments/${meta.id}`,
    headers: { 'x-daex-token': AUTH },
  });
  assert.equal(download.statusCode, 200);
  assert.equal(download.body, '# 标题');
  assert.match(String(download.headers['content-disposition']), /filename\*=UTF-8''%E7%AC%94%E8%AE%B0\.md/);

  const removed = await app.inject({
    method: 'DELETE',
    url: `/api/issues/${issueId}/attachments/${meta.id}`,
    headers: { 'x-daex-token': AUTH },
  });
  assert.equal(removed.statusCode, 204);
});
