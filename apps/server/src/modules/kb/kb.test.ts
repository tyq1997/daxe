import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { buildApp } from '../../app.ts';
import { closeDatabase, openDatabase } from '../../db/client.ts';
import { migrateDatabase } from '../../db/migrate.ts';
import { chunkText } from './chunk.ts';
import { extractText } from './extract.ts';
import { collectFiles, ingestFiles, KbIndexQueue } from './ingest.ts';
import { segmentForFts, toMatchQuery } from './segment.ts';
import { KbStore } from './store.ts';
import { citationFor } from './routes.ts';

function tempDir(t: TestContext): string {
  const dir = mkdtempSync(join(tmpdir(), 'daex-kb-'));
  t.after(() => {
    try {
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    } catch {
      // Windows 句柄延迟
    }
  });
  return dir;
}

/**
 * 建库并返回 store/queue。
 *
 * Windows 上必须「先关库、再删目录」，否则 SQLite 仍持有文件句柄导致 rm EPERM。
 * node:test 的 after 钩子按注册顺序执行，所以这里先注册 close、后注册 rm。
 */
function setup(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'daex-kb-'));
  const handle = openDatabase(join(dir, 'kb.db'));
  t.after(() => closeDatabase(handle));
  t.after(() => {
    try {
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    } catch {
      // Windows 句柄延迟
    }
  });
  migrateDatabase(handle);
  const store = new KbStore(handle);
  const queue = new KbIndexQueue(handle, store);
  return { dir, handle, store, queue };
}

function writeDoc(dir: string, name: string, content: string): string {
  const path = join(dir, name);
  writeFileSync(path, content, 'utf8');
  return path;
}

test('CJK 切分：两字词也能命中（unicode61 原始行为会漏）', () => {
  assert.equal(segmentForFts('正文内容'), '正 文 内 容');
  assert.equal(segmentForFts('hello 世界'), 'hello 世 界');
  assert.equal(toMatchQuery('知识库 design'), '"知 识 库" AND "design"');
  assert.equal(toMatchQuery('   '), '');
});

test('分块：超长段落按窗口切且带 overlap，重复段落去重', () => {
  const long = 'a'.repeat(1000);
  const chunks = chunkText(`${long}\n\n重复段落\n\n重复段落`, { maxChars: 400, overlapChars: 50 });
  assert.ok(chunks.length >= 3, `应切出多块，实际 ${chunks.length}`);
  assert.ok(chunks.every((c) => c.charCount <= 400));
  const texts = chunks.map((c) => c.text);
  assert.equal(new Set(texts).size, texts.length, '重复段落应被去重');
});

test('100 文件摄取后标题与正文均可搜到（验收 1）', async (t) => {
  const { dir, handle, store, queue } = setup(t);
  const collectionId = store.ensureCollection('docs');

  const files: string[] = [];
  for (let i = 0; i < 100; i += 1) {
    // 每篇给一个唯一标题词 + 唯一正文词，避免相互干扰
    files.push(writeDoc(dir, `doc-${i}.md`, `# 标题${i}号\n\n正文里讲的是主题${i}的内容。`));
  }

  const summary = ingestFiles(handle, store, queue, collectionId, files);
  assert.equal(summary.scanned, 100);
  assert.equal(summary.enqueued, 100);
  await queue.drain();

  const stats = store.stats(collectionId);
  assert.equal(stats.indexed, 100);
  assert.equal(stats.documents, 100);

  const byTitle = store.search(collectionId, '标题42号');
  assert.ok(byTitle.length > 0, '按标题应能搜到');

  const byBody = store.search(collectionId, '主题42');
  assert.ok(byBody.length > 0, '按正文应能搜到');
  assert.equal(byBody[0]!.documentId, byTitle[0]!.documentId);
});

