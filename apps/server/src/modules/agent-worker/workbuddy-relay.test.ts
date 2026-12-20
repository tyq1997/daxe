import assert from 'node:assert/strict';
import test from 'node:test';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildApp } from '../../app.ts';
import { closeDatabase, openDatabase } from '../../db/client.ts';
import { migrateDatabase } from '../../db/migrate.ts';
import { CloudTokenManager } from '../auth/cloud-session.ts';
import { base } from './relay-hub.ts';
import { validateRemoteWorkBuddyAuthUrl } from '../chat/remote-chat.ts';
import { extractCommands } from '../chat/workbuddy-remote-bridge.mjs';
import { PatrolExecution } from '../automation-patrol/execution.ts';

const WORKBUDDY_BRIDGE = readFileSync(
  new URL('../chat/workbuddy-remote-bridge.mjs', import.meta.url), 'utf8',
);
const DSH_BRIDGE = readFileSync(
  new URL('../chat/dsh-remote-bridge.mjs', import.meta.url), 'utf8',
);
const sha256 = (value: string | Buffer) => createHash('sha256').update(value).digest('hex');
const delay = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
const dashboard = { 'x-daex-token': 'test-dashboard-token' };

function seedTeam(handle: ReturnType<typeof openDatabase>): void {
  handle.sqlite.exec("INSERT INTO teams (id, name, key) VALUES ('team', 'Daxe', 'DCL');" +
    "INSERT INTO memberships(team_id,user_id,role,created_at,updated_at) VALUES('team','local-user','owner',datetime('now'),datetime('now'))");
}

test('TAN-11232 authUrl 双层白名单：只放行 copilot.tencent.com/login', () => {
  assert.equal(
    validateRemoteWorkBuddyAuthUrl('https://copilot.tencent.com/login'),
    'https://copilot.tencent.com/login',
  );
  assert.equal(
    validateRemoteWorkBuddyAuthUrl(' https://copilot.tencent.com/login?state=abc#scan '),
    'https://copilot.tencent.com/login?state=abc#scan',
  );
  for (const value of [
    'http://copilot.tencent.com/login',
    'https://copilot.tencent.com.evil.example/login',
    'https://evil.example/copilot.tencent.com/login',
    'https://copilot.tencent.com/login/extra',
    'https://copilot.tencent.com/logout',
    'https://copilot.tencent.com:8443/login',
    'https://user:pass@copilot.tencent.com/login',
    'javascript:alert(1)',
    'not a url',
    '',
  ]) {
    assert.equal(validateRemoteWorkBuddyAuthUrl(value), null, value);
  }
});

