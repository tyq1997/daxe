import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { buildApp } from '../../app.ts';
import { closeDatabase, openDatabase, type DbHandle } from '../../db/client.ts';
import { migrateDatabase } from '../../db/migrate.ts';
import { signToken } from '../auth/tokens.ts';
import { KbStore } from '../kb/store.ts';

const AUTH = 'team-resources-token';
const SECRET = 'team-resources-secret-0123456789-abcdef';
const NOW = '2026-01-01T00:00:00.000Z';

function setup(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'daex-team-resources-'));
  const dbPath = join(dir, 'daex.db');
  const handle = openDatabase(dbPath);
  migrateDatabase(handle);

  for (const [teamId, key] of [
    ['team-a', 'TA'],
    ['team-b', 'TB'],
  ] as const) {
    handle.sqlite.prepare('INSERT INTO teams (id, name, key) VALUES (?, ?, ?)').run(teamId, teamId, key);
  }
  for (const [id, team] of [
    ['u-a', 'team-a'],
    ['u-b', 'team-b'],
  ] as const) {
    handle.sqlite
      .prepare("INSERT INTO users (id, email, name, password_hash, created_at, updated_at) VALUES (?, ?, ?, 'x', ?, ?)")
      .run(id, `${id}@example.com`, id, NOW, NOW);
    handle.sqlite
      .prepare('INSERT INTO memberships (team_id, user_id, role, created_at, updated_at) VALUES (?, ?, ?, ?, ?)')
      .run(team, id, 'member', NOW, NOW);
    handle.sqlite
      .prepare(
        `INSERT INTO sessions (id, user_id, refresh_hash, created_at, last_seen_at, expires_at)
         VALUES (?, ?, ?, ?, ?, '2030-01-01T00:00:00.000Z')`,
      )
      .run(`sess-${id}`, id, `h-${id}`, NOW, NOW);
  }

  const app = buildApp({
    env: { AUTH_TOKEN: AUTH, LOG_LEVEL: 'silent', DAEX_DB_PATH: dbPath, DAEX_AUTH_SECRET: SECRET },
  });
  t.after(async () => {
    await app.close();
    closeDatabase(handle);
    try {
      rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
    } catch {
      /* Windows 句柄 */
    }
  });

  const token = (userId: string) =>
    signToken({ userId, sessionId: `sess-${userId}`, type: 'access', ttlSeconds: 3600 }, SECRET);
  const headers = (userId: string, team: string) => ({
    'x-daex-token': AUTH,
    authorization: `Bearer ${token(userId)}`,
    'x-daex-team': team,
  });
  return { app, handle, headers };
}

function seedDoc(handle: DbHandle, name: string, aclTeam: string): string {
  const store = new KbStore(handle);
  const collectionId = store.ensureCollection(name);
  handle.sqlite
    .prepare('INSERT INTO kb_collection_acl (collection_id, team_id, created_at) VALUES (?, ?, ?)')
    .run(collectionId, aclTeam, NOW);
  const text = `${name} 文档正文`;
  const source = store.upsertSource({
    collectionId,
    path: `/docs/${name}.md`,
    kind: 'file',
    sizeBytes: text.length,
    contentHash: store.fileHash(text),
    mtimeMs: Date.parse(NOW),
  });
  store.indexDocument({
    collectionId,
    sourceId: source.id,
    title: `${name} 文档`,
    body: text,
    chunks: [{ ordinal: 0, text, charCount: text.length, contentHash: store.fileHash(text) }],
  });
  const row = handle.sqlite.prepare('SELECT id FROM kb_documents WHERE collection_id = ?').get(collectionId) as {
    id: string;
  };
  return row.id;
}

function seedProject(handle: DbHandle, id: string, name: string, teamIds: string[]): void {
  handle.sqlite
    .prepare(
      `INSERT INTO projects (id, name, slug, description, state, priority, health, team_id, created_at, updated_at, version)
       VALUES (?, ?, ?, ?, 'planned', 'none', 'on_track', ?, ?, ?, 1)`,
    )
    .run(id, name, id, `${name} 描述`, teamIds[0], NOW, NOW);
  for (const teamId of teamIds) {
    handle.sqlite
      .prepare('INSERT INTO project_teams (project_id, team_id, is_primary, created_at) VALUES (?, ?, ?, ?)')
      .run(id, teamId, teamId === teamIds[0] ? 1 : 0, NOW);
  }
}

