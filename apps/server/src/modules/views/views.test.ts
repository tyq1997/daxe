import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { buildApp } from '../../app.ts';
import { closeDatabase, openDatabase, type DbHandle } from '../../db/client.ts';
import { migrateDatabase } from '../../db/migrate.ts';
import { signToken } from '../auth/tokens.ts';

const AUTH = 'views-token';
const SECRET = 'views-test-secret-0123456789-abcdefghij';
const CONFIG = { groupBy: 'status', sortBy: 'priority', density: 'compact', columns: ['id'], filters: {} };

function setup(t: TestContext): {
  app: ReturnType<typeof buildApp>;
  handle: DbHandle;
  token: (userId: string) => string;
  as: (userId: string) => Record<string, string>;
  asNoTeam: (userId: string) => Record<string, string>;
} {
  const dir = mkdtempSync(join(tmpdir(), 'daex-views-'));
  const dbPath = join(dir, 'daex.db');
  const handle = openDatabase(dbPath);
  migrateDatabase(handle);
  const now = '2025-01-01T00:00:00.000Z';
  handle.sqlite.prepare("INSERT INTO teams (id, name, key) VALUES ('team-a','Team A','TA')").run();
  handle.sqlite.prepare("INSERT INTO teams (id, name, key) VALUES ('team-b','Team B','TB')").run();
  for (const id of ['u-member', 'u-owner', 'u-viewer', 'u-out']) {
    handle.sqlite
      .prepare(
        `INSERT INTO users (id, email, name, password_hash, created_at, updated_at)
         VALUES (?, ?, ?, 'x', ?, ?)`,
      )
      .run(id, `${id}@example.com`, id, now, now);
  }
  handle.sqlite
    .prepare(
      `INSERT INTO memberships (team_id, user_id, role, created_at, updated_at) VALUES
         ('team-a','u-member','member',?,?),
         ('team-a','u-owner','owner',?,?),
         ('team-a','u-viewer','viewer',?,?),
         ('team-b','u-out','member',?,?)`,
    )
    .run(now, now, now, now, now, now, now, now);

  const token = (userId: string): string => {
    const sessionId = `sess-${userId}-${randomUUID()}`;
    handle.sqlite
      .prepare(
        `INSERT INTO sessions (id, user_id, refresh_hash, created_at, last_seen_at, expires_at)
         VALUES (?, ?, ?, ?, ?, ?)`,
      )
      .run(sessionId, userId, `hash-${sessionId}`, now, now, '2030-01-01T00:00:00.000Z');
    return signToken({ userId, sessionId, type: 'access', ttlSeconds: 3600 }, SECRET);
  };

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
  const as = (userId: string) => ({
    ...asNoTeam(userId),
    'x-daex-team': userId === 'u-out' ? 'team-b' : 'team-a',
  });
  const result = { app, handle, token, as, asNoTeam };
  return result;

  function asNoTeam(userId: string): Record<string, string> {
    return {
      'x-daex-token': AUTH,
      authorization: `Bearer ${token(userId)}`,
      'content-type': 'application/json',
    };
  }
}

async function list(app: ReturnType<typeof buildApp>, headers: Record<string, string>, query = ''): Promise<Array<Record<string, unknown>>> {
  const response = await app.inject({
    method: 'GET',
    url: `/api/views${query}`,
    headers,
  });
  assert.equal(response.statusCode, 200, response.body);
  return (response.json() as { views: Array<Record<string, unknown>> }).views;
}