test('增量重建：只重索引内容变化的文件（验收 2）', async (t) => {
  const { dir, handle, store, queue } = setup(t);
  const collectionId = store.ensureCollection('incremental');

  const files = [
    writeDoc(dir, 'a.md', '# A\n\nAlpha 内容'),
    writeDoc(dir, 'b.md', '# B\n\nBeta 内容'),
    writeDoc(dir, 'c.md', '# C\n\nGamma 内容'),
  ];

  const first = ingestFiles(handle, store, queue, collectionId, files);
  assert.equal(first.enqueued, 3);
  await queue.drain();

  // 都不改：应当全部跳过
  const second = ingestFiles(handle, store, queue, collectionId, files);
  assert.equal(second.enqueued, 0);
  assert.equal(second.skippedUnchanged, 3);

  // 只改 b：只应入队 b
  writeFileSync(files[1]!, '# B\n\nBeta 内容已更新', 'utf8');
  const third = ingestFiles(handle, store, queue, collectionId, files);
  assert.equal(third.enqueued, 1);
  assert.equal(third.skippedUnchanged, 2);
  await queue.drain();

  assert.ok(store.search(collectionId, '已更新').length > 0, '更新后的内容应可搜到');
  assert.ok(store.search(collectionId, 'Alpha').length > 0, '未变文件仍应可搜到');
});

test('删除源文件后索引与分块一并清理（验收 3）', async (t) => {
  const { dir, handle, store, queue } = setup(t);
  const collectionId = store.ensureCollection('cleanup');
  const path = writeDoc(dir, 'gone.md', '# 将被删除\n\n这段内容删完就不该再被搜到 zeta');

  ingestFiles(handle, store, queue, collectionId, [path]);
  await queue.drain();
  assert.ok(store.search(collectionId, 'zeta').length > 0);

  const source = store.findByPath(collectionId, path);
  assert.ok(source, 'source 应存在');
  const result = store.deleteSource(source!.id);
  assert.equal(result.deletedDocuments, 1);

  assert.equal(store.search(collectionId, 'zeta').length, 0, '删除后不应再命中');
  assert.equal(store.stats(collectionId).documents, 0);
  assert.equal(store.stats(collectionId).chunks, 0);
  assert.equal(store.findByPath(collectionId, path), undefined);
});

test('不支持的类型标 unsupported，不当作失败刷告警', async (t) => {
  const { dir, handle, store, queue } = setup(t);
  const collectionId = store.ensureCollection('mixed');
  const bin = join(dir, 'image.bin');
  writeFileSync(bin, Buffer.from([0, 1, 2, 3]));

  const summary = ingestFiles(handle, store, queue, collectionId, [bin]);
  assert.equal(summary.unsupported, 1);
  assert.equal(summary.enqueued, 0);
  assert.equal(store.stats(collectionId).unsupported, 1);
  assert.equal(store.stats(collectionId).failed, 0);
});

test('HTTP：摄取 → 状态 → 搜索 → 删除', async (t) => {
  const { dir, handle } = setup(t);
  const corpus = join(dir, 'corpus');
  mkdirSync(corpus);
  writeDoc(corpus, 'note.md', '# 会议纪要\n\n讨论了知识库的检索方案 epsilon');
  writeDoc(corpus, 'readme.md', '# 说明\n\n这是第二篇文档 eta');

  const app = buildApp({
    env: { DAEX_ALLOW_NO_AUTH: '1', LOG_LEVEL: 'silent' },
    dbHandle: handle,
  });

  const ingest = await app.inject({
    method: 'POST',
    url: '/api/kb/ingest',
    payload: { collection: 'http-test', path: corpus },
  });
  assert.equal(ingest.statusCode, 200, ingest.body);
  assert.equal(ingest.json().scanned, 2);

  await app.inject({ method: 'POST', url: '/api/kb/drain' });

  const status = await app.inject({ method: 'GET', url: '/api/kb/status?collection=http-test' });
  assert.equal(status.statusCode, 200);
  assert.equal(status.json().indexed, 2);
  assert.equal(status.json().queue.done, 2);

  const search = await app.inject({ method: 'GET', url: '/api/kb/search?collection=http-test&q=epsilon' });
  assert.equal(search.statusCode, 200, search.body);
  assert.ok(search.json().total > 0);
  assert.match(search.json().hits[0].title, /会议纪要/);

  const sourceId = search.json().hits[0].documentId;
  assert.ok(sourceId);

  // 删除：先由 document 找 source
  const row = handle.sqlite
    .prepare('SELECT source_id FROM kb_documents WHERE id = ?')
    .get(sourceId) as { source_id: string };
  const del = await app.inject({ method: 'DELETE', url: `/api/kb/sources/${row.source_id}` });
  assert.equal(del.statusCode, 200);

  const after = await app.inject({ method: 'GET', url: '/api/kb/search?collection=http-test&q=epsilon' });
  assert.equal(after.json().total, 0);
});