test('成员可添加/回读/改分组排序/移除关联，且不删除源文档', async (t) => {
  const { app, handle, headers } = setup(t);
  const docA = seedDoc(handle, 'team-a-kb', 'team-a');
  const h = headers('u-a', 'team-a');

  const candidates = await app.inject({ method: 'GET', url: '/api/teams/team-a/resource-candidates?q=team-a-kb', headers: h });
  assert.deepEqual(candidates.statusCode, 200, candidates.body);
  const candidate = (candidates.json() as { items: Array<{ kind: string; refId: string; url: string }> }).items.find(
    (row) => row.refId === docA,
  );
  assert.deepEqual(candidate?.url, `#/kb?doc=${encodeURIComponent(docA)}`, '候选列表也应给出文档深链');

  const addedDoc = await app.inject({
    method: 'POST',
    url: '/api/teams/team-a/resources',
    headers: h,
    payload: { kind: 'kb', refId: docA, group: '手册' },
  });
  assert.deepEqual(addedDoc.statusCode, 201, addedDoc.body);
  const docItem = (addedDoc.json() as { item: { id: string; broken: boolean; title: string; refId: string; url: string } }).item;
  assert.deepEqual(docItem.broken, false);
  assert.deepEqual(docItem.title, 'team-a-kb 文档');
  assert.deepEqual(docItem.refId, docA);
  assert.deepEqual(docItem.url, `#/kb?doc=${encodeURIComponent(docA)}`, '文档资源应深链到实际文档');

  const addedLink = await app.inject({
    method: 'POST',
    url: '/api/teams/team-a/resources',
    headers: h,
    payload: { kind: 'link', url: 'https://example.com/guide', title: '外部指南', group: '链接', sortOrder: 1 },
  });
  assert.deepEqual(addedLink.statusCode, 201, addedLink.body);

  const before = await app.inject({ method: 'GET', url: '/api/teams/team-a/resources', headers: h });
  assert.deepEqual(before.statusCode, 200, before.body);
  assert.deepEqual(
    (before.json() as { items: Array<{ kind: string; sortOrder: number }> }).items.map((item) => [item.kind, item.sortOrder]),
    [
      ['kb', 0],
      ['link', 1],
    ],
  );

  const patched = await app.inject({
    method: 'PATCH',
    url: `/api/teams/team-a/resources/${docItem.id}`,
    headers: h,
    payload: { group: '规范', sortOrder: 2 },
  });
  assert.deepEqual(patched.statusCode, 200, patched.body);
  assert.deepEqual((patched.json() as { item: { group: string; sortOrder: number } }).item.group, '规范');

  const refreshed = await app.inject({ method: 'GET', url: '/api/teams/team-a/resources', headers: h });
  const refreshedItems = (refreshed.json() as { items: Array<{ kind: string; group: string }> }).items;
  assert.deepEqual(refreshedItems[0]?.kind, 'link');
  assert.deepEqual(refreshedItems[1]?.group, '规范');

  const removed = await app.inject({
    method: 'DELETE',
    url: `/api/teams/team-a/resources/${docItem.id}`,
    headers: h,
  });
  assert.deepEqual(removed.statusCode, 200, removed.body);
  assert.deepEqual(
    handle.sqlite.prepare('SELECT COUNT(*) AS count FROM team_resources WHERE id = ?').get(docItem.id) as { count: number },
    { count: 0 },
  );
  assert.deepEqual(
    handle.sqlite.prepare('SELECT COUNT(*) AS count FROM kb_documents WHERE id = ?').get(docA) as { count: number },
    { count: 1 },
    '移除关联不能删除源文档',
  );
});