test('旧视图迁移：保留配置、按工作区可见；仅显式本地模式可编辑', async (t) => {
  const { app, handle, as } = setup(t);
  handle.sqlite
    .prepare('INSERT INTO views (id, name, config) VALUES (?, ?, ?)')
    .run('legacy-1', '旧视图', JSON.stringify(CONFIG));
  const response = await app.inject({
    method: 'GET',
    url: '/api/views',
    headers: { 'x-daex-token': AUTH },
  });
  assert.equal(response.statusCode, 200, response.body);
  const views = (response.json() as { views: Array<Record<string, unknown>> }).views;
  assert.equal(views.length, 1);
  assert.equal(views[0]?.name, '旧视图');
  assert.deepEqual(views[0]?.config, CONFIG);
  assert.equal(views[0]?.scope, 'workspace');
  assert.equal(views[0]?.canEdit, true);

  const loggedIn = await app.inject({
    method: 'GET',
    url: '/api/views',
    headers: as('u-out'),
  });
  assert.equal(loggedIn.statusCode, 200, loggedIn.body);
  const loggedViews = (loggedIn.json() as { views: Array<Record<string, unknown>> }).views;
  assert.equal(loggedViews[0]?.canEdit, false, '无所有者的旧数据不能给登录用户提权');
});

test('三种范围：个人仅本人可见，团队限成员，工作区全员可见', async (t) => {
  const { app, as } = setup(t);
  const create = async (userId: string, body: Record<string, unknown>) => {
    const response = await app.inject({ method: 'POST', url: '/api/views', headers: as(userId), payload: body });
    assert.equal(response.statusCode, 201, response.body);
    return response.json() as { id: string; scope: string };
  };
  const personal = await create('u-member', { name: '我的', config: CONFIG, scope: 'personal' });
  const team = await create('u-member', { name: '团队', config: CONFIG, scope: 'team', teamId: 'team-a' });
  const workspace = await create('u-member', { name: '工作区', config: CONFIG, scope: 'workspace' });

  const memberNames = (await list(app, as('u-member'))).map((v) => v['name']);
  assert.deepEqual(memberNames.sort(), ['团队', '工作区', '我的']);

  const otherNames = (await list(app, as('u-out'))).map((v) => v['name']);
  assert.deepEqual(otherNames, ['工作区']);

  const ownerNames = (await list(app, as('u-owner'))).map((v) => v['name']);
  assert.deepEqual(ownerNames.sort(), ['团队', '工作区']);

  const teamB = await list(app, as('u-member'), '?teamId=team-b');
  // 个人视图跟随用户而非团队；团队视图按 teamId 过滤。
  assert.deepEqual(teamB.map((v) => v['name']).sort(), ['工作区', '我的']);
  assert.equal(personal.scope, 'personal');
  assert.equal(team.scope, 'team');
  assert.equal(workspace.scope, 'workspace');
});

test('越权编辑返回明确 403；团队视图可被团队 owner 修改', async (t) => {
  const { app, as } = setup(t);
  const created = await app.inject({
    method: 'POST',
    url: '/api/views',
    headers: as('u-member'),
    payload: { name: '团队视图', config: CONFIG, scope: 'team', teamId: 'team-a' },
  });
  assert.equal(created.statusCode, 201, created.body);
  const id = (created.json() as { id: string }).id;

  const denied = await app.inject({
    method: 'PATCH',
    url: `/api/views/${id}`,
    headers: as('u-viewer'),
    payload: { name: '改名' },
  });
  assert.equal(denied.statusCode, 403, denied.body);
  assert.match((denied.json() as { error: { message: string } }).error.message, /无权编辑/);

  const allowed = await app.inject({
    method: 'PATCH',
    url: `/api/views/${id}`,
    headers: as('u-owner'),
    payload: { name: '管理员改名', config: CONFIG },
  });
  assert.equal(allowed.statusCode, 200, allowed.body);
  assert.equal((allowed.json() as { name: string }).name, '管理员改名');
  assert.equal((await list(app, as('u-member'))).find((v) => v['id'] === id)?.['name'], '管理员改名');
});

