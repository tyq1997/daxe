import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { buildApp } from '../../app.ts';
import type { EmailVerificationMail, Mailer, PasswordResetMail } from './mailer.ts';
import { signToken } from './tokens.ts';
import { closeDatabase, openDatabase } from '../../db/client.ts';
import { migrateDatabase } from '../../db/migrate.ts';
import { TeamsService } from '../teams/service.ts';
import { CloudTokenManager, MemoryCloudSessionBridge } from './cloud-session.ts';

const AUTH = 'test-token';
const SECRET = 'auth-test-secret-0123456789abcdef';

function tempDb(t: TestContext): string {
  const dir = mkdtempSync(join(tmpdir(), 'daex-auth-'));
  t.after(() => {
    try {
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    } catch {
      // Windows 句柄延迟
    }
  });
  return join(dir, 'daex.db');
}

interface CapturedMail extends PasswordResetMail {
  resetUrl?: string;
}

const verificationTokens = new WeakMap<object, string[]>();
const verificationTokensByApp = new WeakMap<object, string[]>();

function fakeMailer(): {
  mailer: Mailer;
  mails: CapturedMail[];
  verificationMails: EmailVerificationMail[];
} {
  const mails: CapturedMail[] = [];
  const verificationMails: EmailVerificationMail[] = [];
  const mailer: Mailer = {
    async sendPasswordReset(mail) {
      mails.push(mail);
    },
    async sendEmailVerification(mail) {
      verificationMails.push(mail);
    },
  };
  verificationTokens.set(mailer, []);
  const originalSend = mailer.sendEmailVerification;
  mailer.sendEmailVerification = async (mail) => {
    await originalSend(mail);
    verificationTokens.get(mailer)?.push(mail.token);
  };
  return {
    mails,
    verificationMails,
    mailer,
  };
}

function appWith(t: TestContext, extra: Parameters<typeof buildApp>[0] = {}) {
  const path = tempDb(t);
  const fallbackMailer = fakeMailer();
  const selectedMailer = extra.auth?.mailer ?? fallbackMailer.mailer;
  const app = buildApp({
    env: { AUTH_TOKEN: AUTH, DAEX_DB_PATH: path, LOG_LEVEL: 'silent', DAEX_AUTH_SECRET: SECRET },
    ...extra,
    auth: { ...extra.auth, mailer: selectedMailer },
  });
  verificationTokensByApp.set(app, verificationTokens.get(selectedMailer) ?? []);
  return app;
}

const creds = { email: 'alice@example.com', name: 'Alice', password: 'Passw0rd!' };

test('桌面账号无团队时可使用个人入口，团队资源保持隔离', async (t) => {
  const path = tempDb(t);
  const handle = openDatabase(path);
  migrateDatabase(handle);
  const now = new Date().toISOString();
  handle.sqlite.prepare(`INSERT INTO users (id, email, name, password_hash, created_at, updated_at)
    VALUES ('legacy-user', 'legacy@example.com', 'Legacy', 'unused', ?, ?)`).run(now, now);
  const teams = new TeamsService(handle);
  teams.ensureDefaultTeam();
  assert.ok(handle.sqlite.prepare("SELECT 1 FROM teams WHERE id = 'team-dcl'").get());
  const app = appWith(t, {
    dbHandle: handle,
    env: { AUTH_TOKEN: AUTH, DAEX_DB_PATH: path, LOG_LEVEL: 'silent', DAEX_AUTH_SECRET: SECRET,
      NODE_ENV: 'production', ELECTRON_RUN_AS_NODE: '1' },
  });
  t.after(async () => { await app.close(); closeDatabase(handle); });
  assert.equal(handle.sqlite.prepare("SELECT 1 FROM teams WHERE id = 'team-dcl'").get(), undefined);
  const otherTeam = teams.createTeam('legacy-user', { name: 'Other team', key: 'OT' });
  const staticHeaders = { 'x-daex-token': AUTH };
  const { tokens } = await registerVerified(app, creds, staticHeaders);
  const headers = { ...staticHeaders, authorization: `Bearer ${tokens.accessToken}` };
  const withoutTeam = await app.inject({ url: '/api/teams', headers });
  assert.deepEqual(withoutTeam.json(), { items: [] });
  for (const url of ['/api/issues', '/api/inbox', '/api/initiatives', '/api/projects',
    '/api/agents', '/api/agents/presets', '/api/agents/status', '/api/kb/collections']) {
    const res = await app.inject({ url, headers });
    assert.equal(res.statusCode, 200, `${url}: ${res.body}`);
  }
  const personalAgent = await app.inject({
    method: 'POST', url: '/api/agents', headers, payload: {
      name: 'Personal Codex', adapterType: 'codex', command: 'codex', args: ['exec'],
    },
  });
  assert.equal(personalAgent.statusCode, 201, personalAgent.body);
  const detail = await app.inject({ url: `/api/agents/${personalAgent.json().id}`, headers });
  assert.equal(detail.statusCode, 200, detail.body);
  const noTeamAction = await app.inject({ method: 'POST', url: '/api/onboarding/issue', headers, payload: { title: 'New' } });
  assert.equal(noTeamAction.statusCode, 400);
  const foreignTeam = await app.inject({
    method: 'POST', url: '/api/issues', headers: { ...headers, 'x-daex-team': otherTeam.id },
    payload: { title: 'New', teamId: otherTeam.id },
  });
  assert.equal(foreignTeam.statusCode, 403);
  const workspace = await app.inject({
    method: 'POST', url: '/api/onboarding/workspace', headers, payload: { path: 'relative' },
  });
  assert.match(workspace.json().error.message, /绝对路径/);
});

