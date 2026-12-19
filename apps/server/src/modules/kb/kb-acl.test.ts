import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { buildApp } from '../../app.ts';
import { closeDatabase, openDatabase, type DbHandle } from '../../db/client.ts';
import { migrateDatabase } from '../../db/migrate.ts';
import { signToken } from '../auth/tokens.ts';
import { classifyRoute } from '../authz/middleware.ts';
import { KbStore } from './store.ts';

const AUTH = 'kb-acl-token';
const SECRET = 'kb-acl-secret-0123456789-abcdefghij';

test('知识库 POST 仅精确搜索路径使用读权限', () => {
  assert.deepEqual(classifyRoute('POST', '/api/kb/search?limit=5'), {
    resourceType: 'kb', resourceId: 'default', action: 'read',
  });
  for (const path of ['/api/kb/collections', '/api/kb/upload', '/api/kb/sources/1/retry', '/api/kb/search/reindex']) {
    assert.equal(classifyRoute('POST', path)?.action, 'write', path);
  }
  assert.equal(classifyRoute('PATCH', '/api/kb/search')?.action, 'write');
  assert.equal(classifyRoute('DELETE', '/api/kb/collections/1')?.action, 'delete');
});

function setup(t: TestContext, extraEnv: Record<string, string> = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'daex-kb-acl-'));
  const dbPath = join(dir, 'daex.db');
  const handle = openDatabase(dbPath);
  migrateDatabase(handle);
  const now = '2026-01-01T00:00:00.000Z';
  for (const [teamId, key] of [
    ['team-a', 'TA'],
    ['team-b', 'TB'],
  ] as const) {
    handle.sqlite.prepare('INSERT INTO teams (id, name, key) VALUES (?, ?, ?)').run(teamId, teamId, key);
  }
  for (const [id, team, role] of [
    ['u-a', 'team-a', 'member'],
    ['u-admin', 'team-a', 'owner'],
  ] as const) {
    handle.sqlite
      .prepare(
        "INSERT INTO users (id, email, name, password_hash, created_at, updated_at) VALUES (?, ?, ?, 'x', ?, ?)",
      )
      .run(id, `${id}@example.com`, id, now, now);
    handle.sqlite
      .prepare(
        "INSERT INTO memberships (team_id, user_id, role, created_at, updated_at) VALUES (?, ?, ?, ?, ?)",
      )
      .run(team, id, role, now, now);
    const sessionId = `sess-${id}`;
    handle.sqlite
      .prepare(
        `INSERT INTO sessions (id, user_id, refresh_hash, created_at, last_seen_at, expires_at)
         VALUES (?, ?, ?, ?, ?, '2030-01-01T00:00:00.000Z')`,
      )
      .run(sessionId, id, `h-${id}`, now, now);
  }

  const app = buildApp({
    env: {
      AUTH_TOKEN: AUTH,
      LOG_LEVEL: 'silent',
      DAEX_MASTER_KEY_PATH: join(dir, 'master.key'),
      DAEX_DB_PATH: dbPath,
      DAEX_AUTH_SECRET: SECRET,
      ...extraEnv,
    },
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
  return { app, handle, token };
}

function seedCollection(handle: DbHandle, name: string, aclTeam: string | null, text: string): string {
  const store = new KbStore(handle);
  const id = store.ensureCollection(name);
  if (aclTeam) {
    handle.sqlite
      .prepare('INSERT INTO kb_collection_acl (collection_id, team_id, created_at) VALUES (?, ?, ?)')
      .run(id, aclTeam, '2026-01-01T00:00:00.000Z');
  }
  const source = store.upsertSource({
    collectionId: id,
    path: `/docs/${name}.md`,
    kind: 'file',
    sizeBytes: text.length,
    contentHash: store.fileHash(text),
    mtimeMs: Date.parse('2026-01-01T00:00:00.000Z'),
  });
  store.indexDocument({
    collectionId: id,
    sourceId: source.id,
    title: `${name} 文档`,
    body: text,
    chunks: [{ ordinal: 0, text, charCount: text.length, contentHash: store.fileHash(text) }],
  });
  return id;
}

test('验收 2：KB ACL 由 JWT+membership 派生，伪造 x-daex-team-id 无法跨团队', async (t) => {
  const { app, handle, token } = setup(t);
  seedCollection(handle, 'team-a-kb', 'team-a', '团队 A 的部署手册：blue-green。');
  seedCollection(handle, 'team-b-kb', 'team-b', '团队 B 的机密预算。');

  const headers = (userId: string, team: string) => ({
    'x-daex-token': AUTH,
    authorization: `Bearer ${token(userId)}`,
    'x-daex-team': team,
    'x-daex-team-id': team,
    'content-type': 'application/json',
  });

  // 团队成员正常读取本团队
  const ok = await app.inject({
    method: 'POST',
    url: '/api/kb/search',
    headers: headers('u-a', 'team-a'),
    payload: { collection: 'team-a-kb', query: '部署' },
  });
  assert.equal(ok.statusCode, 200, ok.body);
  console.log('DEBUG ok body:', ok.body.slice(0, 400));
  assert.ok((ok.json() as { hits: unknown[] }).hits.length >= 1);

  // 伪造 team 头：u-a（team-a）声称自己是 team-b → 404
  const forged = await app.inject({
    method: 'POST',
    url: '/api/kb/search',
    headers: headers('u-a', 'team-b'),
    payload: { collection: 'team-b-kb', query: '预算' },
  });
  assert.ok([403, 404].includes(forged.statusCode), forged.body);
  assert.doesNotMatch(forged.body, /机密预算/);

  // 无 JWT、只带静态 token + 伪造头 → 同样不可见
  const anonymous = await app.inject({
    method: 'GET',
    url: '/api/kb/collections',
    headers: { 'x-daex-token': AUTH, 'x-daex-team': 'team-b', 'x-daex-team-id': 'team-b' },
  });
  assert.equal(anonymous.statusCode, 401, anonymous.body);

  // 集合列表只包含本团队
  const list = await app.inject({ method: 'GET', url: '/api/kb/collections', headers: headers('u-a', 'team-a') });
  const names = (list.json() as { items: Array<{ name: string }> }).items.map((item) => item.name);
  assert.deepEqual(names, ['team-a-kb']);
});

test('验收 3：无 ACL 的全局集合默认隐藏，仅管理员且显式开启时可见', async (t) => {
  // 默认（未开启 allow-global）：member 与 admin 都看不到全局集合。
  const first = setup(t);
  seedCollection(first.handle, 'global-kb', null, '全局文档');
  const headersOf = (userId: string) => ({
    'x-daex-token': AUTH,
    authorization: `Bearer ${first.token(userId)}`,
    'x-daex-team': 'team-a',
    'content-type': 'application/json',
  });

  const member = await first.app.inject({ method: 'GET', url: '/api/kb/collections', headers: headersOf('u-a') });
  assert.equal((member.json() as { items: unknown[] }).items.length, 0, 'member 不应看到全局集合');
  const admin = await first.app.inject({ method: 'GET', url: '/api/kb/collections', headers: headersOf('u-admin') });
  assert.equal((admin.json() as { items: unknown[] }).items.length, 0, '默认不允许全局集合');

  // 显式开启 allow-global 的实例：admin 可见，member 仍不可见。
  const allowed = setup(t, { DAEX_KB_ALLOW_GLOBAL: '1' });
  seedCollection(allowed.handle, 'global-kb', null, '全局文档');
  const allowedHeaders = (userId: string) => ({
    'x-daex-token': AUTH,
    authorization: `Bearer ${allowed.token(userId)}`,
    'x-daex-team': 'team-a',
    'content-type': 'application/json',
  });
  const adminAllowed = await allowed.app.inject({
    method: 'GET',
    url: '/api/kb/collections',
    headers: allowedHeaders('u-admin'),
  });
  assert.equal((adminAllowed.json() as { items: unknown[] }).items.length, 1, '管理员 + 显式开启可见');
  const memberStill = await allowed.app.inject({
    method: 'GET',
    url: '/api/kb/collections',
    headers: allowedHeaders('u-a'),
  });
  assert.equal((memberStill.json() as { items: unknown[] }).items.length, 0);
});

test('验收 3（补充）：chat/prompt 的 RAG 也不信任伪造 team 头', async (t) => {
  const { app, handle, token } = setup(t);
  seedCollection(handle, 'team-a-kb', 'team-a', '发布流程：先跑 pnpm verify。');
  const headers = (userId: string, team: string) => ({
    'x-daex-token': AUTH,
    authorization: `Bearer ${token(userId)}`,
    'x-daex-team': team,
    'x-daex-team-id': team,
    'content-type': 'application/json',
  });

  const params = {
    method: 'POST' as const,
    url: '/api/chat/prompt',
    payload: { query: '发布流程', context: {} },
  };
  const ok = await app.inject({ ...params, headers: headers('u-a', 'team-a') });
  assert.equal(ok.statusCode, 200, ok.body);
  assert.ok(((ok.json() as { references?: unknown[] }).references ?? []).length >= 1);

  const forged = await app.inject({ ...params, headers: headers('u-a', 'team-b') });
  assert.ok([200, 403, 404].includes(forged.statusCode), forged.body);
  if (forged.statusCode === 200) {
    assert.equal(((forged.json() as { references?: unknown[] }).references ?? []).length, 0, '伪造 team 头不应拿到引用');
  }
});
test('创建集合和团队 ACL 共同回滚，原名可重试且不能认领历史集合', async (t) => {
  const { app, handle, token } = setup(t);
  const headers = { 'x-daex-token': AUTH, authorization: `Bearer ${token('u-a')}`, 'x-daex-team': 'team-a' };
  const create = (name: string) => app.inject({ method: 'POST', url: '/api/kb/collections', headers, payload: { name } });
  const list = () => app.inject({ method: 'GET', url: '/api/kb/collections', headers });
  const legacyId = seedCollection(handle, 'legacy', null, '历史记录');
  assert.equal((await create('legacy')).statusCode, 409);
  assert.equal(handle.sqlite.prepare('SELECT 1 FROM kb_collection_acl WHERE collection_id = ?').get(legacyId), undefined);

  handle.sqlite.exec(`CREATE TRIGGER fail_collection_acl BEFORE INSERT ON kb_collection_acl
    BEGIN SELECT RAISE(ABORT, 'test ACL failure'); END`);
  assert.equal((await create('手册')).statusCode, 500);
  assert.equal(handle.sqlite.prepare('SELECT id FROM kb_collections WHERE name = ?').get('手册'), undefined);
  assert.deepEqual((await list()).json().items, []);
  handle.sqlite.exec('DROP TRIGGER fail_collection_acl');

  const attempts = await Promise.all([create('手册'), create('手册')]);
  assert.deepEqual(attempts.map((res) => res.statusCode).sort(), [200, 409]);
  const created = attempts.find((res) => res.statusCode === 200)!.json();
  assert.deepEqual((await list()).json().items, [created]);
  assert.deepEqual(handle.sqlite.prepare('SELECT team_id FROM kb_collection_acl').all(), [{ team_id: 'team-a' }]);
});

test('桌面请求也必须按所选团队的有效会话、成员关系和角色创建', async (t) => {
  const { app, handle, token } = setup(t, { ELECTRON_RUN_AS_NODE: '1' });
  const create = (teamHeaders: Record<string, string>) => app.inject({
    method: 'POST', url: '/api/kb/collections',
    headers: { 'x-daex-token': AUTH, authorization: `Bearer ${token('u-a')}`, ...teamHeaders },
    payload: { name: '待创建' },
  });
  assert.equal((await create({ 'x-daex-team': 'team-a', 'x-daex-team-id': 'team-b' })).statusCode, 400);
  assert.equal((await create({ 'x-daex-team-id': 'team-b' })).statusCode, 403);
  assert.equal((await create({ 'x-daex-team': 'missing-team' })).statusCode, 403);
  handle.sqlite.prepare("UPDATE memberships SET role='viewer' WHERE user_id='u-a'").run();
  assert.equal((await create({ 'x-daex-team-id': 'team-a' })).statusCode, 403);
  handle.sqlite.prepare("UPDATE sessions SET revoked_at = CURRENT_TIMESTAMP WHERE user_id='u-a'").run();
  assert.equal((await create({ 'x-daex-team': 'team-a' })).statusCode, 401);
  assert.deepEqual(handle.sqlite.prepare('SELECT id FROM kb_collections').all(), []);
});

test('打开集合使用与列表一致的团队归属；桌面个人模式只回读无团队 ACL 的集合', async (t) => {
  const { app, handle, token } = setup(t, { ELECTRON_RUN_AS_NODE: '1' });
  const teamId = seedCollection(handle, '所属团队', 'team-a', '检索文字');
  const personal = { 'x-daex-token': AUTH, authorization: `Bearer ${token('u-a')}` };
  const team = { ...personal, 'x-daex-team': 'team-a' };
  const url = '/api/kb/collections';
  const created = await app.inject({ method: 'POST', url, headers: personal, payload: { name: '本机集合' } });
  assert.equal(created.statusCode, 200);
  assert.equal(created.json().teamId, null);
  const localList = await app.inject({ url, headers: personal });
  assert.deepEqual(localList.json().items.map((c: { id: string }) => c.id), [created.json().id]);
  const teamList = await app.inject({ url, headers: team });
  assert.deepEqual(teamList.json().items.map((c: { id: string }) => c.id), [teamId]);
  const sourcesUrl = '/api/kb/sources?collection=' + encodeURIComponent('所属团队');
  const sources = await app.inject({ url: sourcesUrl, headers: team });
  assert.equal(sources.json().items.length, 1);
  assert.equal((await app.inject({ url: sourcesUrl, headers: personal })).statusCode, 404);
  assert.equal((await app.inject({ method: 'DELETE', url: url + '/' + teamId, headers: personal })).statusCode, 404);
});
