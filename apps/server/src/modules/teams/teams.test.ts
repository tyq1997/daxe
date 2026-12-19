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
import { can, isValidPermissionMatrix } from './roles.ts';

const AUTH = 'teams-token';
const SECRET = 'teams-test-secret-0123456789-abcdefghij';

function setup(t: TestContext): { app: ReturnType<typeof buildApp>; handle: DbHandle; token: (userId: string) => string } {
  const dir = mkdtempSync(join(tmpdir(), 'daex-teams-'));
  const dbPath = join(dir, 'daex.db');
  const handle = openDatabase(dbPath);
  migrateDatabase(handle);
  const now = '2025-01-01T00:00:00.000Z';
  handle.sqlite.prepare("INSERT INTO teams (id, name, key) VALUES ('team-a','Team A','TA')").run();
  handle.sqlite.prepare("INSERT INTO teams (id, name, key) VALUES ('team-b','Team B','TB')").run();
  const users = [
    ['u-owner', 'owner@example.com'],
    ['u-admin', 'admin@example.com'],
    ['u-member', 'member@example.com'],
    ['u-viewer', 'viewer@example.com'],
    ['u-out', 'out@example.com'],
  ] as const;
  for (const [id, email] of users) {
    handle.sqlite
      .prepare(
        `INSERT INTO users (id, email, name, password_hash, created_at, updated_at)
         VALUES (?, ?, ?, 'x', ?, ?)`,
      )
      .run(id, email, id, now, now);
  }
  handle.sqlite
    .prepare(
      `INSERT INTO memberships (team_id, user_id, role, created_at, updated_at) VALUES
         ('team-a','u-owner','owner',?,?),
         ('team-a','u-admin','admin',?,?),
         ('team-a','u-member','member',?,?),
         ('team-a','u-viewer','viewer',?,?),
         ('team-b','u-owner','owner',?,?)`,
    )
    .run(now, now, now, now, now, now, now, now, now, now);

  // 真实 M7-1 会话 + access token（me() 会校验签名、会话、sub 与 user_id 一致）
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
    env: {
      AUTH_TOKEN: AUTH,
      LOG_LEVEL: 'silent',
      DAEX_DB_PATH: dbPath,
      DAEX_AUTH_SECRET: SECRET,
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
  return { app, handle, token };
}

const as = (token: string) => ({
  'x-daex-token': AUTH,
  authorization: `Bearer ${token}`,
  'content-type': 'application/json',
});
const asNoBody = (token: string) => ({ 'x-daex-token': AUTH, authorization: `Bearer ${token}` });

test('权限矩阵：四种角色各自的权限集且互相自洽', () => {
  assert.equal(isValidPermissionMatrix(), true);
  assert.equal(can('owner', 'owner.transfer'), true);
  assert.equal(can('admin', 'owner.transfer'), false);
  assert.equal(can('member', 'member.remove'), false);
  assert.equal(can('viewer', 'issue.write'), false);
  assert.equal(can(null, 'team.read'), false);
});

test('验收 1：邀请 → 接受 → 角色生效（且 token 一次性）', async (t) => {
  const { app, token } = setup(t);

  const invited = await app.inject({
    method: 'POST',
    url: '/api/teams/team-a/invites',
    headers: as(token('u-admin')),
    payload: { email: 'out@example.com', role: 'member' },
  });
  assert.equal(invited.statusCode, 201, invited.body);
  const { invite, token: inviteToken } = invited.json() as {
    invite: { id: string; role: string };
    token: string;
  };
  assert.equal(invite.role, 'member');
  assert.ok(inviteToken.length > 20);

  const accepted = await app.inject({
    method: 'POST',
    url: '/api/teams/invites/accept',
    headers: as(token('u-out')),
    payload: { token: inviteToken },
  });
  assert.equal(accepted.statusCode, 200, accepted.body);
  assert.deepEqual(accepted.json(), { teamId: 'team-a', role: 'member' });

  const members = await app.inject({
    method: 'GET',
    url: '/api/teams/team-a/members',
    headers: as(token('u-viewer')),
  });
  const ids = (members.json() as { items: Array<{ userId: string; role: string }> }).items;
  assert.equal(ids.find((item) => item.userId === 'u-out')?.role, 'member');

  const again = await app.inject({
    method: 'POST',
    url: '/api/teams/invites/accept',
    headers: as(token('u-out')),
    payload: { token: inviteToken },
  });
  assert.equal(again.statusCode, 410, again.body);

  const denied = await app.inject({
    method: 'DELETE',
    url: '/api/teams/team-a/members/u-viewer',
    headers: asNoBody(token('u-out')),
  });
  assert.equal(denied.statusCode, 403, denied.body);
});

test('验收 2：权限矩阵在 API 上生效（viewer/member/admin 的边界）', async (t) => {
  const { app, token } = setup(t);

  const viewerInvite = await app.inject({
    method: 'POST',
    url: '/api/teams/team-a/invites',
    headers: as(token('u-viewer')),
    payload: { email: 'x@example.com' },
  });
  assert.equal(viewerInvite.statusCode, 403);

  const memberInvite = await app.inject({
    method: 'POST',
    url: '/api/teams/team-a/invites',
    headers: as(token('u-member')),
    payload: { email: 'ok@example.com' },
  });
  assert.equal(memberInvite.statusCode, 201, memberInvite.body);

  const memberRemove = await app.inject({
    method: 'DELETE',
    url: '/api/teams/team-a/members/u-viewer',
    headers: asNoBody(token('u-member')),
  });
  assert.equal(memberRemove.statusCode, 403);

  const adminRemoveMember = await app.inject({
    method: 'DELETE',
    url: '/api/teams/team-a/members/u-member',
    headers: asNoBody(token('u-admin')),
  });
  assert.equal(adminRemoveMember.statusCode, 200, adminRemoveMember.body);

  const adminRemoveOwner = await app.inject({
    method: 'DELETE',
    url: '/api/teams/team-a/members/u-owner',
    headers: asNoBody(token('u-admin')),
  });
  assert.equal(adminRemoveOwner.statusCode, 409, adminRemoveOwner.body);

  const promoteSelf = await app.inject({
    method: 'PATCH',
    url: '/api/teams/team-a/members/u-admin',
    headers: as(token('u-admin')),
    payload: { role: 'owner' },
  });
  assert.equal(promoteSelf.statusCode, 400);
});

test('验收 3：Owner 不可被移除，只能转移所有权', async (t) => {
  const { app, token } = setup(t);

  const removeOwner = await app.inject({
    method: 'DELETE',
    url: '/api/teams/team-a/members/u-owner',
    headers: asNoBody(token('u-owner')),
  });
  assert.equal(removeOwner.statusCode, 409, removeOwner.body);
  assert.match(removeOwner.body, /OWNER_PROTECTED/);

  const transferred = await app.inject({
    method: 'POST',
    url: '/api/teams/team-a/transfer-owner',
    headers: as(token('u-owner')),
    payload: { userId: 'u-admin' },
  });
  assert.equal(transferred.statusCode, 200, transferred.body);

  const members = await app.inject({
    method: 'GET',
    url: '/api/teams/team-a/members',
    headers: as(token('u-admin')),
  });
  const byId = new Map(
    (members.json() as { items: Array<{ userId: string; role: string }> }).items.map((item) => [
      item.userId,
      item.role,
    ]),
  );
  assert.equal(byId.get('u-admin'), 'owner');
  assert.equal(byId.get('u-owner'), 'admin');

  const denied = await app.inject({
    method: 'POST',
    url: '/api/teams/team-a/transfer-owner',
    headers: as(token('u-owner')),
    payload: { userId: 'u-viewer' },
  });
  assert.equal(denied.statusCode, 403);
});

test('验收 4：跨团队隔离（真实身份，不是 header）', async (t) => {
  const { app, token } = setup(t);

  const listAsOutsider = await app.inject({
    method: 'GET',
    url: '/api/teams/team-a/members',
    headers: as(token('u-out')),
  });
  assert.equal(listAsOutsider.statusCode, 404, listAsOutsider.body);

  const inviteByOutsider = await app.inject({
    method: 'POST',
    url: '/api/teams/team-a/invites',
    headers: as(token('u-out')),
    payload: { email: 'x@example.com' },
  });
  assert.equal(inviteByOutsider.statusCode, 404);

  const inviteB = await app.inject({
    method: 'POST',
    url: '/api/teams/team-b/invites',
    headers: as(token('u-owner')),
    payload: { email: 'out@example.com', role: 'viewer' },
  });
  const { token: inviteToken } = inviteB.json() as { token: string };
  const accepted = await app.inject({
    method: 'POST',
    url: '/api/teams/invites/accept',
    headers: as(token('u-out')),
    payload: { token: inviteToken },
  });
  assert.equal(accepted.statusCode, 200);
  assert.equal((accepted.json() as { teamId: string }).teamId, 'team-b');

  const stillDenied = await app.inject({
    method: 'GET',
    url: '/api/teams/team-a/members',
    headers: as(token('u-out')),
  });
  assert.equal(stillDenied.statusCode, 404);
});

test('返工①：伪造 x-daex-user 不能冒充 owner（身份只认 access token）', async (t) => {
  const { app, token } = setup(t);

  // 用 outsider 的真实 token，同时伪造 x-daex-user: u-owner
  const forged = {
    'x-daex-token': AUTH,
    'x-daex-user': 'u-owner',
    authorization: `Bearer ${token('u-out')}`,
    'content-type': 'application/json',
  };
  const res = await app.inject({
    method: 'POST',
    url: '/api/teams/team-a/invites',
    headers: forged,
    payload: { email: 'hacked@example.com' },
  });
  assert.equal(res.statusCode, 404, res.body);

  // 完全没有 access token：即使带 x-daex-user 也 401
  const noToken = await app.inject({
    method: 'GET',
    url: '/api/teams/team-a/members',
    headers: { 'x-daex-token': AUTH, 'x-daex-user': 'u-owner' },
  });
  assert.equal(noToken.statusCode, 401, noToken.body);
});

test('返工②：团队创建/列表入口（创建者自动成为 owner）', async (t) => {
  const { app, token } = setup(t);

  const created = await app.inject({
    method: 'POST',
    url: '/api/teams',
    headers: as(token('u-out')),
    payload: { name: 'New Team', key: 'NT' },
  });
  assert.equal(created.statusCode, 201, created.body);
  const team = created.json() as { id: string; key: string };

  const mine = await app.inject({ method: 'GET', url: '/api/teams', headers: as(token('u-out')) });
  assert.equal(mine.statusCode, 200, mine.body);
  const roles = (mine.json() as { items: Array<{ id: string; role: string }> }).items;
  assert.equal(roles.find((item) => item.id === team.id)?.role, 'owner');

  // 新团队可见成员（自己）
  const members = await app.inject({
    method: 'GET',
    url: `/api/teams/${team.id}/members`,
    headers: as(token('u-out')),
  });
  assert.equal((members.json() as { items: unknown[] }).items.length, 1);
});

test('返工③：生产环境邀请不把 token 返回给调用方（只发邮件）', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'daex-teams-prod-'));
  const dbPath = join(dir, 'daex.db');
  const handle = openDatabase(dbPath);
  migrateDatabase(handle);
  const now = '2025-01-01T00:00:00.000Z';
  handle.sqlite.prepare("INSERT INTO teams (id, name, key) VALUES ('team-a','Team A','TA')").run();
  handle.sqlite
    .prepare(
      "INSERT INTO users (id, email, name, password_hash, created_at, updated_at) VALUES ('u-owner','owner@example.com','Owner','x',?,?)",
    )
    .run(now, now);
  handle.sqlite
    .prepare(
      "INSERT INTO memberships (team_id, user_id, role, created_at, updated_at) VALUES ('team-a','u-owner','owner',?,?)",
    )
    .run(now, now);
  const sessionId = 'sess-prod';
  handle.sqlite
    .prepare(
      `INSERT INTO sessions (id, user_id, refresh_hash, created_at, last_seen_at, expires_at)
       VALUES (?, 'u-owner', 'h', ?, ?, '2030-01-01T00:00:00.000Z')`,
    )
    .run(sessionId, now, now);
  const accessToken = signToken(
    { userId: 'u-owner', sessionId, type: 'access', ttlSeconds: 600 },
    SECRET,
  );

  const sent: Array<{ to: string; token: string }> = [];
  const app = buildApp({
    env: {
      AUTH_TOKEN: AUTH,
      NODE_ENV: 'production',
      LOG_LEVEL: 'silent',
      DAEX_DB_PATH: dbPath,
      DAEX_AUTH_SECRET: SECRET,
    },
    auth: {
      mailer: {
        async sendPasswordReset() {},
        async sendEmailVerification() {},
        async sendTeamInvite(mail) {
          sent.push({ to: mail.to, token: mail.token });
        },
      },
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

  const res = await app.inject({
    method: 'POST',
    url: '/api/teams/team-a/invites',
    headers: {
      'x-daex-token': AUTH,
      authorization: `Bearer ${accessToken}`,
      'content-type': 'application/json',
    },
    payload: { email: 'guest@example.com', role: 'member' },
  });
  assert.equal(res.statusCode, 201, res.body);
  const body = res.json() as { token?: string };
  assert.equal(body.token, undefined, '生产环境不得在响应里返回邀请 token');
  assert.equal(sent.length, 1, '应通过邮件发送邀请');
  assert.equal(sent[0]?.to, 'guest@example.com');
  assert.ok((sent[0]?.token.length ?? 0) > 20);
});

test('内置团队：显式开启时现有用户可见，重复启动不重复创建', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'daex-bootstrap-team-'));
  const dbPath = join(dir, 'daex.db');
  const handle = openDatabase(dbPath);
  migrateDatabase(handle);
  const now = '2025-01-01T00:00:00.000Z';
  handle.sqlite
    .prepare(
      `INSERT INTO users (id, email, name, password_hash, created_at, updated_at)
       VALUES ('u-boot', 'boot@example.com', 'boot', 'x', ?, ?)`,
    )
    .run(now, now);
  handle.sqlite
    .prepare(
      `INSERT INTO sessions (id, user_id, refresh_hash, created_at, last_seen_at, expires_at)
       VALUES ('sess-boot', 'u-boot', 'hash-boot', ?, ?, ?)`,
    )
    .run(now, now, '2030-01-01T00:00:00.000Z');
  const token = signToken({ userId: 'u-boot', sessionId: 'sess-boot', type: 'access', ttlSeconds: 3600 }, SECRET);

  const makeApp = () =>
    buildApp({
      env: {
        AUTH_TOKEN: AUTH,
        LOG_LEVEL: 'silent',
        DAEX_DB_PATH: dbPath,
        DAEX_AUTH_SECRET: SECRET,
        DAEX_BOOTSTRAP_DEFAULT_TEAM: '1',
      },
      dbHandle: handle,
    });

  handle.sqlite.prepare("INSERT INTO teams (id, name, key) VALUES ('existing-dcl', 'Existing', 'DCL')").run();
  const withExisting = makeApp();
  await withExisting.ready();
  await withExisting.close();
  assert.deepEqual(handle.sqlite.prepare('SELECT id FROM teams').all(), [{ id: 'existing-dcl' }]);
  handle.sqlite.prepare("DELETE FROM teams WHERE id = 'existing-dcl'").run();

  const app = makeApp();
  t.after(async () => {
    await app.close();
    closeDatabase(handle);
    try {
      rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
    } catch {
      /* Windows 句柄 */
    }
  });

  const res = await app.inject({ method: 'GET', url: '/api/teams', headers: asNoBody(token) });
  assert.equal(res.statusCode, 200, res.body);
  const items = (res.json() as { items: Array<{ id: string; name: string; key: string; role: string }> }).items;
  assert.deepEqual(items, [
    {
      id: 'team-dcl',
      name: 'daxe',
      key: 'DCL',
      triageEnabled: false,
      role: 'owner',
      // TAN-11005：团队列表附带层级与继承字段（新团队默认根团队、不继承）。
      parentTeamId: null,
      inheritStates: false,
      inheritCycles: false,
      inheritLabels: false,
    },
  ]);

  const second = makeApp();
  await second.close();
  const count = (
    handle.sqlite.prepare('SELECT COUNT(*) AS count FROM teams WHERE id = ?').get('team-dcl') as { count: number }
  ).count;
  assert.equal(count, 1);
});