test('使用官网认证的桌面预览将发码请求转交官网', async (t) => {
  const mail = fakeMailer();
  const app = appWith(t, {
    env: { AUTH_TOKEN: AUTH, DAEX_DB_PATH: tempDb(t), LOG_LEVEL: 'silent', DAEX_AUTH_SECRET: SECRET,
      DAEX_AUTH_API_BASE_URL: 'https://www.daxe.online' },
    auth: { mailer: mail.mailer },
  });
  t.after(() => app.close());
  const proxy = t.mock.method(globalThis, 'fetch', async (url: string, options: RequestInit) => {
    assert.equal(url, 'https://www.daxe.online/api/auth/register/request-code');
    assert.equal(options.method, 'POST');
    assert.deepEqual(JSON.parse(String(options.body)), { email: creds.email });
    return Response.json({ ok: true });
  });
  const sent = await app.inject({
    method: 'POST', url: '/api/auth/register/request-code', payload: { email: creds.email },
  });
  assert.equal(sent.statusCode, 200, sent.body);
  assert.deepEqual(sent.json(), { ok: true });
  assert.equal(proxy.mock.callCount(), 1);
  assert.equal(mail.verificationMails.length, 0);

  const guest = await app.inject({ url: '/api/auth/me' });
  assert.equal(guest.statusCode, 401);
  assert.equal(guest.json().error.message, '需要登录');
});

test('验证码可只凭邮箱请求，验证后完成注册并登录', async (t) => {
  const { mailer, verificationMails } = fakeMailer();
  const app = appWith(t, { auth: { mailer } });
  t.after(async () => app.close());
  const post = (path: string, payload: object) => app.inject({
    method: 'POST', url: `/api/auth/${path}`,
    headers: { 'x-daex-token': AUTH }, payload,
  });
  const login = { email: creds.email, password: creds.password };
  const request = await post('register/request-code', { email: creds.email.toUpperCase() });
  assert.equal(request.statusCode, 200, request.body);
  assert.deepEqual(request.json(), { ok: true });
  assert.equal(verificationMails[0]?.to, creds.email);
  const code = verificationMails[0]!.token;
  assert.match(code, /^\d{6}$/);
  assert.equal((await post('login', login)).statusCode, 401);
  assert.equal((await post('register/request-code', { email: creds.email })).statusCode, 429);
  const wrongCode = code === '123456' ? '654321' : '123456';
  assert.equal((await post('register/complete', { ...creds, code: wrongCode })).statusCode, 400);
  const completed = await post('register/complete', { ...creds, code });
  assert.equal(completed.statusCode, 201, completed.body);
  assert.equal(completed.json().user.emailVerified, true);
  assert.equal((await post('register/complete', { ...creds, code })).statusCode, 409);
  const loggedIn = await post('login', login);
  assert.equal(loggedIn.statusCode, 200, loggedIn.body);
  assert.ok(loggedIn.json().tokens.accessToken);
});

async function verifyLatestRegistration(app: ReturnType<typeof buildApp>, headers: Record<string, string>, email = creds.email): Promise<void> {
  const code = verificationTokensByApp.get(app)?.at(-1);
  assert.ok(code, '注册应发送邮箱验证码');
  const verified = await app.inject({
    method: 'POST',
    url: '/api/auth/email/verify',
    headers,
    payload: { email, code },
  });
  assert.equal(verified.statusCode, 200, verified.body);
}