test('源文档/项目消失时保留关联并标记断链', async (t) => {
  const { app, handle, headers } = setup(t);
  const docA = seedDoc(handle, 'team-a-kb', 'team-a');
  seedProject(handle, 'p-shared', '共享项目', ['team-a', 'team-b']);
  const h = headers('u-a', 'team-a');

  const docRes = await app.inject({
    method: 'POST',
    url: '/api/teams/team-a/resources',
    headers: h,
    payload: { kind: 'kb', refId: docA, title: '原始标题' },
  });
  const projectRes = await app.inject({
    method: 'POST',
    url: '/api/teams/team-a/resources',
    headers: h,
    payload: { kind: 'project', refId: 'p-shared' },
  });
  assert.deepEqual(docRes.statusCode, 201, docRes.body);
  assert.deepEqual(projectRes.statusCode, 201, projectRes.body);
  const projectItem = (projectRes.json() as { item: { url: string } }).item;
  assert.deepEqual(projectItem.url, '#/project/p-shared');

  handle.sqlite.prepare('DELETE FROM kb_documents WHERE id = ?').run(docA);
  handle.sqlite.prepare('DELETE FROM project_teams WHERE project_id = ? AND team_id = ?').run('p-shared', 'team-a');
  handle.sqlite.prepare('UPDATE projects SET team_id = ? WHERE id = ?').run('team-b', 'p-shared');

  const after = await app.inject({ method: 'GET', url: '/api/teams/team-a/resources', headers: h });
  const items = (after.json() as {
    items: Array<{ kind: string; broken: boolean; brokenReason: string | null; title: string; refId?: string; url?: string }>;
  }).items;
  assert.deepEqual(items.length, 2, '断链不应自动删除关联');
  const brokenDoc = items.find((item) => item.kind === 'kb');
  assert.deepEqual(brokenDoc?.broken, true);
  assert.match(brokenDoc?.brokenReason ?? '', /文档已移除/);
  assert.deepEqual(brokenDoc?.title, '文档已失效');
  assert.deepEqual(brokenDoc?.refId, undefined, '断链不应回传来源 ID');
  assert.deepEqual(brokenDoc?.url, undefined, '断链不应回传来源链接');
  assert.ok(!after.body.includes(docA), '响应不应泄漏文档 ID');
  assert.ok(!after.body.includes('原始标题'), '响应不应泄漏旧标题');

  const brokenProject = items.find((item) => item.kind === 'project');
  assert.deepEqual(brokenProject?.broken, true);
  assert.match(brokenProject?.brokenReason ?? '', /项目已移除/);
  assert.deepEqual(brokenProject?.title, '项目已失效');
  assert.deepEqual(brokenProject?.refId, undefined);
  assert.deepEqual(brokenProject?.url, undefined);
  assert.ok(!after.body.includes('p-shared'), '响应不应泄漏项目 ID');
});

test('撤权后旧引用返回失效占位且不泄漏元数据，恢复授权后恢复深链', async (t) => {
  const { app, handle, headers } = setup(t);
  const docA = seedDoc(handle, 'team-a-kb', 'team-a');
  const collectionId = (
    handle.sqlite.prepare('SELECT collection_id FROM kb_documents WHERE id = ?').get(docA) as { collection_id: string }
  ).collection_id;
  const h = headers('u-a', 'team-a');

  const added = await app.inject({
    method: 'POST',
    url: '/api/teams/team-a/resources',
    headers: h,
    payload: { kind: 'kb', refId: docA },
  });
  assert.deepEqual(added.statusCode, 201, added.body);
  assert.deepEqual(
    (added.json() as { item: { url: string } }).item.url,
    `#/kb?doc=${encodeURIComponent(docA)}`,
  );

  handle.sqlite
    .prepare('DELETE FROM kb_collection_acl WHERE collection_id = ? AND team_id = ?')
    .run(collectionId, 'team-a');
  const revoked = await app.inject({ method: 'GET', url: '/api/teams/team-a/resources', headers: h });
  const revokedItem = (revoked.json() as { items: Array<{ title: string; refId?: string; url?: string; broken: boolean; brokenReason: string | null }> }).items[0];
  assert.deepEqual(revokedItem?.broken, true);
  assert.match(revokedItem?.brokenReason ?? '', /无权访问/);
  assert.deepEqual(revokedItem?.title, '文档已失效');
  assert.deepEqual(revokedItem?.refId, undefined);
  assert.deepEqual(revokedItem?.url, undefined);
  assert.ok(!revoked.body.includes(docA), '撤权响应不应回传引用 ID');
  assert.ok(!revoked.body.includes('team-a-kb 文档'), '撤权响应不应回传文档标题');

  const candidates = await app.inject({ method: 'GET', url: '/api/teams/team-a/resource-candidates?q=team-a-kb', headers: h });
  assert.deepEqual((candidates.json() as { items: unknown[] }).items.length, 0, '撤权后候选也不应暴露文档');

  handle.sqlite
    .prepare('INSERT INTO kb_collection_acl (collection_id, team_id, created_at) VALUES (?, ?, ?)')
    .run(collectionId, 'team-a', NOW);
  const restored = await app.inject({ method: 'GET', url: '/api/teams/team-a/resources', headers: h });
  const restoredItem = (restored.json() as { items: Array<{ title: string; refId: string; url: string; broken: boolean }> }).items[0];
  assert.deepEqual(restoredItem?.broken, false);
  assert.deepEqual(restoredItem?.title, 'team-a-kb 文档');
  assert.deepEqual(restoredItem?.refId, docA);
  assert.deepEqual(restoredItem?.url, `#/kb?doc=${encodeURIComponent(docA)}`);
});

