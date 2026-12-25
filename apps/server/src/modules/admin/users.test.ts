import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { buildApp } from '../../app.ts';
import { openDatabase } from '../../db/client.ts';
import { migrateDatabase } from '../../db/migrate.ts';
import type { Mailer } from '../auth/mailer.ts';

const AUTH = 'admin-test-token';
const SECRET = 'admin-test-secret-0123456789abcdef';
const BOOTSTRAP_EMAIL = 'admin@example.com';
const verificationTokensByApp = new WeakMap<object, string[]>();

function setup(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'daex-admin-'));
  const path = join(dir, 'daex.db');
  const verificationTokens: string[] = [];
  const mailer: Mailer = {
    async sendPasswordReset() {},
    async sendEmailVerification(mail) {
      verificationTokens.push(mail.token);
    },
  };
  const app = buildApp({
    env: {
      AUTH_TOKEN: AUTH,
      DAEX_DB_PATH: path,
      LOG_LEVEL: 'silent',
      DAEX_AUTH_SECRET: SECRET,
      DAEX_ADMIN_EMAILS: BOOTSTRAP_EMAIL,
    },
    auth: { mailer },
  });
  verificationTokensByApp.set(app, verificationTokens);
  t.after(async () => {
    await app.close();
    try {
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    } catch {
      // Windows 句柄延迟
    }
  });
  return { app, path, dir };
}

const PASSWORD = 'Password123!';

test('问题反馈只允许登录用户提交，管理员可筛选和处理，普通用户不能查看或修改', async t => {
  const { app } = setup(t);
  const headers = (token: string) => ({ authorization: 'Bearer ' + token });
  const user = headers((await register(app, 'reporter@example.com', 'Reporter')).tokens.accessToken);
  const admin = headers((await register(app, BOOTSTRAP_EMAIL, 'Admin')).tokens.accessToken);
  const url = '/api/feedback';
  const payload = { title: '  Queue  ', description: 'No tasks after reload' };
  assert.equal((await app.inject({ method: 'POST', url, payload })).statusCode, 401);
  assert.equal((await app.inject({ method: 'POST', url, headers: user, payload: { ...payload, title: ' ' } })).statusCode, 400);
  const sent = await app.inject({ method: 'POST', url, headers: user, payload });
  assert.equal(sent.statusCode, 201, sent.body);
  const inbox = '/api/admin/feedback';
  const patch = { method: 'PATCH' as const, url: inbox + '/' + sent.json().id, payload: { status: 'resolved' } };
  assert.equal((await app.inject({ url: inbox, headers: user })).statusCode, 403);
  assert.equal((await app.inject({ ...patch, headers: user })).statusCode, 403);
  const list = await app.inject({ url: inbox + '?status=open', headers: admin });
  assert.equal(list.json().items[0].title, 'Queue');
  assert.equal(list.json().items[0].email, 'reporter@example.com');
  assert.equal((await app.inject({ ...patch, headers: admin })).statusCode, 200);
  assert.equal((await app.inject({ url: inbox + '?status=open', headers: admin })).json().items.length, 0);
  assert.equal((await app.inject({ url: inbox + '?status=resolved', headers: admin })).json().items.length, 1);
});

async function register(app: ReturnType<typeof buildApp>, email: string, name: string) {
  const response = await app.inject({
    method: 'POST',
    url: '/api/auth/register',
    payload: { email, name, password: PASSWORD },
  });
  assert.equal(response.statusCode, 201, response.body);
  const registered = response.json() as { user: { id: string; role: string }; verificationRequired: boolean };
  assert.equal(registered.verificationRequired, true);
  const code = verificationTokensByApp.get(app)?.pop();
  assert.ok(code);
  const verified = await app.inject({
    method: 'POST',
    url: '/api/auth/email/verify',
    payload: { email, code },
  });
  assert.equal(verified.statusCode, 200, verified.body);
  const login = await app.inject({
    method: 'POST',
    url: '/api/auth/login',
    payload: { email, password: PASSWORD },
  });
  assert.equal(login.statusCode, 200, login.body);
  return login.json() as { user: { id: string; role: string }; tokens: { accessToken: string; refreshToken: string } };
}