test('桌面账号独立拥有团队标识、个人智能体和引导，同邮箱重新注册从空工作区开始', async (t) => {
  const path = tempDb(t);
  const db = openDatabase(path);
  migrateDatabase(db);
  const app = appWith(t, { dbHandle: db, env: { AUTH_TOKEN: AUTH, DAEX_DB_PATH: path, LOG_LEVEL: 'silent',
    DAEX_AUTH_SECRET: SECRET, NODE_ENV: 'production', ELECTRON_RUN_AS_NODE: '1', DAEX_ENABLE_LOCAL_MCP: '1',
    DAEX_AUTH_API_BASE_URL: 'https://www.daxe.online' }, localMemorySources: async () => [] });
  t.after(async () => { await app.close(); closeDatabase(db); });
  let centralId = 'first';
  t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    const { email } = JSON.parse(String(init.body));
    assert.ok(url.startsWith('https://www.daxe.online/api/auth/'));
    return Response.json({ user: { id: centralId, email, name: '测试', emailVerified: true } },
      { status: url.endsWith('/register/complete') ? 201 : 200 });
  });
  const local = { 'x-daex-token': AUTH };
  const setup = async (email: string, id: string) => {
    centralId = id;
    const user = { email, name: '测试', password: creds.password };
    const registered = await app.inject({ method: 'POST', url: '/api/auth/register/complete', payload: { ...user, code: '123456' } });
    assert.equal(registered.statusCode, 201, registered.body);
    const login = await app.inject({ method: 'POST', url: '/api/auth/login', payload: { email, password: user.password } });
    assert.equal(login.statusCode, 200, login.body);
    return { ...local, authorization: `Bearer ${login.json().tokens.accessToken}` };
  };
  const legacy = await app.inject({ method: 'POST', url: '/api/agents', headers: local,
    payload: { name: 'DSH', presetKey: 'dsh' } });
  assert.equal(legacy.statusCode, 201, legacy.body);
  const a = await setup('one@example.com', 'first');
  const b = await setup('two@example.com', 'second');
  const get = async (headers: typeof a, url: string) => {
    const response = await app.inject({ url, headers });
    assert.equal(response.statusCode, 200, response.body);
    return response.json();
  };
  const team = (headers: typeof a) => app.inject({ method: 'POST', url: '/api/teams', headers, payload: { name: '产品团队', key: 'TAN' } });
  const agent = () => app.inject({ method: 'POST', url: '/api/agents', headers: a, payload: { name: '我的 DSH', presetKey: 'dsh' } });
  const initial = await get(a, '/api/auth/onboarding');
  assert.equal(initial.state, null);
  for (const attempted of [{ step: 1 }, { skipped: true }, { completed: true }]) {
    const state = { step: 0, skipped: false, completed: false, updatedAt: new Date().toISOString(), ...attempted };
    const blocked = await app.inject({ method: 'POST', url: '/api/auth/onboarding', headers: a, payload: { userId: initial.userId, state } });
    assert.equal(blocked.statusCode, 409, blocked.body);
    assert.equal(blocked.json().error.code, 'TEAM_REQUIRED');
  }
  assert.deepEqual((await get(a, '/api/agents')).items, []);
  const created = await agent();
  assert.equal(created.statusCode, 201, created.body);
  assert.deepEqual((await get(a, '/api/agents')).items.map((item: { id: string }) => item.id), [created.json().id]);
  const mcpAgents = (await get(a, '/api/mcp/agents')).items as Array<{
    id: string; name: string; teamName: string | null; kind: string; state: string;
    health?: { state: string; reason: string; evidenceSource: string; checkedAt: string };
  }>;
  assert.deepEqual(mcpAgents.map((item) => item.id), [created.json().id]);
  assert.equal(mcpAgents[0]?.name, '我的 DSH');
  assert.equal(mcpAgents[0]?.teamName, null);
  assert.equal(mcpAgents[0]?.kind, 'native');
  assert.equal(mcpAgents[0]?.state, 'on-demand');
  // TAN-11171：列表统一给出分层健康字段，但不得回传令牌/请求头。
  assert.ok(mcpAgents[0]?.health, 'MCP 列表缺少分层健康字段');
  assert.ok(!/daxe_mcp_|Bearer\s/i.test(JSON.stringify(mcpAgents[0])), 'MCP 列表响应泄露凭据');
  assert.deepEqual(await get(a, '/api/agent-memory/library/local-sources'), { sources:[] });
  const foreignImport = await app.inject({ method:'POST', url:'/api/agent-memory/library/local-import', headers:b,
    payload:{agentId:created.json().id,destination:'common',kinds:['session']} });
  assert.equal(foreignImport.statusCode,404);
  for (const url of ['/api/agents', '/api/agents/status', '/api/model-connections', '/api/teams', '/api/mcp/agents']) {
    assert.deepEqual((await get(b, url)).items, []);
  }
  const inaccessible = await app.inject({ url: `/api/chat/native/${legacy.json().id}/sessions`, headers: b });
  assert.equal(inaccessible.statusCode, 404);
  const first = await team(a);
  const second = await team(b);
  assert.equal(first.statusCode, 201, first.body);
  assert.equal(second.statusCode, 201, second.body);
  assert.notEqual(first.json().id, second.json().id);
  const duplicate = await team(a);
  assert.equal(duplicate.statusCode, 409);
  assert.match(duplicate.json().error.message, /你已创建过/);
  for (const [headers, teamId, expected] of [[a, first.json().id, 'TAN-1'], [b, second.json().id, 'TAN-2']] as const) {
    assert.deepEqual((await get(headers, '/api/teams')).items.map((item: { id: string }) => item.id), [teamId]);
    const issue = await app.inject({ method: 'POST', url: '/api/issues', headers: { ...headers, 'x-daex-team': teamId },
      payload: { teamId, title: '测试事项' } });
    assert.equal(issue.statusCode, 201, issue.body);
    assert.equal(issue.json().identifier, expected);
  }
  const { userId } = await get(a, '/api/auth/onboarding');
  const state = { step: 1, skipped: true, completed: false, updatedAt: new Date().toISOString() };
  const save = (headers: typeof a) => app.inject({ method: 'POST', url: '/api/auth/onboarding', headers, payload: { userId, state } });
  assert.equal((await save(a)).statusCode, 200);
  assert.equal((await save(b)).statusCode, 403);
  assert.deepEqual((await get(a, '/api/auth/onboarding')).state, state);
  assert.equal((await get(b, '/api/auth/onboarding')).state, null);
  const recreated = await setup('one@example.com', 'recreated');
  const fresh = await get(recreated, '/api/auth/onboarding');
  assert.notEqual(fresh.userId, userId);
  assert.equal(fresh.state, null);
  assert.equal((await app.inject({ url: '/api/auth/me', headers: a })).statusCode, 401);
  for (const url of ['/api/teams', '/api/agents', '/api/model-connections']) assert.deepEqual((await get(recreated, url)).items, []);
  assert.equal((await team(recreated)).statusCode, 201);
  assert.deepEqual(db.sqlite.prepare('SELECT count(*) AS n FROM issues').get(), { n: 2 });
});

