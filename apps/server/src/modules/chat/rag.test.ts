import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { closeDatabase, openDatabase, type DbHandle } from '../../db/client.ts';
import { migrateDatabase } from '../../db/migrate.ts';
import { buildRagContext, createSqlRagAcl, injectRagPrompt } from './rag.ts';

function tempHandle(t: TestContext): DbHandle {
  const dir = mkdtempSync(join(tmpdir(), 'daex-rag-'));
  const handle = openDatabase(join(dir, 'rag.db'));
  migrateDatabase(handle);
  t.after(() => {
    closeDatabase(handle);
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });
  return handle;
}

function seed(handle: DbHandle, collectionId: string, teamId: string, text: string): void {
  handle.sqlite.prepare("INSERT INTO kb_collections (id,name) VALUES (?,?)").run(collectionId, collectionId);
  handle.sqlite
    .prepare("INSERT INTO kb_sources (id,collection_id,path,kind,status) VALUES (?,?,?,?,'indexed')")
    .run(`src-${collectionId}`, collectionId, `/docs/${collectionId}.md`, 'text');
  handle.sqlite
    .prepare("INSERT INTO kb_documents (id,collection_id,source_id,title,body) VALUES (?,?,?,?,?)")
    .run(`doc-${collectionId}`, collectionId, `src-${collectionId}`, 'RAG 设计', text);
  handle.sqlite
    .prepare("INSERT INTO kb_chunks (id,document_id,ordinal,text) VALUES (?,?,0,?)")
    .run(`chunk-${collectionId}`, `doc-${collectionId}`, text);
  handle.sqlite.prepare("INSERT INTO kb_collection_acl (collection_id,team_id) VALUES (?,?)").run(collectionId, teamId);
}

test('RAG：只检索本团队 ACL 集合，返回文件引用并可注入 prompt', async (t) => {
  const handle = tempHandle(t);
  seed(handle, 'kb-a', 'team-a', 'Daex 知识库 向量检索 引用测试 alpha');
  seed(handle, 'kb-b', 'team-b', '另一个团队的秘密资料 beta');

  const result = await buildRagContext(handle, {
    teamId: 'team-a',
    query: '向量检索',
    acl: createSqlRagAcl(handle, 'team-a'),
  });
  assert.equal(result.references.length, 1);
  assert.equal(result.references[0]?.citation.sourcePath, '/docs/kb-a.md');
  assert.match(result.context, /参考资料/);
  assert.match(result.context, /\[1\]/);
  assert.doesNotMatch(result.context, /秘密资料/);
  assert.deepEqual(result.deniedCollectionIds, ['kb-b']);

  const other = await buildRagContext(handle, {
    teamId: 'team-b',
    query: '向量检索',
    acl: createSqlRagAcl(handle, 'team-b'),
  });
  assert.equal(other.references.length, 0, 'team-b 不能读 team-a 的集合');

  const system = injectRagPrompt('BASE', result);
  assert.match(system, /^BASE/);
  assert.match(system, /kb-a\.md/);
});

test('RAG：空查询/无 ACL 集合返回空结果，不抛错', async (t) => {
  const handle = tempHandle(t);
  const result = await buildRagContext(handle, {
    teamId: 'nobody',
    query: 'anything',
    acl: createSqlRagAcl(handle, 'nobody'),
  });
  assert.equal(result.context, '');
  assert.deepEqual(result.references, []);
  assert.equal(injectRagPrompt('BASE', result), 'BASE');
});