test('collectFiles 跳过 node_modules 等目录', (t) => {
  const dir = tempDir(t);
  writeDoc(dir, 'keep.md', '# keep');
  mkdirSync(join(dir, 'node_modules'));
  writeDoc(join(dir, 'node_modules'), 'skip.md', '# skip');

  const { files } = collectFiles(dir);
  assert.equal(files.length, 1);
  assert.match(files[0]!, /keep\.md$/);
});
/** 最小合法 PDF（Helvetica + 一行 ASCII），带 xref 表；用于验证 pdf-parse 真的能抽出文本。 */
function buildPdf(text: string): Buffer {
  const objects: string[] = [
    '<</Type/Catalog/Pages 2 0 R>>',
    '<</Type/Pages/Kids[3 0 R]/Count 1>>',
    '<</Type/Page/Parent 2 0 R/MediaBox[0 0 300 200]/Contents 4 0 R/Resources<</Font<</F1 5 0 R>>>>>>',
    '',
    '<</Type/Font/Subtype/Type1/BaseFont/Helvetica>>',
  ];
  const stream = `BT /F1 16 Tf 20 100 Td (${text}) Tj ET`;
  objects[3] = `<</Length ${stream.length}>>stream\n${stream}\nendstream`;

  let out = '%PDF-1.4\n';
  const offsets: number[] = [];
  objects.forEach((body, i) => {
    offsets.push(out.length);
    out += `${i + 1} 0 obj\n${body}\nendobj\n`;
  });
  const xrefStart = out.length;
  out += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  for (const off of offsets) out += `${String(off).padStart(10, '0')} 00000 n \n`;
  out += `trailer\n<</Size ${objects.length + 1}/Root 1 0 R>>\nstartxref\n${xrefStart}\n%%EOF\n`;
  return Buffer.from(out, 'latin1');
}

/** 最小 DOCX（zip + document.xml），用于验证 mammoth 通路。 */
async function buildDocx(text: string): Promise<Buffer> {
  const JSZip = (await import('jszip')).default;
  const zip = new JSZip();
  zip.file(
    '[Content_Types].xml',
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
      '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">' +
      '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>' +
      '<Default Extension="xml" ContentType="application/xml"/>' +
      '<Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>' +
      '</Types>',
  );
  zip.file(
    '_rels/.rels',
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
      '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
      '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/>' +
      '</Relationships>',
  );
  zip.file(
    'word/document.xml',
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
      '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">' +
      `<w:body><w:p><w:r><w:t>${text}</w:t></w:r></w:p></w:body></w:document>`,
  );
  return zip.generateAsync({ type: 'nodebuffer' });
}

test('PDF：真实解析出文本并可被检索（原先只走 unsupported）', async (t) => {
  const { dir, handle, store, queue } = setup(t);
  const collectionId = store.ensureCollection('pdf');
  const path = join(dir, 'sample.pdf');
  writeFileSync(path, buildPdf('Hello PdfAlpha'));

  const extracted = await extractText(path);
  assert.equal(extracted.error, undefined, `PDF 解析失败：${extracted.error}`);
  assert.match(extracted.text, /PdfAlpha/);

  ingestFiles(handle, store, queue, collectionId, [path]);
  await queue.drain();
  const hits = store.search(collectionId, 'PdfAlpha');
  assert.ok(hits.length > 0, 'PDF 正文应可检索');
});