test('桌面反馈使用云端会话，脱敏后转发，不在本机伪造回执', async t => {
  const { path } = setup(t);
  let sent = '';
  const receipt = '25a14f96-77ef-410a-9699-2a51dbef9c04';
  const { CloudTokenManager } = await import('../auth/cloud-session.ts');
  const cloudSession = new CloudTokenManager({ centralBase: 'https://example.com' });
  cloudSession.requestWithAuth = async (url, init) => {
    assert.equal(url, '/api/feedback');
    sent = String(init?.body);
    return Response.json({ id: receipt }, { status: 201 });
  };
  const app = buildApp({ env: { AUTH_TOKEN: AUTH, DAEX_DB_PATH: path, NODE_ENV: 'test', LOG_LEVEL: 'silent',
    ELECTRON_RUN_AS_NODE: '1', DAEX_AUTH_API_BASE_URL: 'https://example.com' }, auth: { cloudSession } });
  t.after(() => app.close());
  const req = { method: 'POST' as const, url: '/api/feedback',
    payload: { title: 'Bug', description: 'token=demo-secret' } };
  assert.equal((await app.inject(req)).statusCode, 401);
  assert.equal(sent, '');
  const headers = { 'x-daex-token': AUTH };
  const response = await app.inject({ ...req, headers });
  assert.equal(response.statusCode, 201, response.body);
  assert.equal(response.json().id, receipt);
  assert.equal(JSON.parse(sent).description, 'token=***');
  cloudSession.requestWithAuth = async () => Response.json({}, { status: 500 });
  assert.equal((await app.inject({ ...req, headers })).statusCode, 502);
});