test('复制、收藏与乐观锁：各自独立，刷新可回读，过期版本冲突', async (t) => {
  const { app, as } = setup(t);
  const created = await app.inject({
    method: 'POST',
    url: '/api/views',
    headers: as('u-member'),
    payload: { name: '原始', config: CONFIG, scope: 'personal' },
  });
  const view = created.json() as { id: string; version: number };

  const copied = await app.inject({
    method: 'POST',
    url: `/api/views/${view.id}/duplicate`,
    headers: as('u-member'),
    payload: {},
  });
  assert.equal(copied.statusCode, 201, copied.body);
  const copy = copied.json() as { id: string; name: string; config: Record<string, unknown> };
  assert.notEqual(copy.id, view.id);
  assert.equal(copy.name, '原始 副本');
  assert.deepEqual(copy.config, CONFIG);

  const fav = await app.inject({
    method: 'PUT',
    url: `/api/views/${view.id}/favorite`,
    headers: as('u-member'),
    payload: { favorite: true },
  });
  assert.equal(fav.statusCode, 200, fav.body);
  assert.equal((fav.json() as { favorite: boolean }).favorite, true);
  const memberViews = await list(app, as('u-member'));
  assert.equal(memberViews.find((v) => v['id'] === view.id)?.['favorite'], true);
  assert.equal(memberViews.find((v) => v['id'] === copy.id)?.['favorite'], false);

  const stale = await app.inject({
    method: 'PATCH',
    url: `/api/views/${view.id}`,
    headers: as('u-member'),
    payload: { name: '过期写入', version: view.version + 5 },
  });
  assert.equal(stale.statusCode, 409, stale.body);
});

test('分享链接：个人凭 token 订阅，团队链接要求成员，撤销后不可访问', async (t) => {
  const { app, as } = setup(t);
  const make = async (userId: string, body: Record<string, unknown>) => {
    const response = await app.inject({ method: 'POST', url: '/api/views', headers: as(userId), payload: body });
    return (response.json() as { id: string }).id;
  };
  const personal = await make('u-member', { name: '个人分享', config: CONFIG, scope: 'personal' });
  const team = await make('u-member', { name: '团队分享', config: CONFIG, scope: 'team', teamId: 'team-a' });

  const shared = await app.inject({
    method: 'POST',
    url: `/api/views/${personal}/share`,
    headers: as('u-member'),
    payload: { shared: true },
  });
  assert.equal(shared.statusCode, 200, shared.body);
  const { shareUrl } = shared.json() as { shareUrl: string };
  assert.match(shareUrl, /^#\/issues\?view=/);
  const shareToken = decodeURIComponent(shareUrl.split('view=')[1] ?? '');

  const opened = await app.inject({
    method: 'GET',
    url: `/api/views/shared/${encodeURIComponent(shareToken)}`,
    headers: as('u-out'),
  });
  assert.equal(opened.statusCode, 200, opened.body);
  assert.deepEqual((opened.json() as { view: { config: Record<string, unknown> } }).view.config, CONFIG);

  const teamShared = await app.inject({
    method: 'POST',
    url: `/api/views/${team}/share`,
    headers: as('u-member'),
    payload: { shared: true },
  });
  const teamToken = (teamShared.json() as { shareUrl: string }).shareUrl.split('view=')[1] ?? '';
  const outsider = await app.inject({
    method: 'GET',
    url: `/api/views/shared/${encodeURIComponent(teamToken)}`,
    headers: as('u-out'),
  });
  assert.equal(outsider.statusCode, 403, outsider.body);
  const insider = await app.inject({
    method: 'GET',
    url: `/api/views/shared/${encodeURIComponent(teamToken)}`,
    headers: as('u-owner'),
  });
  assert.equal(insider.statusCode, 200, insider.body);

  const revoked = await app.inject({
    method: 'POST',
    url: `/api/views/${personal}/share`,
    headers: as('u-member'),
    payload: { shared: false },
  });
  assert.equal(revoked.statusCode, 200, revoked.body);
  const afterRevoke = await app.inject({
    method: 'GET',
    url: `/api/views/shared/${encodeURIComponent(shareToken)}`,
    headers: as('u-out'),
  });
  assert.equal(afterRevoke.statusCode, 404, afterRevoke.body);
});

test('迁移：空库与已有 0004 视图的旧库都能升级且重复执行无副作用', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'daex-views-migrate-'));
  const handle = openDatabase(join(dir, 'daex.db'));
  t.after(() => {
    closeDatabase(handle);
    try {
      rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
    } catch {
      /* Windows 句柄 */
    }
  });
  const first = migrateDatabase(handle);
  assert.ok(first.includes('0031_shared_views.sql'));
  const columns = handle.sqlite.prepare('PRAGMA table_info(views)').all() as Array<{ name: string }>;
  for (const name of ['scope', 'owner_id', 'team_id', 'shared', 'share_token']) {
    assert.ok(columns.some((column) => column.name === name), `缺少列 ${name}`);
  }
  handle.sqlite
    .prepare('INSERT INTO views (id, name, config) VALUES (?, ?, ?)')
    .run('old', '升级前视图', JSON.stringify(CONFIG));
  assert.deepEqual(migrateDatabase(handle), []);
  const row = handle.sqlite.prepare('SELECT scope, owner_id, config FROM views WHERE id = ?').get('old') as {
    scope: string;
    owner_id: string | null;
    config: string;
  };
  assert.equal(row.scope, 'workspace');
  assert.equal(row.owner_id, null);
  assert.deepEqual(JSON.parse(row.config), CONFIG);
});