test('PATCH /api/teams/:id：管理员可改名，团队标识和其他团队不变', async (t) => {
  const { app, handle, token } = setup(t);
  const team = () => handle.sqlite.prepare("SELECT id, name, key FROM teams WHERE id = 'team-a'").get() as {
    id: string;
    name: string;
    key: string;
  };
  const original = team();
  const otherTeam = () => handle.sqlite.prepare("SELECT id, name, key FROM teams WHERE id = 'team-b'").get();
  const otherOriginal = otherTeam();

  for (const [userId, status] of [['u-member', 403], ['u-viewer', 403], ['u-out', 404]] as const) {
    const denied = await app.inject({
      method: 'PATCH', url: '/api/teams/team-a', headers: as(token(userId)), payload: { name: '不可改名' },
    });
    assert.equal(denied.statusCode, status, denied.body);
  }
  const invalid = await app.inject({
    method: 'PATCH', url: '/api/teams/team-a', headers: as(token('u-owner')), payload: { name: '   ' },
  });
  assert.equal(invalid.statusCode, 400, invalid.body);
  assert.deepEqual(team(), original);

  const owner = as(token('u-owner'));
  const changed = await app.inject({
    method: 'PATCH', url: '/api/teams/team-a', headers: as(token('u-admin')), payload: { name: '  产品与设计  ' },
  });
  assert.equal(changed.statusCode, 200, changed.body);
  assert.deepEqual(changed.json(), { id: 'team-a', name: '产品与设计' });
  assert.deepEqual(team(), { ...original, name: '产品与设计' });
  assert.deepEqual(otherTeam(), otherOriginal);

  const list = await app.inject({ method: 'GET', url: '/api/teams', headers: owner });
  assert.equal(list.statusCode, 200, list.body);
  assert.equal(list.json().items.find((row: { id: string }) => row.id === 'team-a').name, '产品与设计');
  const audit = await app.inject({ method: 'GET', url: '/api/teams/team-a/audit', headers: owner });
  assert.equal(audit.statusCode, 200, audit.body);
  assert.ok(audit.json().items.some((entry: { action: string }) => entry.action === 'team.renamed'));
});
