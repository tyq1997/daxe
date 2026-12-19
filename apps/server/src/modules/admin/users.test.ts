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
  return login.json() as { user: { id: string; role: string }; tokens: { accessToken: string } };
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