test('后台用户管理：仅真实 admin JWT；静态 token/普通用户拒绝；搜索/角色/禁用/重置/删除', async (t) => {
  const { app, path } = setup(t);
  const admin = await register(app, BOOTSTRAP_EMAIL, 'Admin');
  const alice = await register(app, 'alice@example.com', 'Alice');
  assert.equal(admin.user.role, 'user', '注册默认普通用户；由 DAEX_ADMIN_EMAILS 引导提升');

  // 无凭证 401
  const anonymous = await app.inject({ method: 'GET', url: '/api/admin/users' });
  assert.equal(anonymous.statusCode, 401, anonymous.body);

  // dashboard 静态 token 不再拥有后台权限
  const staticToken = await app.inject({
    method: 'GET',
    url: '/api/admin/users',
    headers: { 'x-daex-token': AUTH },
  });
  assert.equal(staticToken.statusCode, 401, staticToken.body);

  // 普通用户 403
  const denied = await app.inject({
    method: 'GET',
    url: '/api/admin/users',
    headers: { authorization: `Bearer ${alice.tokens.accessToken}` },
  });
  assert.equal(denied.statusCode, 403, denied.body);

  // DAEX_ADMIN_EMAILS 引导的 admin 用户可访问
  const list = await app.inject({
    method: 'GET',
    url: '/api/admin/users?q=alice',
    headers: { authorization: `Bearer ${admin.tokens.accessToken}` },
  });
  assert.equal(list.statusCode, 200, list.body);
  const listed = list.json() as { items: Array<{ id: string; email: string; role: string }>; total: number };
  assert.equal(listed.total, 1);
  assert.equal(listed.items[0]?.email, 'alice@example.com');
  assert.equal(listed.items[0]?.role, 'user');

  // 提升 Alice 为管理员
  const promoted = await app.inject({
    method: 'PATCH',
    url: `/api/admin/users/${alice.user.id}`,
    headers: { authorization: `Bearer ${admin.tokens.accessToken}` },
    payload: { role: 'admin' },
  });
  assert.equal(promoted.statusCode, 200, promoted.body);
  assert.equal((promoted.json() as { user: { role: string } }).user.role, 'admin');

  // 用 Alice 的新管理员身份可访问
  const asAdmin = await app.inject({
    method: 'GET',
    url: '/api/admin/users',
    headers: { authorization: `Bearer ${alice.tokens.accessToken}` },
  });
  assert.equal(asAdmin.statusCode, 200, asAdmin.body);

  // 不能禁用/降级自己
  const selfDisable = await app.inject({
    method: 'PATCH',
    url: `/api/admin/users/${admin.user.id}`,
    headers: { authorization: `Bearer ${admin.tokens.accessToken}` },
    payload: { disabled: true },
  });
  assert.equal(selfDisable.statusCode, 400, selfDisable.body);

  // 禁用 Alice 后登录 403 ACCOUNT_DISABLED，旧 token /me 401
  const disabled = await app.inject({
    method: 'PATCH',
    url: `/api/admin/users/${alice.user.id}`,
    headers: { authorization: `Bearer ${admin.tokens.accessToken}` },
    payload: { disabled: true, reason: '测试禁用' },
  });
  assert.equal(disabled.statusCode, 200, disabled.body);
  const login = await app.inject({
    method: 'POST',
    url: '/api/auth/login',
    payload: { email: 'alice@example.com', password: PASSWORD },
  });
  assert.equal(login.statusCode, 403, login.body);
  assert.equal((login.json() as { error: { code: string } }).error.code, 'ACCOUNT_DISABLED');
  const me = await app.inject({
    method: 'GET',
    url: '/api/auth/me',
    headers: { authorization: `Bearer ${alice.tokens.accessToken}` },
  });
  assert.equal(me.statusCode, 401);

  // 启用后重置密码：返回一次性临时密码，旧密码失效
  const enabled = await app.inject({
    method: 'PATCH',
    url: `/api/admin/users/${alice.user.id}`,
    headers: { authorization: `Bearer ${admin.tokens.accessToken}` },
    payload: { disabled: false },
  });
  assert.equal(enabled.statusCode, 200, enabled.body);
  const reset = await app.inject({
    method: 'POST',
    url: `/api/admin/users/${alice.user.id}/reset-password`,
    headers: { authorization: `Bearer ${admin.tokens.accessToken}` },
  });
  assert.equal(reset.statusCode, 200, reset.body);
  const temp = (reset.json() as { temporaryPassword: string }).temporaryPassword;
  assert.ok(temp.length >= 12);

  const oldLogin = await app.inject({
    method: 'POST',
    url: '/api/auth/login',
    payload: { email: 'alice@example.com', password: PASSWORD },
  });
  assert.equal(oldLogin.statusCode, 401);
  const newLogin = await app.inject({
    method: 'POST',
    url: '/api/auth/login',
    payload: { email: 'alice@example.com', password: temp },
  });
  assert.equal(newLogin.statusCode, 200, newLogin.body);

  // 删除用户：普通用户无权删除；admin 删除后登录/列表均消失；不能删除自己
  const bob = await register(app, 'bob@example.com', 'Bob');
  const deniedDelete = await app.inject({
    method: 'DELETE',
    url: `/api/admin/users/${alice.user.id}`,
    headers: { authorization: `Bearer ${bob.tokens.accessToken}` },
  });
  assert.equal(deniedDelete.statusCode, 403, deniedDelete.body);

  const deleted = await app.inject({
    method: 'DELETE',
    url: `/api/admin/users/${bob.user.id}`,
    headers: { authorization: `Bearer ${admin.tokens.accessToken}` },
  });
  assert.equal(deleted.statusCode, 200, deleted.body);
  assert.equal((deleted.json() as { deleted: boolean }).deleted, true);
  const afterDelete = await app.inject({
    method: 'GET',
    url: '/api/admin/users?q=bob',
    headers: { authorization: `Bearer ${admin.tokens.accessToken}` },
  });
  assert.equal(afterDelete.statusCode, 200, afterDelete.body);
  assert.equal((afterDelete.json() as { total: number }).total, 0);
  const deletedLogin = await app.inject({
    method: 'POST',
    url: '/api/auth/login',
    payload: { email: 'bob@example.com', password: PASSWORD },
  });
  assert.equal(deletedLogin.statusCode, 401, deletedLogin.body);
  const selfDelete = await app.inject({
    method: 'DELETE',
    url: `/api/admin/users/${admin.user.id}`,
    headers: { authorization: `Bearer ${admin.tokens.accessToken}` },
  });
  assert.equal(selfDelete.statusCode, 400, selfDelete.body);
  assert.equal((selfDelete.json() as { error: { code: string } }).error.code, 'SELF_FORBIDDEN');

  // 清理：确认迁移后的 role 列真实存在
  const handle = openDatabase(path);
  migrateDatabase(handle);
  const columns = handle.sqlite.prepare('PRAGMA table_info(users)').all() as Array<{ name: string }>;
  assert.ok(columns.some((column) => column.name === 'role'));
  assert.ok(columns.some((column) => column.name === 'disabled_at'));

  // 审计：角色/禁用/重置都记录 actor、before/after
  const audit = handle.sqlite
    .prepare("SELECT action, actor_id, before_json, after_json FROM audit_log WHERE resource_type = 'user' ORDER BY created_at")
    .all() as Array<{ action: string; actor_id: string; before_json: string; after_json: string }>;
  assert.ok(audit.some((row) => row.action === 'admin.user.update' && row.actor_id === admin.user.id));
  assert.ok(audit.some((row) => row.action === 'admin.user.reset_password' && row.actor_id === admin.user.id));
  assert.ok(audit.some((row) => row.action === 'admin.user.delete' && row.actor_id === admin.user.id));
  const promoteAudit = audit.find((row) => row.action === 'admin.user.update' && JSON.parse(row.after_json).role === 'admin');
  assert.ok(promoteAudit, '应有提升角色的 before/after 审计');
  assert.equal(JSON.parse(promoteAudit.before_json).role, 'user');
  handle.sqlite.close();
});