test('跨团队读取、添加与候选搜索均被拒绝', async (t) => {
  const { app, handle, headers } = setup(t);
  seedDoc(handle, 'team-a-kb', 'team-a');
  const docB = seedDoc(handle, 'team-b-kb', 'team-b');
  const ha = headers('u-a', 'team-a');
  const hb = headers('u-b', 'team-b');

  const crossList = await app.inject({ method: 'GET', url: '/api/teams/team-a/resources', headers: hb });
  assert.ok([403, 404].includes(crossList.statusCode), crossList.body);
  assert.doesNotMatch(crossList.body, /team-a-kb/);

  const crossAdd = await app.inject({
    method: 'POST',
    url: '/api/teams/team-a/resources',
    headers: hb,
    payload: { kind: 'kb', refId: docB },
  });
  assert.ok([403, 404].includes(crossAdd.statusCode), crossAdd.body);

  const foreignDoc = await app.inject({
    method: 'POST',
    url: '/api/teams/team-a/resources',
    headers: ha,
    payload: { kind: 'kb', refId: docB },
  });
  assert.deepEqual(foreignDoc.statusCode, 404, foreignDoc.body);
  assert.doesNotMatch(foreignDoc.body, /team-b-kb/);

  const candidates = await app.inject({
    method: 'GET',
    url: '/api/teams/team-a/resource-candidates?q=team',
    headers: ha,
  });
  assert.deepEqual(candidates.statusCode, 200, candidates.body);
  const titles = (candidates.json() as { items: Array<{ title: string }> }).items.map((item) => item.title);
  assert.ok(titles.includes('team-a-kb 文档'));
  assert.ok(!titles.includes('team-b-kb 文档'), '候选不应泄漏其它团队文档');
  assert.deepEqual(handle.sqlite.prepare('SELECT COUNT(*) AS count FROM team_resources').get() as { count: number }, { count: 0 });
});

test('外链协议与 viewer 写权限被拒绝', async (t) => {
  const { app, handle, headers } = setup(t);
  const h = headers('u-a', 'team-a');
  const bad = await app.inject({
    method: 'POST',
    url: '/api/teams/team-a/resources',
    headers: h,
    payload: { kind: 'link', url: 'javascript:alert(1)', title: '不安全' },
  });
  assert.deepEqual(bad.statusCode, 400, bad.body);

  handle.sqlite
    .prepare('UPDATE memberships SET role = ? WHERE team_id = ? AND user_id = ?')
    .run('viewer', 'team-a', 'u-a');
  const forbidden = await app.inject({
    method: 'POST',
    url: '/api/teams/team-a/resources',
    headers: h,
    payload: { kind: 'link', url: 'https://example.com', title: '只读成员' },
  });
  assert.deepEqual(forbidden.statusCode, 403, forbidden.body);

  const read = await app.inject({ method: 'GET', url: '/api/teams/team-a/resources', headers: h });
  assert.deepEqual(read.statusCode, 200, 'viewer 仍可读取');
});