async function registerVerified(
  app: ReturnType<typeof buildApp>,
  credentials: { email: string; name: string; password: string },
  headers: Record<string, string>,
): Promise<{ user: { id: string }; tokens: { accessToken: string; refreshToken: string } }> {
  const registered = await app.inject({
    method: 'POST',
    url: '/api/auth/register',
    headers,
    payload: credentials,
  });
  assert.equal(registered.statusCode, 201, registered.body);
  await verifyLatestRegistration(app, headers);
  const login = await app.inject({
    method: 'POST',
    url: '/api/auth/login',
    headers,
    payload: { email: credentials.email, password: credentials.password },
  });
  assert.equal(login.statusCode, 200, login.body);
  return login.json() as { user: { id: string }; tokens: { accessToken: string; refreshToken: string } };
}

test('验收 1：注册 → 登录 → 刷新 → 吊销全链路', async (t) => {
  const mail = fakeMailer();
  const app = appWith(t, { auth: { mailer: mail.mailer } });
  t.after(async () => app.close());
  const headers = { 'x-daex-token': AUTH, 'content-type': 'application/json' };

  const registered = await app.inject({
    method: 'POST',
    url: '/api/auth/register',
    headers,
    payload: { ...creds, deviceId: 'device-1' },
  });
  assert.equal(registered.statusCode, 201, registered.body);
  const registration = registered.json() as {
    user: { id: string; email: string; emailVerified: boolean };
    verificationRequired: boolean;
  };
  assert.equal(registration.user.email, creds.email);
  assert.equal(registration.user.emailVerified, false);
  assert.equal(registration.verificationRequired, true);
  const unverifiedLogin = await app.inject({
    method: 'POST',
    url: '/api/auth/login',
    headers,
    payload: { email: creds.email, password: creds.password },
  });
  assert.equal(unverifiedLogin.statusCode, 403, unverifiedLogin.body);
  assert.equal(unverifiedLogin.json().error.code, 'EMAIL_NOT_VERIFIED');
  await verifyLatestRegistration(app, headers);
  const firstResponse = await app.inject({
    method: 'POST',
    url: '/api/auth/login',
    headers,
    payload: { email: creds.email, password: creds.password, deviceId: 'device-1' },
  });
  assert.equal(firstResponse.statusCode, 200, firstResponse.body);
  const first = firstResponse.json() as {
    user: { id: string; email: string };
    tokens: { accessToken: string; refreshToken: string };
  };

  // me
  const me = await app.inject({
    method: 'GET',
    url: '/api/auth/me',
    headers: { authorization: `Bearer ${first.tokens.accessToken}` },
  });
  assert.equal(me.statusCode, 200);
  assert.equal(me.json().user.email, creds.email);

  // refresh 轮换：旧 refresh 立刻失效
  const refreshed = await app.inject({
    method: 'POST',
    url: '/api/auth/refresh',
    headers,
    payload: { refreshToken: first.tokens.refreshToken, deviceId: 'device-1' },
  });
  assert.equal(refreshed.statusCode, 200, refreshed.body);
  const second = refreshed.json() as {
    tokens: { accessToken: string; refreshToken: string };
  };
  assert.notEqual(second.tokens.refreshToken, first.tokens.refreshToken);

  const replay = await app.inject({
    method: 'POST',
    url: '/api/auth/refresh',
    headers,
    payload: { refreshToken: first.tokens.refreshToken },
  });
  assert.equal(replay.statusCode, 401, replay.body);

  // 第二设备登录 → 会话列表 2 条
  const login2 = await app.inject({
    method: 'POST',
    url: '/api/auth/login',
    headers,
    payload: { email: creds.email, password: creds.password, deviceId: 'device-2' },
  });
  assert.equal(login2.statusCode, 200, login2.body);
  const secondLogin = login2.json() as { tokens: { accessToken: string } };

  const sessions = await app.inject({
    method: 'GET',
    url: '/api/auth/sessions',
    headers: { authorization: `Bearer ${secondLogin.tokens.accessToken}` },
  });
  assert.equal(sessions.statusCode, 200);
  const items = sessions.json().items as Array<{ id: string; deviceId: string; current?: boolean }>;
  assert.equal(items.length, 2);
  assert.ok(items.some((item) => item.deviceId === 'device-1'));
  assert.ok(items.some((item) => item.deviceId === 'device-2' && item.current));

  // 吊销另一台设备 → 该设备的 access token 立即失效
  const other = items.find((item) => !item.current)!;
  const revoked = await app.inject({
    method: 'POST',
    url: '/api/auth/sessions/revoke',
    headers: { authorization: `Bearer ${secondLogin.tokens.accessToken}`, 'content-type': 'application/json' },
    payload: { sessionId: other.id },
  });
  assert.equal(revoked.statusCode, 200, revoked.body);

  const revokedMe = await app.inject({
    method: 'GET',
    url: '/api/auth/me',
    headers: { authorization: `Bearer ${first.tokens.accessToken}` },
  });
  assert.equal(revokedMe.statusCode, 401);

  // logout 当前会话 → me 401
  const logout = await app.inject({
    method: 'POST',
    url: '/api/auth/logout',
    headers: { authorization: `Bearer ${secondLogin.tokens.accessToken}`, 'content-type': 'application/json' },
    payload: {},
  });
  assert.equal(logout.statusCode, 200, logout.body);
  const afterLogout = await app.inject({
    method: 'GET',
    url: '/api/auth/me',
    headers: { authorization: `Bearer ${secondLogin.tokens.accessToken}` },
  });
  assert.equal(afterLogout.statusCode, 401);
});