test('后台统计接口：鉴权 401/403/200，返回在线用户数、用户总数、日活与近 7 日趋势', async (t) => {
  const { app, path } = setup(t);
  const admin = await register(app, BOOTSTRAP_EMAIL, 'Admin');
  const alice = await register(app, 'alice-stats@example.com', 'Alice');

  assert.equal((await app.inject({ method: 'GET', url: '/api/admin/stats' })).statusCode, 401);
  assert.equal(
    (await app.inject({ method: 'GET', url: '/api/admin/stats', headers: { authorization: `Bearer ${alice.tokens.accessToken}` } })).statusCode,
    403,
  );

  // 触发 admin 引导提升
  const usersRes = await app.inject({
    method: 'GET',
    url: '/api/admin/users',
    headers: { authorization: `Bearer ${admin.tokens.accessToken}` },
  });
  assert.equal(usersRes.statusCode, 200);

  // 模拟一个在线设备心跳归属给 alice
  const handle = openDatabase(path);
  migrateDatabase(handle);
  const nowIso = new Date().toISOString();
  try {
    handle.sqlite.prepare(
      `INSERT INTO devices (id, name, public_key, fingerprint, token_hash, status, owner_id, paired_at, last_seen_at, created_at)
       VALUES (?, ?, ?, ?, ?, 'online', ?, ?, ?, ?)`,
    ).run('dev-stats-1', 'Test Device', 'pk-1', 'fp-1', 'th-1', alice.user.id, nowIso, nowIso, nowIso);
  } finally {
    handle.sqlite.close();
  }

  const res = await app.inject({
    method: 'GET',
    url: '/api/admin/stats',
    headers: { authorization: `Bearer ${admin.tokens.accessToken}` },
  });
  assert.equal(res.statusCode, 200, res.body);
  const stats = res.json() as {
    total: number;
    active: number;
    admins: number;
    newToday: number;
    onlineUsers: number;
    onlineSessions: number;
    onlineDevices: number;
    onlineWindowMinutes: number;
    onlineUserList: Array<{
      id: string;
      email: string;
      name: string;
      role: 'user' | 'admin';
      sessionActive: boolean;
      deviceOnline: boolean;
      sessionCount: number;
      deviceCount: number;
      lastActiveAt: string | null;
    }>;
    dau: number;
    wau: number;
    timezone: string;
    trend7d: Array<{ date: string; label: string; dau: number; isToday: boolean }>;
  };
  assert.equal(stats.total, 3);
  assert.equal(stats.active, 3);
  assert.equal(stats.admins, 1);
  assert.equal(stats.newToday, 3);
  assert.equal(stats.onlineUsers, 1);
  assert.equal(stats.onlineSessions, 1);
  assert.equal(stats.onlineDevices, 1);
  assert.equal(stats.onlineWindowMinutes, 15);
  assert.equal(stats.onlineUserList.length, 1);
  assert.equal(
    stats.onlineUserList.some((item) => item.id === admin.user.id),
    false,
    '在线用户统计与明细应剔除管理员',
  );
  const aliceOnline = stats.onlineUserList.find((item) => item.id === alice.user.id);
  assert.ok(aliceOnline, '在线用户明细应包含设备在线的 alice');
  assert.equal(aliceOnline.email, 'alice-stats@example.com');
  assert.equal(aliceOnline.deviceOnline, true);
  assert.equal(aliceOnline.deviceCount, 1);
  assert.equal(stats.dau, 1);
  assert.equal(stats.wau, 1);
  assert.equal(stats.timezone, 'Asia/Shanghai');
  assert.equal(stats.trend7d.length, 7);
  assert.equal(stats.trend7d[6]?.isToday, true);
  assert.equal(stats.trend7d[6]?.dau, 1);
});