test('无团队头：个人/工作区视图可用；本地模式独立；无效与已撤销会话 401', async (t) => {
  const { app, handle, asNoTeam, token } = setup(t);
  const create = async (userId: string, name: string, scope: string) => {
    const response = await app.inject({
      method: 'POST',
      url: '/api/views',
      headers: asNoTeam(userId),
      payload: { name, config: CONFIG, scope },
    });
    assert.equal(response.statusCode, 201, response.body);
    return response.json() as { id: string };
  };
  await create('u-member', '无团队个人', 'personal');
  await create('u-member', '无团队工作区', 'workspace');

  const member = await list(app, asNoTeam('u-member'));
  assert.deepEqual(member.map((v) => v['name']).sort(), ['无团队个人', '无团队工作区']);
  assert.ok(member.every((v) => v['viaShare'] === false), '正常列表不是分享访问者');

  // 未登录的显式本地模式看不到登录用户的个人/工作区视图。
  assert.deepEqual(await list(app, { 'x-daex-token': AUTH }), []);

  const invalid = await app.inject({
    method: 'GET',
    url: '/api/views',
    headers: { ...asNoTeam('u-member'), authorization: 'Bearer not-a-jwt' },
  });
  assert.equal(invalid.statusCode, 401, invalid.body);

  const revokedToken = token('u-viewer');
  const payload = JSON.parse(Buffer.from(revokedToken.split('.')[1] ?? '', 'base64url').toString()) as { sid: string };
  handle.sqlite
    .prepare('UPDATE sessions SET revoked_at = ? WHERE id = ?')
    .run('2025-01-02T00:00:00.000Z', payload.sid);
  const revoked = await app.inject({
    method: 'GET',
    url: '/api/views',
    headers: { ...asNoTeam('u-viewer'), authorization: `Bearer ${revokedToken}` },
  });
  assert.equal(revoked.statusCode, 401, revoked.body);
});

test('团队视图先校验当前成员角色：创建者降权/移出后立即失去编辑、删除与分享权', async (t) => {
  const { app, handle, as } = setup(t);
  const created = await app.inject({
    method: 'POST',
    url: '/api/views',
    headers: as('u-member'),
    payload: { name: '团队视图', config: CONFIG, scope: 'team', teamId: 'team-a' },
  });
  assert.equal(created.statusCode, 201, created.body);
  const id = (created.json() as { id: string }).id;

  const allowed = await app.inject({
    method: 'PATCH',
    url: `/api/views/${id}`,
    headers: as('u-member'),
    payload: { name: '成员改名' },
  });
  assert.equal(allowed.statusCode, 200, allowed.body);

  handle.sqlite
    .prepare("UPDATE memberships SET role = 'viewer' WHERE team_id = 'team-a' AND user_id = 'u-member'")
    .run();
  for (const [method, url, payload] of [
    ['PATCH', `/api/views/${id}`, { name: '降权后改名' }],
    ['POST', `/api/views/${id}/share`, { shared: true }],
    ['DELETE', `/api/views/${id}`, {}],
  ] as const) {
    const denied = await app.inject({
      method,
      url,
      headers: as('u-member'),
      ...(payload ? { payload } : {}),
    });
    assert.equal(denied.statusCode, 403, `${method} ${url}: ${denied.body}`);
  }

  handle.sqlite
    .prepare("DELETE FROM memberships WHERE team_id = 'team-a' AND user_id = 'u-member'")
    .run();
  const afterRemove = await app.inject({
    method: 'PATCH',
    url: `/api/views/${id}`,
    headers: as('u-member'),
    payload: { name: '移出后改名' },
  });
  assert.equal(afterRemove.statusCode, 403, afterRemove.body);
});