test('验收 2：过期 access token 拒绝；连续失败 5 次锁定', async (t) => {
  const app = appWith(t);
  t.after(async () => app.close());
  const headers = { 'x-daex-token': AUTH, 'content-type': 'application/json' };

  const { user, tokens } = await registerVerified(app, creds, headers);

  // 手工签发一个已过期的 access token（同一 session/sub）
  const sessionId = (
    JSON.parse(Buffer.from(tokens.accessToken.split('.')[1]!, 'base64url').toString('utf8')) as {
      sid: string;
    }
  ).sid;
  const expired = signToken(
    { userId: user.id, sessionId, type: 'access', ttlSeconds: 1 },
    SECRET,
    Date.now() - 60_000,
  );
  const me = await app.inject({
    method: 'GET',
    url: '/api/auth/me',
    headers: { authorization: `Bearer ${expired}` },
  });
  assert.equal(me.statusCode, 401);
  assert.equal(me.json().error.code, 'TOKEN_EXPIRED');

  // 连续 4 次失败：401 + remainingAttempts；第 5 次锁定 423
  for (let attempt = 1; attempt <= 4; attempt += 1) {
    const failed = await app.inject({
      method: 'POST',
      url: '/api/auth/login',
      headers,
      payload: { email: creds.email, password: 'WrongPass1' },
    });
    assert.equal(failed.statusCode, 401, `attempt ${attempt}: ${failed.body}`);
  }
  const locked = await app.inject({
    method: 'POST',
    url: '/api/auth/login',
    headers,
    payload: { email: creds.email, password: 'WrongPass1' },
  });
  assert.equal(locked.statusCode, 423, locked.body);
  assert.equal(locked.json().error.code, 'ACCOUNT_LOCKED');

  // 锁定期间即使密码正确也拒绝
  const correctWhileLocked = await app.inject({
    method: 'POST',
    url: '/api/auth/login',
    headers,
    payload: { email: creds.email, password: creds.password },
  });
  assert.equal(correctWhileLocked.statusCode, 423);
});

test('密码重置：mailer 收 token → 重置成功 → 旧密码/旧会话失效', async (t) => {
  const mail = fakeMailer();
  const app = appWith(t, { auth: { mailer: mail.mailer } });
  t.after(async () => app.close());
  const headers = { 'x-daex-token': AUTH, 'content-type': 'application/json' };

  const { tokens } = await registerVerified(app, creds, headers);

  const requested = await app.inject({
    method: 'POST',
    url: '/api/auth/password/request-reset',
    headers,
    payload: { email: creds.email },
  });
  assert.equal(requested.statusCode, 200, requested.body);
  assert.equal(mail.mails.length, 1);
  const resetToken = mail.mails[0]!.token;

  const reset = await app.inject({
    method: 'POST',
    url: '/api/auth/password/reset',
    headers,
    payload: { token: resetToken, password: 'NewPassw0rd' },
  });
  assert.equal(reset.statusCode, 200, reset.body);

  // 旧 access token 随会话吊销而失效
  const oldMe = await app.inject({
    method: 'GET',
    url: '/api/auth/me',
    headers: { authorization: `Bearer ${tokens.accessToken}` },
  });
  assert.equal(oldMe.statusCode, 401);

  // 旧密码失败、新密码成功
  const oldLogin = await app.inject({
    method: 'POST',
    url: '/api/auth/login',
    headers,
    payload: { email: creds.email, password: creds.password },
  });
  assert.equal(oldLogin.statusCode, 401);
  const newLogin = await app.inject({
    method: 'POST',
    url: '/api/auth/login',
    headers,
    payload: { email: creds.email, password: 'NewPassw0rd' },
  });
  assert.equal(newLogin.statusCode, 200, newLogin.body);

  // 重置 token 一次性
  const replay = await app.inject({
    method: 'POST',
    url: '/api/auth/password/reset',
    headers,
    payload: { token: resetToken, password: 'AnotherPass1' },
  });
  assert.equal(replay.statusCode, 400);
  assert.equal(replay.json().error.code, 'RESET_INVALID');

  // 不存在的邮箱：200（防枚举），且不发信
  const unknown = await app.inject({
    method: 'POST',
    url: '/api/auth/password/request-reset',
    headers,
    payload: { email: 'nobody@example.com' },
  });
  assert.equal(unknown.statusCode, 200);
  assert.equal(mail.mails.length, 1);
});