test('DOCX：真实解析出文本并可被检索', async (t) => {
  const { dir, handle, store, queue } = setup(t);
  const collectionId = store.ensureCollection('docx');
  const path = join(dir, 'sample.docx');
  writeFileSync(path, await buildDocx('Hello DocxBeta'));

  const extracted = await extractText(path);
  assert.equal(extracted.error, undefined, `DOCX 解析失败：${extracted.error}`);
  assert.match(extracted.text, /DocxBeta/);

  ingestFiles(handle, store, queue, collectionId, [path]);
  await queue.drain();
  assert.ok(store.search(collectionId, 'DocxBeta').length > 0, 'DOCX 正文应可检索');
});

test('全新库（不注入 handle）直接 ingest 不 500：懒打开时自己迁移', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'daex-kb-fresh-'));
  t.after(() => {
    try {
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    } catch {
      // Windows 句柄延迟
    }
  });

  const corpus = join(dir, 'fresh');
  mkdirSync(corpus);
  writeDoc(corpus, 'a.md', '# 新库\n\n这段内容用来验证懒迁移 theta');

  const app = buildApp({
    env: {
      DAEX_ALLOW_NO_AUTH: '1',
      LOG_LEVEL: 'silent',
      DAEX_DB_PATH: join(dir, 'fresh.db'),
    },
  });

  try {
    const res = await app.inject({
      method: 'POST',
      url: '/api/kb/ingest',
      payload: { collection: 'fresh', path: corpus },
    });
    assert.equal(res.statusCode, 200, res.body);

    await app.inject({ method: 'POST', url: '/api/kb/drain' });
    const search = await app.inject({
      method: 'GET',
      url: '/api/kb/search?collection=fresh&q=theta',
    });
    assert.equal(search.statusCode, 200, search.body);
    assert.ok(search.json().total > 0, '全新库也应能检索');
  } finally {
    await app.close();
  }
});

test('非法 body 返回 400 VALIDATION_ERROR（缺 collection / 缺 path / 空 body）', async (t) => {
  const { handle } = setup(t);
  const app = buildApp({
    env: { DAEX_ALLOW_NO_AUTH: '1', LOG_LEVEL: 'silent' },
    dbHandle: handle,
  });

  for (const payload of [{}, { collection: 'c' }, { path: '/tmp' }, { collection: '', path: '' }]) {
    const res = await app.inject({ method: 'POST', url: '/api/kb/ingest', payload });
    assert.equal(res.statusCode, 400, `payload=${JSON.stringify(payload)} 应返回 400，实际 ${res.statusCode}`);
    assert.equal(res.json().error.code, 'VALIDATION_ERROR');
  }

  // 合法但路径不存在：同样是 400，不是 500
  const missing = await app.inject({
    method: 'POST',
    url: '/api/kb/ingest',
    payload: { collection: 'c', path: join(tmpdir(), 'definitely-not-here-xyz') },
  });
  assert.equal(missing.statusCode, 400);
  assert.equal(missing.json().error.code, 'VALIDATION_ERROR');
});