test('user_daily_activity 跨日独立保留历史日活且统一剔除管理员', async (t) => {
  const { app, path } = setup(t);
  const { recordUserDailyActivity } = await import('../auth/activity.ts');
  const admin = await register(app, BOOTSTRAP_EMAIL, 'Admin');
  const alice = await register(app, 'alice-dau@example.com', 'Alice Dau');

  // 触发 admin 引导提升
  await app.inject({
    method: 'GET',
    url: '/api/admin/users',
    headers: { authorization: `Bearer ${admin.tokens.accessToken}` },
  });

  const yesterdayMs = Date.now() - 86_400_000;
  const handle = openDatabase(path);
  migrateDatabase(handle);
  recordUserDailyActivity(handle.sqlite, alice.user.id, yesterdayMs, 'session');
  recordUserDailyActivity(handle.sqlite, admin.user.id, yesterdayMs, 'session');
  handle.sqlite.close();

  // 今日 alice 再次刷新会话（会覆盖 sessions.last_seen_at 与 users.last_login_at 到今天）
  const refreshRes = await app.inject({
    method: 'POST',
    url: '/api/auth/refresh',
    payload: { refreshToken: alice.tokens.refreshToken },
  });
  assert.equal(refreshRes.statusCode, 200, refreshRes.body);

  const res = await app.inject({
    method: 'GET',
    url: '/api/admin/stats',
    headers: { authorization: `Bearer ${admin.tokens.accessToken}` },
  });
  assert.equal(res.statusCode, 200, res.body);
  const stats = res.json() as {
    dau: number;
    wau: number;
    trend7d: Array<{ date: string; dau: number; isToday: boolean }>;
  };
  assert.equal(stats.trend7d[5]?.dau, 1, '昨天日活不应被今日活跃覆盖，且应剔除管理员');
  assert.equal(stats.trend7d[6]?.dau, 1, '今天日活应仅计普通用户 alice');
  assert.equal(stats.dau, 1);
  assert.equal(stats.wau, 1, 'WAU 跨天去重后应为 1（剔除管理员）');
});