test('异常分支：弱密码/重复邮箱/坏 token/限流 429', async (t) => {
  const app = appWith(t, { auth: { rateLimits: { login: { limit: 2, windowMs: 60_000 } } } });
  t.after(async () => app.close());
  const headers = { 'x-daex-token': AUTH, 'content-type': 'application/json' };

  const weak = await app.inject({
    method: 'POST',
    url: '/api/auth/register',
    headers,
    payload: { email: 'bob@example.com', name: 'Bob', password: 'short' },
  });
  assert.equal(weak.statusCode, 400, weak.body);

  const badEmail = await app.inject({
    method: 'POST',
    url: '/api/auth/register',
    headers,
    payload: { email: 'not-an-email', name: 'Bob', password: 'Passw0rd!' },
  });
  assert.equal(badEmail.statusCode, 400);

  const created = await app.inject({
    method: 'POST',
    url: '/api/auth/register',
    headers,
    payload: { email: 'bob@example.com', name: 'Bob', password: 'Passw0rd!' },
  });
  assert.equal(created.statusCode, 201, created.body);

  const duplicate = await app.inject({
    method: 'POST',
    url: '/api/auth/register',
    headers,
    payload: { email: 'BOB@example.com', name: 'Bob2', password: 'Passw0rd!' },
  });
  assert.equal(duplicate.statusCode, 409, duplicate.body);

  const badToken = await app.inject({
    method: 'GET',
    url: '/api/auth/me',
    headers: { authorization: 'Bearer not-a-token' },
  });
  assert.equal(badToken.statusCode, 401);

  // 限流：第 3 次登录请求 429（limit=2）
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const res = await app.inject({
      method: 'POST',
      url: '/api/auth/login',
      headers,
      payload: { email: 'bob@example.com', password: 'WrongPass1' },
    });
    assert.equal(res.statusCode, 401);
  }
  const limited = await app.inject({
    method: 'POST',
    url: '/api/auth/login',
    headers,
    payload: { email: 'bob@example.com', password: 'WrongPass1' },
  });
  assert.equal(limited.statusCode, 429, limited.body);
  assert.equal(limited.json().error.code, 'RATE_LIMITED');
});

test('防伪造：sub 与 sid 不匹配的 access/refresh 一律 401', async (t) => {
  const app = appWith(t);
  t.after(async () => app.close());
  const headers = { 'x-daex-token': AUTH, 'content-type': 'application/json' };

  // 受害者 A 的会话
  const victim = await app.inject({
    method: 'POST',
    url: '/api/auth/register',
    headers,
    payload: { email: 'victim@example.com', name: 'Victim', password: 'Passw0rd!' },
  });
  assert.equal(victim.statusCode, 201, victim.body);
  await verifyLatestRegistration(app, headers, 'victim@example.com');
  const victimLogin = await app.inject({
    method: 'POST',
    url: '/api/auth/login',
    headers,
    payload: { email: 'victim@example.com', password: 'Passw0rd!' },
  });
  assert.equal(victimLogin.statusCode, 200, victimLogin.body);
  const victimTokens = (victimLogin.json() as {
    tokens: { accessToken: string; refreshToken: string };
  }).tokens;
  const sessionId = (
    JSON.parse(Buffer.from(victimTokens.accessToken.split('.')[1]!, 'base64url').toString('utf8')) as {
      sid: string;
    }
  ).sid;

  // 攻击者 B
  const attacker = await app.inject({
    method: 'POST',
    url: '/api/auth/register',
    headers,
    payload: { email: 'attacker@example.com', name: 'Attacker', password: 'Passw0rd!' },
  });
  assert.equal(attacker.statusCode, 201, attacker.body);
  const attackerId = (attacker.json() as { user: { id: string } }).user.id;

  // 用真实密钥签一个 sub=attacker、sid=victim 的 token（模拟拿到 secret 的伪造者）
  const forgedAccess = signToken(
    { userId: attackerId, sessionId, type: 'access', ttlSeconds: 300 },
    SECRET,
  );
  const me = await app.inject({
    method: 'GET',
    url: '/api/auth/me',
    headers: { authorization: `Bearer ${forgedAccess}` },
  });
  assert.equal(me.statusCode, 401, me.body);
  assert.equal(me.json().error.code, 'TOKEN_INVALID');

  const forgedRefresh = signToken(
    { userId: attackerId, sessionId, type: 'refresh', ttlSeconds: 300 },
    SECRET,
  );
  const refreshed = await app.inject({
    method: 'POST',
    url: '/api/auth/refresh',
    headers,
    payload: { refreshToken: forgedRefresh },
  });
  assert.equal(refreshed.statusCode, 401, refreshed.body);

  // 受害者自己的 token 仍正常（说明只拒绝不匹配）
  const ok = await app.inject({
    method: 'GET',
    url: '/api/auth/me',
    headers: { authorization: `Bearer ${victimTokens.accessToken}` },
  });
  assert.equal(ok.statusCode, 200);
});