test('归属校验：新增/变更团队视图都校验目标团队当前角色', async (t) => {
  const { app, handle, as } = setup(t);
  handle.sqlite
    .prepare(
      `INSERT INTO memberships (team_id, user_id, role, created_at, updated_at)
       VALUES ('team-b','u-owner','admin',?,?)`,
    )
    .run('2025-01-01T00:00:00.000Z', '2025-01-01T00:00:00.000Z');
  const created = await app.inject({
    method: 'POST',
    url: '/api/views',
    headers: as('u-member'),
    payload: { name: '待迁移', config: CONFIG, scope: 'team', teamId: 'team-a' },
  });
  assert.equal(created.statusCode, 201, created.body);
  const id = (created.json() as { id: string }).id;

  const wrongTarget = await app.inject({
    method: 'PATCH',
    url: `/api/views/${id}`,
    headers: as('u-member'),
    payload: { scope: 'team', teamId: 'team-b' },
  });
  assert.equal(wrongTarget.statusCode, 403, wrongTarget.body);

  const outsider = await app.inject({
    method: 'POST',
    url: '/api/views',
    headers: as('u-out'),
    payload: { name: '越权建团队视图', config: CONFIG, scope: 'team', teamId: 'team-a' },
  });
  assert.equal(outsider.statusCode, 403, outsider.body);

  const rightTarget = await app.inject({
    method: 'PATCH',
    url: `/api/views/${id}`,
    headers: as('u-owner'),
    payload: { scope: 'team', teamId: 'team-b' },
  });
  assert.equal(rightTarget.statusCode, 200, rightTarget.body);
  assert.equal((rightTarget.json() as { teamId: string }).teamId, 'team-b');
});

test('分享链接只授予读取：接收者可见只读标记，不能改原视图，撤销后立即 404', async (t) => {
  const { app, as } = setup(t);
  const created = await app.inject({
    method: 'POST',
    url: '/api/views',
    headers: as('u-member'),
    payload: { name: '只读分享', config: CONFIG, scope: 'personal' },
  });
  const id = (created.json() as { id: string }).id;
  const shared = await app.inject({
    method: 'POST',
    url: `/api/views/${id}/share`,
    headers: as('u-member'),
    payload: { shared: true },
  });
  assert.equal(shared.statusCode, 200, shared.body);
  const token = decodeURIComponent(
    ((shared.json() as { shareUrl: string }).shareUrl).split('view=')[1] ?? '',
  );

  const opened = await app.inject({
    method: 'GET',
    url: `/api/views/shared/${encodeURIComponent(token)}`,
    headers: as('u-out'),
  });
  assert.equal(opened.statusCode, 200, opened.body);
  const readOnly = (opened.json() as { view: Record<string, unknown> }).view;
  assert.equal(readOnly['viaShare'], true);
  assert.equal(readOnly['canEdit'], false);
  assert.equal(readOnly['shareToken'], null);

  const attemptEdit = await app.inject({
    method: 'PATCH',
    url: `/api/views/${id}`,
    headers: as('u-out'),
    payload: { name: '接收者改名' },
  });
  assert.equal(attemptEdit.statusCode, 403, attemptEdit.body);

  const revoked = await app.inject({
    method: 'POST',
    url: `/api/views/${id}/share`,
    headers: as('u-member'),
    payload: { shared: false },
  });
  assert.equal(revoked.statusCode, 200, revoked.body);
  const afterRevoke = await app.inject({
    method: 'GET',
    url: `/api/views/shared/${encodeURIComponent(token)}`,
    headers: as('u-out'),
  });
  assert.equal(afterRevoke.statusCode, 404, afterRevoke.body);
});
