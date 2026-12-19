import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { buildApp } from '../../app.ts';
import { closeDatabase, openDatabase } from '../../db/client.ts';
import { migrateDatabase } from '../../db/migrate.ts';
import { ProjectServiceError } from './errors.ts';
import {
  createChecklistItem,
  createResource,
  deleteResource,
  listChecklistItems,
  listKbDocumentOptions,
  listResources,
  reorderChecklistItems,
  reorderResources,
  updateChecklistItem,
} from './assets.ts';

/**
 * TAN-11017 验收：清单项与正式事项分离、勾选/重排/资源添加刷新一致、
 * 移除链接保留源文档、空态、invalid URL、并发冲突、权限。
 */
function seedDb(dbPath: string): void {
  const handle = openDatabase(dbPath);
  migrateDatabase(handle);
  const db = handle.sqlite;
  db.prepare("INSERT INTO teams (id, name, key) VALUES ('ta', 'Team A', 'TA')").run();
  db.prepare(
    "INSERT INTO projects (id, name, slug, state, version, team_id) VALUES ('p1', 'P1', 'p1', 'in_progress', 1, 'ta')",
  ).run();
  db.prepare(
    "INSERT INTO project_teams (project_id, team_id, is_primary) VALUES ('p1', 'ta', 1)",
  ).run();
  const at = new Date().toISOString();
  const user = db.prepare(
    'INSERT INTO users (id, email, name, password_hash, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)',
  );
  user.run('editor', 'editor@example.com', '协作者', 'hash', at, at);
  user.run('viewer-user', 'viewer@example.com', '只读用户', 'hash', at, at);
  const membership = db.prepare(
    'INSERT INTO memberships (team_id, user_id, role, created_at, updated_at) VALUES (?, ?, ?, ?, ?)',
  );
  membership.run('ta', 'editor', 'member', at, at);
  membership.run('ta', 'viewer-user', 'viewer', at, at);
  // Daxe 知识库已有文档（用于验证「关联」而不是「拷贝」）。
  db.prepare("INSERT INTO kb_collections (id, name) VALUES ('c1', '默认集合')").run();
  db.prepare("INSERT INTO kb_collection_acl (collection_id, team_id) VALUES ('c1', 'ta')").run();
  db.prepare(
    "INSERT INTO kb_sources (id, collection_id, path, kind, status) VALUES ('s1', 'c1', 'docs/guide.md', 'md', 'indexed')",
  ).run();
  db.prepare(
    "INSERT INTO kb_documents (id, collection_id, source_id, title, body) VALUES ('d1', 'c1', 's1', '接入指南', '正文')",
  ).run();
  closeDatabase(handle);
}

function tmpDb(): string {
  return join(mkdtempSync(join(tmpdir(), 'daex-project-assets-')), 'assets.db');
}

function expectError(code: string, run: () => unknown): ProjectServiceError {
  try {
    run();
  } catch (error) {
    assert.ok(error instanceof ProjectServiceError, '应抛出 ProjectServiceError');
    assert.equal(error.code, code);
    return error;
  }
  assert.fail(`期望抛出 ${code}`);
}