test('K3 UI 接口：集合 CRUD、上传入队、源列表与失败重试', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'daex-kb-ui-'));
  const uploadDir = join(dir, 'uploads');
  const previous = process.env['DAEX_KB_UPLOAD_DIR'];
  process.env['DAEX_KB_UPLOAD_DIR'] = uploadDir;
  const handle = openDatabase(join(dir, 'daex.db'));
  migrateDatabase(handle);
  const app = buildApp({
    env: {
      AUTH_TOKEN: 'test-token',
      LOG_LEVEL: 'silent',
      DAEX_DB_PATH: join(dir, 'daex.db'),
      DAEX_KB_UPLOAD_DIR: uploadDir,
    },
    dbHandle: handle,
  });
  t.after(async () => {
    await app.close();
    closeDatabase(handle);
    if (previous === undefined) delete process.env['DAEX_KB_UPLOAD_DIR'];
    else process.env['DAEX_KB_UPLOAD_DIR'] = previous;
    try {
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    } catch {
      /* Windows 句柄未释放时忽略 */
    }
  });
  const headers = { 'x-daex-token': 'test-token' };

  // 新建集合（重复 409）
  const created = await app.inject({
    method: 'POST',
    url: '/api/kb/collections',
    headers: { ...headers, 'content-type': 'application/json' },
    payload: { name: 'UI 集合' },
  });
  assert.equal(created.statusCode, 200, created.body);
  const collectionId = (created.json() as { id: string }).id;
  const dup = await app.inject({
    method: 'POST',
    url: '/api/kb/collections',
    headers: { ...headers, 'content-type': 'application/json' },
    payload: { name: 'UI 集合' },
  });
  assert.equal(dup.statusCode, 409);

  // 上传（octet-stream + x-file-name）→ 入队
  const upload = await app.inject({
    method: 'POST',
    url: '/api/kb/upload?collection=UI%20%E9%9B%86%E5%90%88',
    headers: {
      ...headers,
      'content-type': 'application/octet-stream',
      'x-file-name': '手册.md',
    },
    payload: Buffer.from('# 手册\n\n回滚演练：先停流量再回滚版本。', 'utf8'),
  });
  assert.equal(upload.statusCode, 200, upload.body);
  assert.equal((upload.json() as { enqueued: number }).enqueued, 1);

  // 源列表：至少一条 pending/indexing/indexed
  const sources = await app.inject({ method: 'GET', url: '/api/kb/sources?collection=UI%20%E9%9B%86%E5%90%88', headers });
  assert.equal(sources.statusCode, 200, sources.body);
  const items = (sources.json() as { items: Array<{ id: string; status: string }> }).items;
  assert.equal(items.length, 1);

  // 模拟失败 → 重试接口把状态改回 pending 并入队
  handle.sqlite.prepare("UPDATE kb_sources SET status = 'failed', error = 'parse boom' WHERE id = ?").run(items[0]!.id);
  const retry = await app.inject({ method: 'POST', url: `/api/kb/sources/${items[0]!.id}/retry`, headers });
  assert.equal(retry.statusCode, 200, retry.body);
  assert.ok((retry.json() as { jobId: string }).jobId);

  // 集合列表带 stats；删除后不可见
  const list = await app.inject({ method: 'GET', url: '/api/kb/collections', headers });
  assert.equal((list.json() as { items: unknown[] }).items.length, 1);
  const removed = await app.inject({ method: 'DELETE', url: `/api/kb/collections/${collectionId}`, headers });
  assert.equal(removed.statusCode, 200, removed.body);
  const after = await app.inject({ method: 'GET', url: '/api/kb/collections', headers });
  assert.equal((after.json() as { items: unknown[] }).items.length, 0);
});

test('上传白名单与服务端 20MB 限制：绕过前端也会被拒（可读错误）', async (t) => {
  const { dir, handle } = setup(t);
  const app = buildApp({
    env: {
      AUTH_TOKEN: 'test-token',
      LOG_LEVEL: 'silent',
      DAEX_DB_PATH: join(dir, 'guard.db'),
      DAEX_KB_UPLOAD_DIR: join(dir, 'uploads'),
    },
    dbHandle: handle,
  });
  const headers = { 'x-daex-token': 'test-token' };
  t.after(() => void app.close());

  const created = await app.inject({
    method: 'POST',
    url: '/api/kb/collections',
    headers: { ...headers, 'content-type': 'application/json' },
    payload: { name: 'guard' },
  });
  assert.equal(created.statusCode, 200, created.body);

  // 不允许的扩展名 → 400（服务端校验，不依赖客户端）
  const exe = await app.inject({
    method: 'POST',
    url: '/api/kb/upload?collection=guard',
    headers: { ...headers, 'content-type': 'application/octet-stream', 'x-file-name': 'virus.exe' },
    payload: Buffer.from('MZ', 'utf8'),
  });
  assert.equal(exe.statusCode, 400, exe.body);
  assert.equal(exe.json().error.code, 'VALIDATION_ERROR');
  assert.match(exe.json().error.message, /不支持的文件类型/);

  // 空文件 → 400
  const empty = await app.inject({
    method: 'POST',
    url: '/api/kb/upload?collection=guard',
    headers: { ...headers, 'content-type': 'application/octet-stream', 'x-file-name': 'empty.md' },
    payload: Buffer.alloc(0),
  });
  assert.equal(empty.statusCode, 400, empty.body);

  // 超过 20MB → 400（用 20MB+1 字节的 md 触发）
  const big = await app.inject({
    method: 'POST',
    url: '/api/kb/upload?collection=guard',
    headers: { ...headers, 'content-type': 'application/octet-stream', 'x-file-name': 'big.md' },
    payload: Buffer.alloc(20 * 1024 * 1024 + 1, 0x61),
  });
  assert.equal(big.statusCode, 400, big.body);
  assert.match(big.json().error.message, /20MB/);
});