test('桌面认证：凭据只发往固定官网，并在本地签发业务会话', async (t) => {
  const originalFetch = globalThis.fetch;
  const cloudAccess = 'cloud-access-token-11176';
  const cloudRefresh = 'cloud-refresh-token-11176';
  const forwarded: Array<{
    url: string;
    body: Record<string, unknown>;
    headers: Headers;
  }> = [];
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
    forwarded.push({ url, body, headers: new Headers(init?.headers) });
    const responseBody = url.endsWith('/api/auth/register')
      ? { user: { id: 'central-user', email: creds.email, name: creds.name, emailVerified: false }, verificationRequired: true }
      : url.endsWith('/api/auth/login')
        ? {
            user: { id: 'central-user', email: creds.email, name: creds.name, emailVerified: true },
            tokens: {
              accessToken: cloudAccess,
              refreshToken: cloudRefresh,
              tokenType: 'Bearer',
              expiresIn: 900,
            },
          }
        : { ok: true };
    return new Response(JSON.stringify(responseBody), {
      status: url.endsWith('/api/auth/register') ? 201 : 200,
      headers: { 'content-type': 'application/json' },
    });
  }) as typeof fetch;
  t.after(() => {
    globalThis.fetch = originalFetch;
  });

  const bridge = new MemoryCloudSessionBridge();
  const app = appWith(t, {
    env: {
      AUTH_TOKEN: AUTH,
      DAEX_DB_PATH: tempDb(t),
      LOG_LEVEL: 'silent',
      DAEX_AUTH_SECRET: SECRET,
      DAEX_AUTH_API_BASE_URL: 'https://www.daxe.online',
    },
    auth: { cloudSessionBridge: bridge },
  });
  t.after(async () => app.close());
  const headers = { 'x-daex-token': AUTH, 'content-type': 'application/json' };

  const registered = await app.inject({
    method: 'POST',
    url: '/api/auth/register',
    headers,
    payload: creds,
  });
  assert.equal(registered.statusCode, 201, registered.body);
  assert.equal((registered.json() as { verificationRequired: boolean }).verificationRequired, true);

  const requested = await app.inject({
    method: 'POST',
    url: '/api/auth/email/request-verification',
    headers,
    payload: { email: creds.email },
  });
  assert.equal(requested.statusCode, 200, requested.body);
  const verified = await app.inject({
    method: 'POST',
    url: '/api/auth/email/verify',
    headers,
    payload: { email: creds.email, code: '123456' },
  });
  assert.equal(verified.statusCode, 200, verified.body);

  const pendingLogin = await app.inject({
    method: 'POST',
    url: '/api/auth/login',
    headers,
    payload: { email: creds.email, password: creds.password },
  });
  assert.equal(pendingLogin.statusCode, 200, pendingLogin.body);
  const localTokens = (pendingLogin.json() as { tokens: { accessToken: string } }).tokens;
  assert.ok(localTokens.accessToken);
  assert.ok(forwarded.every((item) => item.url.startsWith('https://www.daxe.online/api/auth/')));
  assert.equal(
    forwarded.some((item) => item.url.endsWith('/logout')),
    false,
    '官网登录成功后不得立即注销云端会话',
  );
  assert.equal(forwarded.find((item) => item.url.endsWith('/login'))?.body['password'], creds.password);
  assert.deepEqual(forwarded.find((item) => item.url.endsWith('/email/verify'))?.body, { email: creds.email, code: '123456' });
  assert.equal(bridge.tokens?.accessToken, cloudAccess);
  assert.equal(bridge.tokens?.refreshToken, cloudRefresh);
  assert.ok(
    Math.abs(Date.parse(bridge.tokens!.expiresAt) - (Date.now() + 900_000)) < 5_000,
    '云端 900 秒有效期应保留',
  );
  assert.equal(
    pendingLogin.body.includes(cloudAccess) || pendingLogin.body.includes(cloudRefresh),
    false,
    '登录响应不得把云端 JWT 回传给前端',
  );
  assert.equal(
    (pendingLogin.json() as { cloudSession: { active: boolean } }).cloudSession.active,
    true,
  );

  const me = await app.inject({
    method: 'GET',
    url: '/api/auth/me',
    headers: { authorization: `Bearer ${localTokens.accessToken}` },
  });
  assert.equal(me.statusCode, 200, me.body);
  assert.equal(me.json().user.email, creds.email);

  // 内置 server 的后台同步复用同一份安全存储，用云端 Bearer 直接请求官网。
  const background = new CloudTokenManager({
    centralBase: 'https://www.daxe.online',
    bridge,
    fetchImpl: globalThis.fetch,
  });
  const synced = await background.requestWithAuth('/api/sync/push', {
    method: 'POST',
    body: '{}',
  });
  assert.equal(synced.status, 200);
  const syncCall = forwarded.find((item) => item.url.endsWith('/api/sync/push'));
  assert.equal(syncCall?.headers.get('authorization'), `Bearer ${cloudAccess}`);
});

test('云端会话状态只读；refreshToken 撤销后返回 REAUTH_REQUIRED 且零令牌泄露', async (t) => {
  const originalFetch = globalThis.fetch;
  const cloudAccess = 'cloud-access-status-11176';
  const cloudRefresh = 'cloud-refresh-status-11176';
  globalThis.fetch = (async (input: string | URL | Request) => {
    const url = String(input);
    if (url.endsWith('/api/auth/login')) {
      return Response.json({
        user: { id: 'central-user', email: creds.email, name: creds.name, emailVerified: true },
        tokens: {
          accessToken: cloudAccess,
          refreshToken: cloudRefresh,
          tokenType: 'Bearer',
          expiresIn: 900,
        },
      });
    }
    if (url.endsWith('/api/auth/refresh')) {
      return Response.json(
        { error: { code: 'TOKEN_INVALID', message: 'refresh token 已撤销' } },
        { status: 401 },
      );
    }
    return Response.json({ ok: true });
  }) as typeof fetch;
  t.after(() => {
    globalThis.fetch = originalFetch;
  });

  const bridge = new MemoryCloudSessionBridge();
  const app = appWith(t, {
    env: {
      AUTH_TOKEN: AUTH,
      DAEX_DB_PATH: tempDb(t),
      LOG_LEVEL: 'silent',
      DAEX_AUTH_SECRET: SECRET,
      DAEX_AUTH_API_BASE_URL: 'https://www.daxe.online',
    },
    auth: { cloudSessionBridge: bridge },
  });
  t.after(async () => app.close());

  const loggedIn = await app.inject({
    method: 'POST',
    url: '/api/auth/login',
    headers: { 'content-type': 'application/json' },
    payload: { email: creds.email, password: creds.password },
  });
  assert.equal(loggedIn.statusCode, 200, loggedIn.body);
  const localAccess = (loggedIn.json() as { tokens: { accessToken: string } }).tokens.accessToken;
  assert.equal(bridge.tokens?.accessToken, cloudAccess);

  const status = await app.inject({
    url: '/api/auth/cloud-session',
    headers: { authorization: `Bearer ${localAccess}` },
  });
  assert.equal(status.statusCode, 200, status.body);
  assert.equal(status.json().active, true);
  assert.equal(status.json().reauthRequired, false);
  assert.equal(status.body.includes(cloudAccess), false);
  assert.equal(status.body.includes(cloudRefresh), false);

  const refused = await app.inject({
    method: 'POST',
    url: '/api/auth/cloud-session/refresh',
    headers: { authorization: `Bearer ${localAccess}` },
  });
  assert.equal(refused.statusCode, 401, refused.body);
  assert.equal(refused.json().error.code, 'REAUTH_REQUIRED');
  assert.equal(refused.body.includes(cloudAccess), false);
  assert.equal(refused.body.includes(cloudRefresh), false);
  assert.equal(bridge.tokens, null);

  const afterRevocation = await app.inject({
    url: '/api/auth/cloud-session',
    headers: { authorization: `Bearer ${localAccess}` },
  });
  assert.equal(afterRevocation.statusCode, 200, afterRevocation.body);
  assert.deepEqual(afterRevocation.json(), {
    active: false,
    expiresAt: null,
    reauthRequired: true,
  });
});