test('TAN-11017 数据层：空态、勾选、重排、并发冲突与重开数据库后一致', () => {
  const dbPath = tmpDb();
  seedDb(dbPath);
  let handle = openDatabase(dbPath);
  assert.deepEqual(listChecklistItems(handle.sqlite, 'p1'), [], '初始为空态');

  const first = createChecklistItem(handle.sqlite, 'p1', { title: '补齐接口' }, 'editor');
  const second = createChecklistItem(handle.sqlite, 'p1', { title: '写验收用例' }, 'editor');
  const third = createChecklistItem(handle.sqlite, 'p1', { title: '更新文档' }, 'editor');
  assert.deepEqual([first.position, second.position, third.position], [0, 1, 2]);

  const checked = updateChecklistItem(handle.sqlite, 'p1', first.id, {
    version: first.version,
    isDone: true,
  });
  assert.equal(checked.isDone, true);
  assert.equal(checked.version, 2);

  const stale = expectError('CONFLICT', () =>
    updateChecklistItem(handle.sqlite, 'p1', first.id, {
      version: first.version,
      title: '过期写入',
    }),
  );
  assert.deepEqual((stale.details as { currentVersion: number }).currentVersion, 2);

  const reordered = reorderChecklistItems(handle.sqlite, 'p1', {
    items: [
      { id: third.id, version: third.version },
      { id: first.id, version: checked.version },
      { id: second.id, version: second.version },
    ],
  });
  assert.deepEqual(
    reordered.map((item) => item.title),
    ['更新文档', '补齐接口', '写验收用例'],
  );
  assert.equal(reordered[1]?.isDone, true, '重排不丢失勾选状态');
  assert.ok(
    reordered.every((item) => item.version >= 2),
    '重排整体提升版本',
  );

  const staleOrder = expectError('CONFLICT', () =>
    reorderChecklistItems(handle.sqlite, 'p1', {
      items: [
        { id: third.id, version: 1 },
        { id: first.id, version: 1 },
        { id: second.id, version: 1 },
      ],
    }),
  );
  assert.ok(Array.isArray((staleOrder.details as { currentItems: unknown[] }).currentItems));

  // 模拟刷新/进程重启：重新打开数据库后顺序与勾选状态不变。
  closeDatabase(handle);
  handle = openDatabase(dbPath);
  const afterReload = listChecklistItems(handle.sqlite, 'p1');
  assert.deepEqual(
    afterReload.map((item) => item.title),
    ['更新文档', '补齐接口', '写验收用例'],
  );
  assert.equal(afterReload[1]?.isDone, true);
  // 清单项绝不进入正式事项表。
  assert.equal(
    (
      handle.sqlite.prepare("SELECT COUNT(*) AS n FROM issues WHERE title = '补齐接口'").get() as {
        n: number;
      }
    ).n,
    0,
  );
  closeDatabase(handle);
});

test('TAN-11017 数据层：invalid URL、知识库关联来源/状态、移除保留源文档', () => {
  const dbPath = tmpDb();
  seedDb(dbPath);
  const handle = openDatabase(dbPath);
  const db = handle.sqlite;

  assert.deepEqual(listResources(db, 'p1'), [], '初始资源为空态');
  assert.equal(listKbDocumentOptions(db, 'ta').length, 1, '知识库已有文档可被列出');
  assert.equal(listKbDocumentOptions(db, 'tb').length, 0, '无权团队看不到其它集合的文档');

  for (const bad of ['not-a-url', 'javascript:alert(1)', 'ftp://example.com/a', 'http://']) {
    const code = expectError('VALIDATION', () =>
      createResource(db, 'p1', { kind: 'external_link', url: bad }, 'editor'),
    );
    assert.match(code.message, /外部链接/);
  }

  const external = createResource(
    db,
    'p1',
    { kind: 'external_link', url: 'https://example.com/spec', title: '规格说明' },
    'editor',
  );
  assert.equal(external.source, 'external');
  assert.equal(external.linkStatus, 'linked');
  assert.equal(external.kbDocumentId, null);

  const linked = createResource(db, 'p1', { kind: 'kb_document', kbDocumentId: 'd1' }, 'editor');
  assert.equal(linked.title, '接入指南');
  assert.equal(linked.source, 'kb');
  assert.equal(linked.sourcePath, 'docs/guide.md');
  assert.equal(linked.linkStatus, 'linked');
  assert.equal(linked.url, null);
  expectError('NOT_FOUND', () =>
    createResource(db, 'p1', { kind: 'kb_document', kbDocumentId: 'missing' }, 'editor'),
  );

  const before = (db.prepare('SELECT COUNT(*) AS n FROM kb_documents').get() as { n: number }).n;
  deleteResource(db, 'p1', linked.id, linked.version);
  assert.equal(
    (db.prepare('SELECT COUNT(*) AS n FROM kb_documents').get() as { n: number }).n,
    before,
    '移除链接保留源文档',
  );
  assert.equal(
    (db.prepare('SELECT COUNT(*) AS n FROM kb_sources').get() as { n: number }).n,
    1,
    '源文件也保留',
  );
  assert.equal(listResources(db, 'p1').length, 1, '只删除项目侧关联行');

  // 源文档被知识库删除后，状态降级为失效而不是把资源一并抹掉。
  const orphan = createResource(db, 'p1', { kind: 'kb_document', kbDocumentId: 'd1' }, 'editor');
  db.prepare("DELETE FROM kb_documents WHERE id = 'd1'").run();
  assert.equal(
    listResources(db, 'p1').find((item) => item.id === orphan.id)?.linkStatus,
    'source_missing',
  );

  const reordered = reorderResources(db, 'p1', {
    items: [
      { id: orphan.id, version: orphan.version },
      { id: external.id, version: external.version },
    ],
  });
  assert.equal(reordered[0]?.id, orphan.id);
  closeDatabase(handle);
});

