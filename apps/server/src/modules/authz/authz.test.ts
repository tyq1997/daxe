import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { buildApp } from '../../app.ts';
import { closeDatabase, openDatabase, type DbHandle } from '../../db/client.ts';
import { migrateDatabase } from '../../db/migrate.ts';
import { AuthService } from '../auth/service.ts';
import { AGENT_PRESETS } from '../agents/schemas.ts';
import { classifyRoute } from './middleware.ts';

const AUTH = 'authz-token';
const SECRET = 'z'.repeat(40);
const PASSWORD = 'password-123';
const headers = { 'x-daex-token': AUTH, 'content-type': 'application/json' };

interface Ctx {
  app: ReturnType<typeof buildApp>;
  handle: DbHandle;
  token: Record<string, string>;
  userId: Record<string, string>;
}

async function setup(t: TestContext, env: NodeJS.ProcessEnv = {}): Promise<Ctx> {
  const dir = mkdtempSync(join(tmpdir(), 'daex-authz-'));
  const dbPath = join(dir, 'daex.db');
  const handle = openDatabase(dbPath);
  migrateDatabase(handle);
  const now = '2026-01-01T00:00:00.000Z';
  const sql = handle.sqlite;
  sql.prepare("INSERT INTO teams (id,name,key) VALUES ('team-1','One','ONE'),('team-2','Two','TWO')").run();
  for (const [id, team] of [
    ['issue-1', 'team-1'],
    ['issue-2', 'team-2'],
  ] as const) {
    sql
      .prepare(
        `INSERT INTO issues (id,identifier,title,state,priority,creator_type,creator_id,team_id,created_at,updated_at,version)
         VALUES (?,?, 'T','todo','medium','user','u-owner',?,?,?,1)`,
      )
      .run(id, id.toUpperCase(), team, now, now);
  }
  sql.prepare("INSERT INTO projects (id,name,slug) VALUES ('project-1','P','p1')").run();

  const auth = new AuthService(handle, { secret: SECRET });
  const token: Record<string, string> = {};
  const userId: Record<string, string> = {};
  const users: Array<[string, 'viewer' | 'member' | 'admin' | 'owner', string]> = [
    ['viewer', 'viewer', 'team-1'],
    ['member', 'member', 'team-1'],
    ['admin', 'admin', 'team-1'],
    ['owner', 'owner', 'team-1'],
    ['other', 'member', 'team-2'],
  ];
  for (const [label, role, team] of users) {
    const registered = await auth.register({
      email: `${label}@example.com`,
      password: PASSWORD,
      name: label,
    });
    userId[label] = registered.user.id;
    sql.prepare('UPDATE users SET email_verified = 1 WHERE id = ?').run(registered.user.id);
    token[label] = (await auth.login({
      email: `${label}@example.com`,
      password: PASSWORD,
    })).tokens.accessToken;
    sql
      .prepare('INSERT INTO memberships (team_id,user_id,role,created_at,updated_at) VALUES (?,?,?,?,?)')
      .run(team, registered.user.id, role, now, now);
  }

  const app = buildApp({
    env: { AUTH_TOKEN: AUTH, LOG_LEVEL: 'silent', DAEX_DB_PATH: dbPath, DAEX_MASTER_KEY_PATH: join(dir, 'master.key'), ...env },
    auth: { secret: SECRET },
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
  return { app, handle, token, userId };
}

function check(
  app: ReturnType<typeof buildApp>,
  body: { teamId: string; resourceType: string; resourceId: string; action: string },
  bearer?: string,
) {
  return app.inject({
    method: 'POST',
    url: '/api/authz/check',
    headers: { ...headers, ...(bearer ? { authorization: `Bearer ${bearer}` } : {}) },
    payload: body,
  });
}

test('状态与预设仅在读取集合时不匹配实例', () => {
  for (const path of ['/api/agents/status', '/api/agents/presets']) {
    assert.equal(classifyRoute('GET', path + '?v=1'), null);
    assert.equal(classifyRoute('HEAD', path), null);
    assert.equal(classifyRoute('GET', path, '/api/agents/:id')?.resourceType, 'agent');
    assert.equal(classifyRoute('PATCH', path)?.action, 'write');
    assert.equal(classifyRoute('GET', path + '/capabilities')?.resourceType, 'agent');
  }
});

for (const mode of ['web', 'desktop']) {
  test(`智能体集合（${mode}）：web 按团队隔离，desktop 同设备切换团队/账号保持不变`, async (t) => {
    const { app, handle, token } = await setup(t, {
      NODE_ENV: 'production', DAEX_AUTH_SECRET: SECRET, ELECTRON_RUN_AS_NODE: mode === 'desktop' ? '1' : '0',
    });
    handle.sqlite.prepare(`INSERT INTO memberships (team_id,user_id,role,created_at,updated_at)
      SELECT 'team-2', user_id, role, created_at, updated_at FROM memberships
      WHERE team_id = 'team-1' AND role = 'member'`).run();
    const get = (path: string, who: string, team?: string) => app.inject({
      url: '/api/agents' + path,
      headers: {
        ...(mode === 'desktop' ? headers : {}),
        authorization: `Bearer ${token[who]}`,
        ...(team ? { 'x-daex-team': team } : {}),
      },
    });
    const created = await app.inject({
      method: 'POST', url: '/api/agents',
      headers: { ...headers, authorization: `Bearer ${token['owner']}`, 'x-daex-team': 'team-1' },
      payload: { teamId: 'team-1', name: '暂停的校对助手', adapterType: 'custom', command: 'node', enabled: false },
    });
    assert.equal(created.statusCode, 201, created.body);
    const id = created.json().id;
    const status = await get('/status', 'member', 'team-1');
    assert.equal(status.statusCode, 200, status.body);
    assert.deepEqual(status.json().items.map((item: { agentId: string }) => item.agentId), [id]);
    assert.equal(status.json().counts.paused, 1);
    const presets = await get('/presets', 'member', 'team-1');
    assert.equal(presets.statusCode, 200, presets.body);
    assert.deepEqual(presets.json().items, AGENT_PRESETS);
    const team2Status = await get('/status', 'member', 'team-2');
    assert.equal(team2Status.statusCode, 200, team2Status.body);
    if (mode === 'web') {
      assert.deepEqual(team2Status.json(), { items: [], counts: { offline: 0, idle: 0, working: 0, error: 0, paused: 0 } });
      assert.deepEqual((await get('', 'member', 'team-2')).json().items, []);
      for (const path of ['/status', '/presets']) {
        assert.equal((await get(path, 'other', 'team-1')).statusCode, 403);
        assert.equal((await get(path, 'member')).statusCode, 400);
        assert.equal((await app.inject({ url: '/api/agents' + path, headers: { ...headers, 'x-daex-team': 'team-1' } })).statusCode, 401);
      }
      assert.equal((await get('/' + id, 'member', 'team-1')).statusCode, 200);
      assert.equal((await get('/' + id, 'other', 'team-1')).statusCode, 403);
      assert.equal((await get('/unknown-instance', 'member', 'team-1')).statusCode, 404);
    } else {
      // 桌面同设备以设备为基准：切换团队或账号后，本设备智能体与状态保持可见可用。
      assert.deepEqual(team2Status.json().items.map((item: { agentId: string }) => item.agentId), [id]);
      assert.deepEqual((await get('', 'member', 'team-2')).json().items.map((item: { id: string }) => item.id), [id]);
      assert.deepEqual((await get('', 'other', 'team-2')).json().items.map((item: { id: string }) => item.id), [id]);
      assert.equal((await get('/' + id, 'other', 'team-2')).statusCode, 200);
      assert.equal((await get('/status', 'member')).statusCode, 200);
      assert.equal((await get('/presets', 'member')).statusCode, 200);
      assert.equal((await get('/unknown-instance', 'member', 'team-1')).statusCode, 404);
    }
  });
}

test('真实写路径：Viewer PATCH 403，Member 改他 team issue 404，Member 改本 team 成功', async (t) => {
  const { app, token } = await setup(t);
  const viewer = await app.inject({
    method: 'PATCH',
    url: '/api/issues/issue-1',
    headers: { ...headers, authorization: `Bearer ${token['viewer']}`, 'x-daex-team': 'team-1' },
    payload: { version: 1, title: 'viewer 改' },
  });
  assert.equal(viewer.statusCode, 403, viewer.body);

  const cross = await app.inject({
    method: 'PATCH',
    url: '/api/issues/issue-2',
    headers: { ...headers, authorization: `Bearer ${token['member']}`, 'x-daex-team': 'team-1' },
    payload: { version: 1, title: '跨团队改' },
  });
  assert.equal(cross.statusCode, 404, cross.body);

  const own = await app.inject({
    method: 'PATCH',
    url: '/api/issues/issue-1',
    headers: { ...headers, authorization: `Bearer ${token['member']}`, 'x-daex-team': 'team-1' },
    payload: { version: 1, title: 'member 改' },
  });
  assert.equal(own.statusCode, 200, own.body);
  assert.equal((own.json() as { title: string }).title, 'member 改');

  const del = await app.inject({
    method: 'DELETE',
    url: '/api/issues/issue-1',
    headers: { ...headers, authorization: `Bearer ${token['viewer']}`, 'x-daex-team': 'team-1' },
    payload: {},
  });
  assert.equal(del.statusCode, 403, del.body);
});

test('真实写路径审计：改 issue 后 audit 有 actor 与 before/after', async (t) => {
  const { app, token } = await setup(t);
  const patched = await app.inject({
    method: 'PATCH',
    url: '/api/issues/issue-1',
    headers: { ...headers, authorization: `Bearer ${token['member']}`, 'x-daex-team': 'team-1' },
    payload: { version: 1, title: '审计标题' },
  });
  assert.equal(patched.statusCode, 200, patched.body);

  const res = await app.inject({
    method: 'GET',
    url: '/api/authz/audit?resourceType=issue&resourceId=issue-1',
    headers: { authorization: `Bearer ${token['member']}`, 'x-daex-team': 'team-1' },
  });
  assert.equal(res.statusCode, 200, res.body);
  const items = (res.json() as { items: Array<Record<string, unknown>> }).items;
  assert.equal(items.length, 1);
  assert.equal(items[0]?.['action'], 'issue.update');
  assert.equal((items[0]?.['before'] as { title: string }).title, 'T');
  assert.equal((items[0]?.['after'] as { title: string }).title, '审计标题');
});

test('check/audit 身份：JWT 用户只能查自己的 team；伪造 body.userId 被拒', async (t) => {
  const { app, token } = await setup(t);
  const spoof = await app.inject({
    method: 'POST',
    url: '/api/authz/check',
    headers: { ...headers, authorization: `Bearer ${token['viewer']}` },
    payload: {
      teamId: 'team-1',
      resourceType: 'issue',
      resourceId: 'issue-1',
      action: 'write',
      userId: 'someone-else',
    },
  });
  assert.equal(spoof.statusCode, 403, spoof.body);

  const allowed = await check(
    app,
    { teamId: 'team-1', resourceType: 'issue', resourceId: 'issue-1', action: 'read' },
    token['viewer'],
  );
  assert.equal((allowed.json() as { allowed: boolean }).allowed, true);

  const deny = await check(
    app,
    { teamId: 'team-1', resourceType: 'issue', resourceId: 'issue-1', action: 'write' },
    token['viewer'],
  );
  assert.equal((deny.json() as { allowed: boolean }).allowed, false);

  const auditOtherTeam = await app.inject({
    method: 'GET',
    url: '/api/authz/audit?teamId=team-2',
    headers: { authorization: `Bearer ${token['member']}` },
  });
  assert.equal(auditOtherTeam.statusCode, 403, auditOtherTeam.body);
});

test('权限矩阵（强制写路径之外）：Admin/Owner 可删，Member 不可删', async (t) => {
  const { app, token } = await setup(t);
  for (const [label, expected] of [
    ['member', 403],
    ['admin', 204],
  ] as const) {
    const res = await app.inject({
      method: 'DELETE',
      url: '/api/issues/issue-1',
      headers: { ...headers, authorization: `Bearer ${token[label]}`, 'x-daex-team': 'team-1' },
      payload: {},
    });
    assert.equal(res.statusCode, expected, `${label}: ${res.body}`);
  }
});

test('统一中间件：JWT 读取 issue 也受控（Viewer 可读本 team，Member 跨 team 404）', async (t) => {
  const { app, token } = await setup(t);
  const viewerRead = await app.inject({
    method: 'GET',
    url: '/api/issues/issue-1',
    headers: { 'x-daex-token': AUTH, authorization: `Bearer ${token['viewer']}`, 'x-daex-team': 'team-1' },
  });
  assert.equal(viewerRead.statusCode, 200, viewerRead.body);

  const crossRead = await app.inject({
    method: 'GET',
    url: '/api/issues/issue-2',
    headers: { 'x-daex-token': AUTH, authorization: `Bearer ${token['member']}`, 'x-daex-team': 'team-1' },
  });
  assert.equal(crossRead.statusCode, 404, crossRead.body);

  // 带 team 头但无 JWT：fail-closed 401（旧静态 token 不能冒充团队）
  const noJwt = await app.inject({
    method: 'GET',
    url: '/api/issues/issue-1',
    headers: { 'x-daex-token': AUTH, 'x-daex-team': 'team-1' },
  });
  assert.equal(noJwt.statusCode, 401, noJwt.body);
  assert.equal(noJwt.json().error.message, '需要登录');
});

test('AND-3：身份推导团队、跨账号/伪造团队/吊销/移出拒绝，刷新不重复建号', async (t) => {
  const { app, handle, token, userId } = await setup(t);
  const actorHeaders = (accessToken: string, team?: string): Record<string, string> => ({
    ...headers,
    authorization: `Bearer ${accessToken}`,
    ...(team ? { 'x-daex-team': team } : {}),
  });
  const login = async (label: string, deviceId: string, userAgent: string) => {
    const res = await app.inject({
      method: 'POST',
      url: '/api/auth/login',
      headers: { ...headers, 'user-agent': userAgent },
      payload: { email: `${label}@example.com`, password: PASSWORD, deviceId },
    });
    assert.equal(res.statusCode, 200, res.body);
    return res.json() as {
      user: { id: string };
      tokens: { accessToken: string; refreshToken: string };
      teams: Array<{ id: string; name: string; role: string }>;
    };
  };
  const countUsers = (): number =>
    (handle.sqlite.prepare('SELECT COUNT(*) AS n FROM users').get() as { n: number }).n;

  // 1) 移动登录：deviceId 只作会话标签，teams 由服务端 membership 推导。
  const mobile = await login('member', 'android-install-1', 'DaxeAndroid/1.0 (Linux; Android 14; 2211133C)');
  assert.deepEqual(mobile.teams, [{ id: 'team-1', name: 'One', role: 'member' }]);
  assert.equal(mobile.user.id, userId['member']);

  const me = await app.inject({ url: '/api/auth/me', headers: actorHeaders(mobile.tokens.accessToken) });
  assert.equal(me.statusCode, 200, me.body);
  assert.deepEqual((me.json() as { teams: unknown }).teams, mobile.teams);

  const sessions = await app.inject({
    url: '/api/auth/sessions',
    headers: actorHeaders(mobile.tokens.accessToken),
  });
  assert.equal(sessions.statusCode, 200, sessions.body);
  const current = (sessions.json() as {
    items: Array<{ deviceId: string | null; platform: string; current?: boolean }>;
  }).items.find((item) => item.current);
  assert.ok(current);
  assert.equal(current.deviceId, 'android-install-1');
  assert.equal(current.platform, 'android');

  // 2) refresh 轮换：同一用户、同一设备绑定，不重复建用户；旧 refresh 重放 401。
  const usersBefore = countUsers();
  const refreshed = await app.inject({
    method: 'POST',
    url: '/api/auth/refresh',
    headers: { ...headers, 'user-agent': 'DaxeAndroid/1.0 (Linux; Android 14)' },
    payload: { refreshToken: mobile.tokens.refreshToken, deviceId: 'android-install-1' },
  });
  assert.equal(refreshed.statusCode, 200, refreshed.body);
  const rotated = refreshed.json() as {
    user: { id: string };
    tokens: { accessToken: string; refreshToken: string };
    teams: Array<{ id: string; name: string; role: string }>;
  };
  assert.equal(rotated.user.id, mobile.user.id);
  assert.deepEqual(rotated.teams, mobile.teams);
  assert.equal(countUsers(), usersBefore, 'refresh 不能创建新用户');

  // 刷新请求即使带别的 deviceId，也只更新会话踪迹，不改写登录时绑定的设备。
  const rebound = await app.inject({
    method: 'POST',
    url: '/api/auth/refresh',
    headers,
    payload: { refreshToken: rotated.tokens.refreshToken, deviceId: 'desktop-lab' },
  });
  assert.equal(rebound.statusCode, 200, rebound.body);
  const bound = rebound.json() as { tokens: { accessToken: string } };
  const afterRebind = await app.inject({
    url: '/api/auth/sessions',
    headers: actorHeaders(bound.tokens.accessToken),
  });
  const devices = (afterRebind.json() as { items: Array<{ deviceId: string | null }> }).items
    .map((item) => item.deviceId);
  assert.ok(devices.includes('android-install-1'));
  assert.ok(!devices.includes('desktop-lab'));

  const replay = await app.inject({
    method: 'POST',
    url: '/api/auth/refresh',
    headers,
    payload: { refreshToken: mobile.tokens.refreshToken },
  });
  assert.equal(replay.statusCode, 401, replay.body);
  assert.equal(countUsers(), usersBefore, '重放旧 refresh 不能创建新用户');

  // 3) 两个账号互不可读：列表按成员团队过滤，详情跨团队 404。
  const memberList = await app.inject({
    url: '/api/issues?limit=100',
    headers: actorHeaders(bound.tokens.accessToken),
  });
  assert.equal(memberList.statusCode, 200, memberList.body);
  assert.deepEqual(
    (memberList.json() as { items: Array<{ id: string }> }).items.map((item) => item.id),
    ['issue-1'],
  );
  const otherList = await app.inject({
    url: '/api/issues?limit=100',
    headers: actorHeaders(token['other'] as string),
  });
  assert.deepEqual(
    (otherList.json() as { items: Array<{ id: string }> }).items.map((item) => item.id),
    ['issue-2'],
  );
  const crossRead = await app.inject({
    url: '/api/issues/issue-2',
    headers: actorHeaders(bound.tokens.accessToken, 'team-1'),
  });
  assert.equal(crossRead.statusCode, 404, crossRead.body);
  const reverseCrossRead = await app.inject({
    url: '/api/issues/issue-1',
    headers: actorHeaders(token['other'] as string, 'team-2'),
  });
  assert.equal(reverseCrossRead.statusCode, 404, reverseCrossRead.body);

  // 4) 伪造 teamId：头或 body 指向别人的团队都必须拒绝，不能作为授权依据。
  const forgedHeader = await app.inject({
    url: '/api/issues/issue-1',
    headers: actorHeaders(bound.tokens.accessToken, 'team-2'),
  });
  assert.equal(forgedHeader.statusCode, 403, forgedHeader.body);
  const forgedHeaderCreate = await app.inject({
    method: 'POST',
    url: '/api/issues',
    headers: actorHeaders(bound.tokens.accessToken, 'team-2'),
    payload: { teamId: 'team-2', title: '伪造团队创建' },
  });
  assert.equal(forgedHeaderCreate.statusCode, 403, forgedHeaderCreate.body);
  const forgedBodyCreate = await app.inject({
    method: 'POST',
    url: '/api/issues',
    headers: actorHeaders(bound.tokens.accessToken, 'team-1'),
    payload: { teamId: 'team-2', title: '伪造 body 团队' },
  });
  assert.equal(forgedBodyCreate.statusCode, 403, forgedBodyCreate.body);

  // 5) 被移出团队后，同一 access token 立即失去该团队资源与团队列表。
  handle.sqlite
    .prepare('DELETE FROM memberships WHERE team_id = ? AND user_id = ?')
    .run('team-2', userId['other']);
  const removedRead = await app.inject({
    url: '/api/issues/issue-2',
    headers: actorHeaders(token['other'] as string, 'team-2'),
  });
  assert.equal(removedRead.statusCode, 403, removedRead.body);
  const removedTeams = await app.inject({
    url: '/api/teams',
    headers: actorHeaders(token['other'] as string),
  });
  assert.equal(removedTeams.statusCode, 200, removedTeams.body);
  assert.deepEqual((removedTeams.json() as { items: unknown[] }).items, []);
  const removedMe = await app.inject({
    url: '/api/auth/me',
    headers: actorHeaders(token['other'] as string),
  });
  assert.equal(removedMe.statusCode, 200, removedMe.body);
  assert.deepEqual((removedMe.json() as { teams: unknown[] }).teams, []);

  // 6) 按设备吊销：另一台设备吊销旧会话后，旧 access token 与资源请求都 401。
  const secondDevice = await login('member', 'android-install-2', 'DaxeAndroid/1.0 (Linux; Android 14)');
  const allSessions = await app.inject({
    url: '/api/auth/sessions',
    headers: actorHeaders(secondDevice.tokens.accessToken),
  });
  const firstSession = (allSessions.json() as {
    items: Array<{ id: string; deviceId: string | null; current?: boolean }>;
  }).items.find((item) => !item.current && item.deviceId === null);
  assert.ok(firstSession, '应能定位登录时未绑定设备的旧会话');
  const revoked = await app.inject({
    method: 'POST',
    url: '/api/auth/sessions/revoke',
    headers: actorHeaders(secondDevice.tokens.accessToken),
    payload: { sessionId: firstSession.id },
  });
  assert.equal(revoked.statusCode, 200, revoked.body);
  const revokedMe = await app.inject({
    url: '/api/auth/me',
    headers: actorHeaders(token['member'] as string),
  });
  assert.equal(revokedMe.statusCode, 401, revokedMe.body);
  const revokedIssue = await app.inject({
    url: '/api/issues/issue-1',
    headers: actorHeaders(token['member'] as string, 'team-1'),
  });
  assert.equal(revokedIssue.statusCode, 401, revokedIssue.body);
});