test('中央认证同步 role=admin：新建、升权、降权均正确落库并放行管理接口', async (t) => {
  const originalFetch = globalThis.fetch;
  let currentCloudRole: 'user' | 'admin' = 'admin';
  globalThis.fetch = (async (input: string | URL | Request) => {
    const url = String(input);
    if (url.endsWith('/api/auth/login')) {
      return Response.json({
        user: {
          id: 'central-admin-1',
          email: 'daxe-admin-test@daxe.online',
          name: '测试管理员',
          emailVerified: true,
          role: currentCloudRole,
        },
        tokens: {
          accessToken: 'cloud-admin-access-token',
          refreshToken: 'cloud-admin-refresh-token',
          tokenType: 'Bearer',
          expiresIn: 900,
        },
      });
    }
    return Response.json({ ok: true });
  }) as typeof fetch;
  t.after(() => {
    globalThis.fetch = originalFetch;
  });

  const app = appWith(t, {
    env: {
      AUTH_TOKEN: AUTH,
      DAEX_DB_PATH: tempDb(t),
      LOG_LEVEL: 'silent',
      DAEX_AUTH_SECRET: SECRET,
      DAEX_AUTH_API_BASE_URL: 'https://www.daxe.online',
    },
    auth: { cloudSessionBridge: new MemoryCloudSessionBridge() },
  });
  t.after(async () => app.close());

  // 1. 首次中央登录带 role=admin -> 本地影子用户即为 admin，可访问 /api/admin/users
  const firstLogin = await app.inject({
    method: 'POST',
    url: '/api/auth/login',
    headers: { 'content-type': 'application/json' },
    payload: { email: 'daxe-admin-test@daxe.online', password: creds.password },
  });
  assert.equal(firstLogin.statusCode, 200, firstLogin.body);
  assert.equal(firstLogin.json().user.role, 'admin');
  const token1 = firstLogin.json().tokens.accessToken as string;

  const adminUsers1 = await app.inject({
    method: 'GET',
    url: '/api/admin/users',
    headers: { authorization: `Bearer ${token1}` },
  });
  assert.equal(adminUsers1.statusCode, 200, adminUsers1.body);

  // 2. 云端降权为 user -> 重新登录后同步降权，管理接口返回 403
  currentCloudRole = 'user';
  const demotedLogin = await app.inject({
    method: 'POST',
    url: '/api/auth/login',
    headers: { 'content-type': 'application/json' },
    payload: { email: 'daxe-admin-test@daxe.online', password: creds.password },
  });
  assert.equal(demotedLogin.statusCode, 200, demotedLogin.body);
  assert.equal(demotedLogin.json().user.role, 'user');
  const token2 = demotedLogin.json().tokens.accessToken as string;

  const adminUsers2 = await app.inject({
    method: 'GET',
    url: '/api/admin/users',
    headers: { authorization: `Bearer ${token2}` },
  });
  assert.equal(adminUsers2.statusCode, 403, adminUsers2.body);

  // 3. 云端再次升权为 admin -> 已有 user 升权为 admin，管理接口恢复 200
  currentCloudRole = 'admin';
  const promotedLogin = await app.inject({
    method: 'POST',
    url: '/api/auth/login',
    headers: { 'content-type': 'application/json' },
    payload: { email: 'daxe-admin-test@daxe.online', password: creds.password },
  });
  assert.equal(promotedLogin.statusCode, 200, promotedLogin.body);
  assert.equal(promotedLogin.json().user.role, 'admin');
  const token3 = promotedLogin.json().tokens.accessToken as string;

  const adminUsers3 = await app.inject({
    method: 'GET',
    url: '/api/admin/users',
    headers: { authorization: `Bearer ${token3}` },
  });
  assert.equal(adminUsers3.statusCode, 200, adminUsers3.body);
});