test('TAN-11232 远端 WorkBuddy 桥接包经加密中继分发且 SHA-256 一致', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'daex-wb-relay-'));
  const path = join(dir, 'test.db');
  const db = openDatabase(path);
  migrateDatabase(db);
  seedTeam(db);
  let code = '';
  const hub = buildApp({
    env: {
      NODE_ENV: 'test', AUTH_TOKEN: 'test-hub-auth',
      DAEX_AUTH_SECRET: 'test-auth-secret-0123456789abcdef',
      DAEX_DB_PATH: join(dir, 'cloud.db'), DAEX_ENABLE_LOCAL_MCP: '1', LOG_LEVEL: 'silent',
    },
    auth: {
      mailer: {
        async sendPasswordReset() {},
        async sendEmailVerification(mail: { token: string }) { code = mail.token; },
      },
    },
  });
  const credentials = { email: 'wb-test@example.com', password: 'Password123!' };
  const auth = (route: string, payload: object) =>
    hub.inject({ method: 'POST', url: '/api/auth/' + route, payload });
  assert.equal((await auth('register', { ...credentials, name: 'WB Test' })).statusCode, 201);
  assert.equal((await auth('email/verify', { email: credentials.email, code })).statusCode, 200);
  const login = (await auth('login', credentials)).json();
  assert.ok(login.tokens.accessToken);
  const url = await hub.listen({ host: '127.0.0.1', port: 0 });
  const session = new CloudTokenManager({ centralBase: url, fetchImpl: fetch });
  session.getAccessToken = async () => login.tokens.accessToken;
  const app = buildApp({
    dbHandle: db,
    auth: { cloudSession: session },
    env: {
      NODE_ENV: 'test', AUTH_TOKEN: 'test-dashboard-token', LOG_LEVEL: 'silent',
      ELECTRON_RUN_AS_NODE: '1', DAEX_DB_PATH: path, DAEX_AUTO_SYNC: '0',
      DAEX_AUTH_API_BASE_URL: 'https://example.test',
    },
  });
  t.after(async () => {
    await app.close();
    await hub.close();
    closeDatabase(db);
    rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 50 });
  });
  const api = async (route: string, payload: object) => {
    const response = await app.inject({ method: 'POST', url: route, headers: dashboard, payload });
    assert.ok(response.statusCode < 300, `${route} ${response.statusCode} ${response.body.slice(0, 200)}`);
    return response.json();
  };

  const agent = await api('/api/agents', {
    id: 'wb-relay', name: '远程 WorkBuddy', teamId: 'team',
    adapterType: 'external', scope: 'remote', autoProcessMode: 'assigned',
  });
  assert.equal(agent.adapterType, 'external');
  const keyPath = '/api/agents/wb-relay/worker-key';
  const issued = await api(keyPath, { relay: true, platform: 'workbuddy' });
  assert.equal(issued.platform, 'workbuddy');
  assert.equal(issued.bridgeFile, 'workbuddy-remote-bridge.mjs');
  assert.equal(issued.bridgeSha256, sha256(WORKBUDDY_BRIDGE));
  assert.equal(issued.relay.platform, 'workbuddy');
  assert.equal(issued.relay.cloud, 'https://example.test');
  assert.ok(Array.isArray(issued.relay.lan));
  assert.match(issued.relay.channel, /^[a-f0-9]{64}$/);
  assert.match(issued.relay.key, /^[\w-]{43}$/);
  assert.match(issued.relay.mcpKey, /^[\w-]{43}$/);
  assert.equal(issued.token, undefined, 'relay 凭据接口不回传 worker token 明文');

  const view = await app.inject({ method: 'GET', url: '/api/agents/wb-relay', headers: dashboard });
  assert.equal(view.statusCode, 200);
  assert.equal(view.json().adapterType, 'external');
  assert.equal(view.json().remotePlatform, 'workbuddy');
  assert.equal(view.json().adapterConfig.remotePlatform, 'workbuddy');
  assert.equal(view.json().platformConfig.remotePlatform, 'workbuddy');

  // LAN direct：原始字节与文件严格一致。
  const direct = await app.inject({
    method: 'POST', url: base + '/direct',
    payload: { channel: issued.relay.channel, packet: 'bridge-workbuddy' },
  });
  assert.equal(direct.statusCode, 200);
  assert.equal(sha256(direct.rawPayload), issued.bridgeSha256);
  assert.equal(direct.body, WORKBUDDY_BRIDGE);

  // 云端 /relay/exchange：同一通道同样返回 WorkBuddy 桥接文件；等待桌面端注册房间。
  let remoteSource: string | undefined;
  const exchangeUrl = url + base + '/exchange';
  for (let i = 0; i < 60; i++) {
    const response = await fetch(exchangeUrl, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ channel: issued.relay.channel, packet: 'bridge-workbuddy' }),
    });
    if (response.ok) {
      remoteSource = await response.text();
      break;
    }
    await response.body?.cancel();
    await delay(100);
  }
  assert.ok(remoteSource, '桌面端云端中继应已上线');
  assert.equal(sha256(remoteSource), issued.bridgeSha256);
  assert.equal(remoteSource, WORKBUDDY_BRIDGE);

  // 同时保留 DSH 桥接包下发。
  await api('/api/agents', {
    id: 'dsh-relay', name: '远程 DSH', teamId: 'team',
    adapterType: 'external', scope: 'remote', autoProcessMode: 'assigned',
  });
  const dshIssued = await api('/api/agents/dsh-relay/worker-key', { relay: true, platform: 'dsh' });
  assert.equal(dshIssued.bridgeFile, 'dsh-remote-bridge.mjs');
  assert.equal(dshIssued.bridgeSha256, sha256(DSH_BRIDGE));
  const dshDirect = await app.inject({
    method: 'POST', url: base + '/direct',
    payload: { channel: dshIssued.relay.channel, packet: 'bridge' },
  });
  assert.equal(dshDirect.statusCode, 200);
  assert.equal(sha256(dshDirect.rawPayload), dshIssued.bridgeSha256);
  assert.notEqual(dshIssued.bridgeSha256, issued.bridgeSha256);
});