test('打开软件刷新/恢复会话及设备活跃都会更新最近登录时间', async (t) => {
  const { app, path } = setup(t);
  const admin = await register(app, BOOTSTRAP_EMAIL, 'Admin');
  const alice = await register(app, 'alice-touch@example.com', 'Alice Touch');

  const oldIso = new Date(Date.now() - 10 * 60_000).toISOString();
  const handle = openDatabase(path);
  migrateDatabase(handle);
  handle.sqlite.prepare('UPDATE users SET last_login_at = ?, updated_at = ? WHERE id = ?').run(oldIso, oldIso, alice.user.id);
  handle.sqlite.prepare('UPDATE sessions SET last_seen_at = ? WHERE user_id = ?').run(oldIso, alice.user.id);
  handle.sqlite.close();

  // 1) GET /api/auth/me 恢复会话（距上次 >= 60s）应同时刷新 last_login_at 和 sessions.last_seen_at
  const meRes = await app.inject({
    method: 'GET',
    url: '/api/auth/me',
    headers: { authorization: `Bearer ${alice.tokens.accessToken}` },
  });
  assert.equal(meRes.statusCode, 200, meRes.body);
  const meLastLogin = (meRes.json() as { user: { lastLoginAt: string | null } }).user.lastLoginAt;
  assert.ok(meLastLogin && Date.parse(meLastLogin) > Date.parse(oldIso), 'me() 应刷新 users.last_login_at');

  const handleAfterMe = openDatabase(path);
  const sessionRow = handleAfterMe.sqlite
    .prepare('SELECT last_seen_at FROM sessions WHERE user_id = ?')
    .get(alice.user.id) as { last_seen_at: string };
  assert.ok(Date.parse(sessionRow.last_seen_at) > Date.parse(oldIso), 'me() 应刷新 sessions.last_seen_at');
  handleAfterMe.sqlite.close();

  // 2) POST /api/auth/refresh 应推进 users.last_login_at
  const olderIso = new Date(Date.now() - 20 * 60_000).toISOString();
  const handleBeforeRefresh = openDatabase(path);
  handleBeforeRefresh.sqlite.prepare('UPDATE users SET last_login_at = ? WHERE id = ?').run(olderIso, alice.user.id);
  handleBeforeRefresh.sqlite.prepare('UPDATE sessions SET last_seen_at = ? WHERE user_id = ?').run(olderIso, alice.user.id);
  handleBeforeRefresh.sqlite.close();

  const refreshRes = await app.inject({
    method: 'POST',
    url: '/api/auth/refresh',
    payload: { refreshToken: alice.tokens.refreshToken },
  });
  assert.equal(refreshRes.statusCode, 200, refreshRes.body);
  const refreshLastLogin = (refreshRes.json() as { user: { lastLoginAt: string | null } }).user.lastLoginAt;
  assert.ok(refreshLastLogin && Date.parse(refreshLastLogin) > Date.parse(olderIso), 'refresh() 应推进 users.last_login_at');

  // 3) GET /api/admin/users 对历史记录取 users.last_login_at / sessions.last_seen_at / devices.last_seen_at 最大值
  const baseOld = new Date(Date.now() - 60 * 60_000).toISOString();
  const devLatest = new Date(Date.now() - 2 * 60_000).toISOString();
  const handleDev = openDatabase(path);
  handleDev.sqlite.prepare('UPDATE users SET last_login_at = ? WHERE id = ?').run(baseOld, alice.user.id);
  handleDev.sqlite.prepare('UPDATE sessions SET last_seen_at = ? WHERE user_id = ?').run(baseOld, alice.user.id);
  handleDev.sqlite.prepare(
    `INSERT INTO devices (id, name, public_key, fingerprint, token_hash, status, owner_id, paired_at, last_seen_at, created_at)
     VALUES (?, ?, ?, ?, ?, 'online', ?, ?, ?, ?)`,
  ).run('dev-touch-1', 'Alice Laptop', 'pk-touch-1', 'fp-touch-1', 'th-touch-1', alice.user.id, baseOld, devLatest, baseOld);
  handleDev.sqlite.close();

  const listRes = await app.inject({
    method: 'GET',
    url: '/api/admin/users?q=alice-touch',
    headers: { authorization: `Bearer ${admin.tokens.accessToken}` },
  });
  assert.equal(listRes.statusCode, 200, listRes.body);
  const items = (listRes.json() as { items: Array<{ lastLoginAt: string | null }> }).items;
  assert.equal(items.length, 1);
  assert.equal(items[0]?.lastLoginAt, devLatest, '列表接口应返回三者中的最新活跃时间');
});