test('TAN-11017 HTTP：协作者勾选/重排/添加资源刷新一致，viewer 只读，冲突 409', async (t) => {
  const dbPath = tmpDb();
  seedDb(dbPath);
  const app = buildApp({
    env: {
      AUTH_TOKEN: 'dev-token',
      LOG_LEVEL: 'silent',
      DAEX_DB_PATH: dbPath,
      DAEX_RATE_LIMIT: 'off',
    },
    projects: {
      authorize: (request) => {
        const id = request.headers['x-daex-actor-id'];
        if (typeof id !== 'string' || !id) return null;
        return { actorId: id, teamId: 'ta', teamIds: ['ta'], admin: false };
      },
    },
  });
  t.after(async () => {
    await app.close();
  });
  const headers = (actorId: string): Record<string, string> => ({
    'x-daex-token': 'dev-token',
    'x-daex-actor-id': actorId,
  });

  const emptyList = await app.inject({
    method: 'GET',
    url: '/api/projects/p1/checklist',
    headers: headers('viewer-user'),
  });
  assert.equal(emptyList.statusCode, 200, emptyList.body);
  assert.deepEqual((emptyList.json() as { items: unknown[] }).items, [], '初始空态');
  assert.equal((emptyList.json() as { canWrite: boolean }).canWrite, false, 'viewer 只读');

  const denied = await app.inject({
    method: 'POST',
    url: '/api/projects/p1/checklist',
    headers: headers('viewer-user'),
    payload: { title: '只读用户不应写入' },
  });
  assert.equal(denied.statusCode, 403, denied.body);
  assert.equal((denied.json() as { error: { code: string } }).error.code, 'FORBIDDEN');

  const created = await app.inject({
    method: 'POST',
    url: '/api/projects/p1/checklist',
    headers: headers('editor'),
    payload: { title: '协作者添加的待办' },
  });
  assert.equal(created.statusCode, 201, created.body);
  const item = created.json() as { id: string; version: number; isDone: boolean };
  assert.equal(item.isDone, false);

  const toggled = await app.inject({
    method: 'PATCH',
    url: `/api/projects/p1/checklist/${item.id}`,
    headers: headers('editor'),
    payload: { version: item.version, isDone: true },
  });
  assert.equal(toggled.statusCode, 200, toggled.body);
  assert.equal((toggled.json() as { version: number }).version, 2);

  const second = await app.inject({
    method: 'POST',
    url: '/api/projects/p1/checklist',
    headers: headers('editor'),
    payload: { title: '第二条待办' },
  });
  const secondItem = second.json() as { id: string; version: number };

  // 过期 version 重排必须整单拒绝，不能静默覆盖别人的顺序。
  const staleOrder = await app.inject({
    method: 'PUT',
    url: '/api/projects/p1/checklist/order',
    headers: headers('editor'),
    payload: {
      items: [
        { id: secondItem.id, version: 1 },
        { id: item.id, version: 1 },
      ],
    },
  });
  assert.equal(staleOrder.statusCode, 409, staleOrder.body);
  assert.equal((staleOrder.json() as { error: { code: string } }).error.code, 'CONFLICT');

  const listBeforeOrder = await app.inject({
    method: 'GET',
    url: '/api/projects/p1/checklist',
    headers: headers('editor'),
  });
  const current = (listBeforeOrder.json() as { items: Array<{ id: string; version: number }> })
    .items;
  const reordered = await app.inject({
    method: 'PUT',
    url: '/api/projects/p1/checklist/order',
    headers: headers('editor'),
    payload: {
      items: [
        {
          id: secondItem.id,
          version: current.find((entry) => entry.id === secondItem.id)?.version,
        },
        { id: item.id, version: current.find((entry) => entry.id === item.id)?.version },
      ],
    },
  });
  assert.equal(reordered.statusCode, 200, reordered.body);
  assert.equal(
    (reordered.json() as { items: Array<{ title: string }> }).items[0]?.title,
    '第二条待办',
  );

  const invalidUrl = await app.inject({
    method: 'POST',
    url: '/api/projects/p1/resources',
    headers: headers('editor'),
    payload: { kind: 'external_link', url: 'javascript:alert(1)' },
  });
  assert.equal(invalidUrl.statusCode, 400, invalidUrl.body);
  assert.equal((invalidUrl.json() as { error: { code: string } }).error.code, 'VALIDATION');

  const addedExternal = await app.inject({
    method: 'POST',
    url: '/api/projects/p1/resources',
    headers: headers('editor'),
    payload: { kind: 'external_link', url: 'https://example.com/spec', title: '规格说明' },
  });
  assert.equal(addedExternal.statusCode, 201, addedExternal.body);
  const external = addedExternal.json() as {
    id: string;
    version: number;
    linkStatus: string;
    source: string;
  };
  assert.equal(external.linkStatus, 'linked');
  assert.equal(external.source, 'external');

  const addedKb = await app.inject({
    method: 'POST',
    url: '/api/projects/p1/resources',
    headers: headers('editor'),
    payload: { kind: 'kb_document', kbDocumentId: 'd1' },
  });
  assert.equal(addedKb.statusCode, 201, addedKb.body);
  const kbResource = addedKb.json() as {
    id: string;
    version: number;
    source: string;
    sourcePath: string;
    linkStatus: string;
  };
  assert.equal(kbResource.source, 'kb');
  assert.equal(kbResource.sourcePath, 'docs/guide.md');
  assert.equal(kbResource.linkStatus, 'linked');

  // 刷新：重新拉取，顺序、勾选与资源来源/状态一致。
  const refreshedChecklist = await app.inject({
    method: 'GET',
    url: '/api/projects/p1/checklist',
    headers: headers('editor'),
  });
  const refreshedBody = refreshedChecklist.json() as {
    items: Array<{ title: string; isDone: boolean }>;
  };
  assert.equal(refreshedBody.items[0]?.title, '第二条待办');
  assert.equal(
    refreshedBody.items.find((entry) => entry.title === '协作者添加的待办')?.isDone,
    true,
  );
  const refreshedResources = await app.inject({
    method: 'GET',
    url: '/api/projects/p1/resources',
    headers: headers('editor'),
  });
  assert.equal((refreshedResources.json() as { items: unknown[] }).items.length, 2);

  // 并发：用过期 version 勾选 → 409 且带回当前版本。
  const conflict = await app.inject({
    method: 'PATCH',
    url: `/api/projects/p1/checklist/${item.id}`,
    headers: headers('editor'),
    payload: { version: 1, isDone: false },
  });
  assert.equal(conflict.statusCode, 409, conflict.body);
  assert.equal((conflict.json() as { error: { code: string } }).error.code, 'CONFLICT');
  assert.ok(
    (conflict.json() as { error: { details?: { currentVersion?: number } } }).error.details
      ?.currentVersion,
  );

  // 移除链接保留源文档：项目侧 204，知识库文档仍可关联。
  const removed = await app.inject({
    method: 'DELETE',
    url: `/api/projects/p1/resources/${kbResource.id}?version=${kbResource.version}`,
    headers: headers('viewer-user'),
  });
  assert.equal(removed.statusCode, 403, removed.body);
  const removedOk = await app.inject({
    method: 'DELETE',
    url: `/api/projects/p1/resources/${kbResource.id}?version=${kbResource.version}`,
    headers: headers('editor'),
  });
  assert.equal(removedOk.statusCode, 204, removedOk.body);
  const kbOptions = await app.inject({
    method: 'GET',
    url: '/api/projects/p1/resources/kb-documents',
    headers: headers('editor'),
  });
  assert.equal(kbOptions.statusCode, 200, kbOptions.body);
  assert.equal(
    (kbOptions.json() as { items: Array<{ id: string }> }).items[0]?.id,
    'd1',
    '源文档仍在知识库',
  );

  // 删除同样带乐观锁：先编辑提升版本，再用旧版本删除应 409。
  const editExternal = await app.inject({
    method: 'PATCH',
    url: `/api/projects/p1/resources/${external.id}`,
    headers: headers('editor'),
    payload: { version: external.version, title: '规格说明（已修订）' },
  });
  assert.equal(editExternal.statusCode, 200, editExternal.body);
  const staleDelete = await app.inject({
    method: 'DELETE',
    url: `/api/projects/p1/resources/${external.id}?version=${external.version}`,
    headers: headers('editor'),
  });
  assert.equal(staleDelete.statusCode, 409, staleDelete.body);
});