test('TAN-11232 心跳同步 authState/models、健康矩阵与远程扫码登录', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'daex-wb-login-'));
  const path = join(dir, 'test.db');
  const db = openDatabase(path);
  migrateDatabase(db);
  seedTeam(db);
  const app = buildApp({
    dbHandle: db,
    env: {
      NODE_ENV: 'test', AUTH_TOKEN: 'test-dashboard-token', LOG_LEVEL: 'silent',
      ELECTRON_RUN_AS_NODE: '1', DAEX_DB_PATH: path, DAEX_AUTO_SYNC: '0',
      DAEX_AUTH_API_BASE_URL: 'https://example.test',
    },
  });
  t.after(async () => {
    await app.close();
    closeDatabase(db);
    rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 50 });
  });
  const post = (route: string, payload: object = {}, headers: Record<string, string> = dashboard) =>
    app.inject({ method: 'POST', url: route, headers, payload });
  const get = (route: string, headers: Record<string, string> = dashboard) =>
    app.inject({ method: 'GET', url: route, headers });

  const created = await post('/api/agents', {
    id: 'wb-api', name: '远程 WorkBuddy', teamId: 'team',
    adapterType: 'external', scope: 'remote', autoProcessMode: 'assigned',
  });
  assert.equal(created.statusCode, 201, created.body);
  const key = await post('/api/agents/wb-api/worker-key', { platform: 'workbuddy' });
  assert.equal(key.statusCode, 200, key.body);
  const issued = key.json();
  assert.equal(issued.platform, 'workbuddy');
  assert.equal(issued.bridgeSha256, sha256(WORKBUDDY_BRIDGE));
  assert.ok(issued.token);
  const worker = { authorization: `Bearer ${issued.token}` };
  const beat = (payload: object) => post('/api/agent-worker/heartbeat', payload, worker);
  const view = async () => (await get('/api/agents/wb-api/remote-workbuddy-login')).json();
  const matrix = async () => (await get('/api/agents/wb-api/health-matrix')).json();

  // 预先读取一次会话设置（模拟会话页已打开），验证首次同步后不会被旧缓存挡住。
  const cold = await get('/api/chat/native/wb-api/settings');
  assert.equal(cold.statusCode, 200, cold.body);

  const signedOut = await beat({
    bridge: 'workbuddy', bridgeVersion: 4, authState: 'signed-out',
    models: [
      { id: 'wb-deep', label: 'WorkBuddy Deep' },
      { id: 'wb-fast', label: 'WorkBuddy Fast' },
    ],
    currentModel: 'wb-deep',
  });
  assert.equal(signedOut.statusCode, 200, signedOut.body);

  const agentAfter = await get('/api/agents/wb-api');
  assert.equal(agentAfter.json().remotePlatform, 'workbuddy');
  assert.equal(agentAfter.json().adapterType, 'external');
  assert.ok(agentAfter.json().models.includes('wb-deep'));
  assert.ok(agentAfter.json().models.includes('wb-fast'));

  const settings = await get('/api/chat/native/wb-api/settings');
  assert.equal(settings.statusCode, 200, settings.body);
  assert.deepEqual(settings.json().models.map((model: { id: string }) => model.id), ['wb-deep', 'wb-fast']);

  const execution = new PatrolExecution(db, {});
  const patrolAgent = execution.agent('wb-api');
  assert.ok(patrolAgent);
  const patrolModels = await execution.models(patrolAgent!);
  assert.ok(patrolModels.models.some((model) => model.id === 'wb-deep'));
  assert.ok(patrolModels.models.some((model) => model.id === 'wb-fast'));

  let health = await matrix();
  let auth = health.dimensions.find((dimension: { key: string }) => dimension.key === 'authenticated');
  assert.equal(auth.status, 'fail');
  assert.match(auth.detail, /点击远程扫码登录/);
  assert.equal(auth.fixAction.action, 'login');
  assert.equal(auth.fixAction.label, '远程扫码登录');

  const idle = await view();
  assert.equal(idle.authState, 'signed-out');
  assert.equal(idle.status, 'idle');
  assert.equal(idle.authUrl, null);
  assert.equal(idle.modelCount, 2);

  // 1) 下发 auth/start；远端返回非白名单地址必须被拒绝，响应不回显该地址。
  const pendingBad = post('/api/agents/wb-api/remote-workbuddy-login', { waitMs: 4_000 });
  await delay(30);
  const directive = await beat({ bridge: 'workbuddy', bridgeVersion: 4, authState: 'signed-out' });
  assert.equal(directive.statusCode, 200);
  assert.equal(directive.json().authStart, true);
  assert.deepEqual(directive.json().commands, ['auth/start']);
  assert.ok(extractCommands(directive.json()).some((item) => item.type === 'auth/start'));
  assert.ok(!JSON.stringify(directive.json()).includes(issued.token));
  const badBeat = await beat({
    bridge: 'workbuddy', bridgeVersion: 4, authState: 'signed-out',
    authUrl: 'https://copilot.tencent.com.evil.example/login?token=leak-me',
    authError: 'invalid login url',
  });
  assert.equal(badBeat.statusCode, 200);
  const rejected = await pendingBad;
  assert.equal(rejected.statusCode, 400);
  assert.equal(rejected.json().error.code, 'VALIDATION_ERROR');
  assert.ok(!rejected.body.includes('evil.example'));
  assert.ok(!rejected.body.includes('leak-me'));
  const afterBad = await view();
  assert.equal(afterBad.status, 'failed');
  assert.equal(afterBad.authUrl, null);
  assert.equal(afterBad.authState, 'signed-out');

  // 2) 合法地址透传；GET 轮询可拿到 authUrl 与 modelCount。
  const goodUrl = 'https://copilot.tencent.com/login?state=wb-state-1';
  const pendingGood = post('/api/agents/wb-api/remote-workbuddy-login', { waitMs: 4_000 });
  await delay(30);
  const directiveAgain = await post('/api/agent-worker/chat/poll', {
    bridgeVersion: 2, bridge: 'workbuddy', busy: false,
  }, worker);
  assert.equal(directiveAgain.statusCode, 200, directiveAgain.body);
  assert.equal(directiveAgain.json().authStart, true);
  assert.deepEqual(directiveAgain.json().commands, ['auth/start']);
  assert.ok(extractCommands(directiveAgain.json()).some((item) => item.type === 'auth/start'));
  const goodBeat = await beat({
    bridge: 'workbuddy', bridgeVersion: 4, authState: 'signed-out', authUrl: goodUrl,
  });
  assert.equal(goodBeat.statusCode, 200);
  const loginView = await pendingGood;
  assert.equal(loginView.statusCode, 200, loginView.body);
  assert.equal(loginView.json().status, 'pending');
  assert.equal(loginView.json().authUrl, goodUrl);
  assert.equal(loginView.json().authState, 'signed-out');
  assert.equal(loginView.json().modelCount, 2);

  const pollView = await view();
  assert.equal(pollView.status, 'pending');
  assert.equal(pollView.authUrl, goodUrl);

  // 3) 远端上报 signed-in + 新模型：自动识别、更新健康矩阵与模型目录。
  const signedIn = await beat({
    bridge: 'workbuddy', bridgeVersion: 4, authState: 'signed-in',
    models: [
      { id: 'wb-deep', label: 'WorkBuddy Deep' },
      { id: 'wb-pro', label: 'WorkBuddy Pro' },
    ],
    currentModel: 'wb-pro',
  });
  assert.equal(signedIn.statusCode, 200);
  assert.notEqual(signedIn.json().authStart, true);
  const done = await view();
  assert.equal(done.status, 'signed-in');
  assert.equal(done.authState, 'signed-in');
  assert.equal(done.authUrl, null);
  assert.equal(done.modelCount, 2);
  assert.deepEqual(done.models, ['wb-deep', 'wb-pro']);
  assert.equal(done.currentModel, 'wb-pro');

  health = await matrix();
  auth = health.dimensions.find((dimension: { key: string }) => dimension.key === 'authenticated');
  assert.equal(auth.status, 'ok');
  assert.match(auth.detail, /signed-in/);

  const settingsAfter = await get('/api/chat/native/wb-api/settings');
  assert.equal(settingsAfter.statusCode, 200, settingsAfter.body);
  assert.deepEqual(
    settingsAfter.json().models.map((model: { id: string }) => model.id),
    ['wb-deep', 'wb-pro'],
  );
  const alreadySignedIn = await post('/api/agents/wb-api/remote-workbuddy-login', { waitMs: 0 });
  assert.equal(alreadySignedIn.statusCode, 200);
  assert.equal(alreadySignedIn.json().status, 'signed-in');

  // 4) 缺少 CLI 的 missing 状态同样给出远程扫码登录提示。
  await beat({ bridge: 'workbuddy', bridgeVersion: 4, authState: 'missing' });
  const missingHealth = await matrix();
  auth = missingHealth.dimensions.find((dimension: { key: string }) => dimension.key === 'authenticated');
  assert.equal(auth.status, 'fail');
  assert.match(auth.detail, /点击远程扫码登录/);
});