test('citationFor：换页符页码 + ordinal 兜底偏移', () => {
  const body = `${'甲'.repeat(900)}\f第二段：回滚演练。`;
  const chunk = '第二段：回滚演练。';
  assert.deepEqual(citationFor(body, chunk, 1), { charOffset: body.indexOf(chunk), page: 2 });
  assert.equal(citationFor(body, '不存在的文本', 2).charOffset, body.length);
  assert.deepEqual(citationFor('短文本', '短文本', 0), { charOffset: 0 });
});

test('POST /api/kb/search：K2 形状 + 引用（sourcePath/charOffset/page）', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'daex-kb-post-'));
  const handle = openDatabase(join(dir, 'daex.db'));
  const previousUploadDir = process.env['DAEX_KB_UPLOAD_DIR'];
  process.env['DAEX_KB_UPLOAD_DIR'] = join(dir, 'uploads');
  migrateDatabase(handle);
  const app = buildApp({
    env: { AUTH_TOKEN: 'test-token', LOG_LEVEL: 'silent' },
    dbHandle: handle,
  });
  t.after(() => {
    if (previousUploadDir === undefined) delete process.env['DAEX_KB_UPLOAD_DIR'];
    else process.env['DAEX_KB_UPLOAD_DIR'] = previousUploadDir;
  });
  t.after(async () => {
    await app.close();
    closeDatabase(handle);
    try {
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    } catch {
      /* Windows 句柄未释放时忽略 */
    }
  });
  const headers = { 'x-daex-token': 'test-token', 'content-type': 'application/json' };

  const docBody = '第一段：部署检查。\f第二段：回滚演练，先停流量。';
  const upload = await app.inject({
    method: 'POST',
    url: '/api/kb/upload?collection=POST%20%E6%A3%80%E7%B4%A2',
    headers: { 'x-daex-token': 'test-token', 'content-type': 'application/octet-stream', 'x-file-name': '运维手册.md' },
    payload: Buffer.from(docBody, 'utf8'),
  });
  assert.equal(upload.statusCode, 200, upload.body);
  await app.inject({ method: 'POST', url: '/api/kb/drain', headers: { 'x-daex-token': 'test-token' } });
  const collectionId = (upload.json() as { collectionId: string }).collectionId;
  const res = await app.inject({
    method: 'POST',
    url: '/api/kb/search',
    headers,
    payload: { collectionId, query: '回滚演练', topK: 5 },
  });
  assert.equal(res.statusCode, 200, res.body);
  const payload = res.json() as {
    mode: string;
    hits: Array<{ citation: { sourcePath: string; page?: number; charOffset: number } }>;
  };
  assert.equal(payload.mode, 'bm25');
  assert.ok(payload.hits[0], '必须命中');
  assert.match(payload.hits[0]!.citation.sourcePath, /运维手册\.md$/);
  // 短文档只有一个 chunk（起点 0）→ 页码 1、偏移 0；跨页 chunk 的页码由 citationFor 单测覆盖。
  assert.equal(payload.hits[0]!.citation.page, 1);
  assert.equal(payload.hits[0]!.citation.charOffset, 0);
});
