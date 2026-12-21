import assert from 'node:assert/strict';
import test from 'node:test';
import { createHash, randomUUID } from 'node:crypto';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildApp } from '../../app.ts';
import { closeDatabase, openDatabase } from '../../db/client.ts';
import { migrateDatabase } from '../../db/migrate.ts';
import { CloudTokenManager } from '../auth/cloud-session.ts';
import { base } from './relay-hub.ts';
import {
  checkRemoteAntigravityGuidance,
  validateRemoteAntigravityAuthUrl,
  validateRemoteAuthUrl,
  validateRemoteCodexAuthUrl,
  validateRemoteCodexUserCode,
  validateRemoteWorkBuddyAuthUrl,
} from '../chat/remote-chat.ts';
import { PatrolExecution } from '../automation-patrol/execution.ts';
import { readRemoteLoad } from '../chat/remote-load.ts';
import { RemoteWorkerChat } from '../chat/remote-chat.ts';
import { seal, openPacket } from '../chat/dsh-remote-bridge.mjs';
import { createCodexBridge, openPacket as openCodexPacket } from '../chat/codex-remote-bridge.mjs';
import { createAntigravityBridge } from '../chat/antigravity-remote-bridge.mjs';
import { simulatedHost } from '../chat/bridge-load-fixture.mjs';

const dashboard = { 'x-daex-token': 'test-dashboard-token' };
const sha256 = (value: string | Buffer) => createHash('sha256').update(value).digest('hex');
const delay = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

type RelayFrame = { path: string; body: Record<string, unknown>; at: number };

async function waitForValue<T>(read: () => T | undefined | Promise<T | undefined>, label: string, timeoutMs = 12_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = await read();
    if (value) return value;
    await delay(20);
  }
  throw new Error('timeout waiting for ' + label);
}

function testInvocations(path: string) {
  return readFileSync(path, 'utf8').split(/\r?\n/).filter(Boolean).map((line) =>
    JSON.parse(line) as { args: string[]; stdin: string; cwd: string });
}

function trackedRelayFetch(app: Awaited<ReturnType<typeof buildApp>>, key: string, frames: RelayFrame[], agentId: string) {
  return (async (url: string | URL | Request, init?: RequestInit) => {
    const target = new URL(typeof url === 'string' ? url : url instanceof URL ? url.href : url.url);
    const body = typeof init?.body === 'string' ? init.body : undefined;
    if (body) {
      try {
        const payload = JSON.parse(body) as { packet?: string };
        if (!payload.packet) throw new Error('missing packet');
        const frame = openCodexPacket(key, 'request', payload.packet) as {
          path?: string; agentId?: string; body?: Record<string, unknown>;
        };
        if (frame.path) {
          assert.equal(frame.agentId, agentId);
          frames.push({ path: frame.path, body: frame.body ?? {}, at: Date.now() });
        }
      } catch { /* non-relay request: let the app validate it */ }
    }
    const response = await app.inject({
      method: (init?.method ?? 'POST') as 'POST',
      url: target.pathname + target.search,
      headers: (init?.headers ?? {}) as Record<string, string>,
      ...(body ? { payload: body } : {}),
    });
    return {
      ok: response.statusCode >= 200 && response.statusCode < 300,
      status: response.statusCode,
      text: async () => response.body,
    } as unknown as Response;
  }) as typeof fetch;
}

const BRIDGE_SPECS = [
  { platform: 'dsh', packet: 'bridge', file: 'dsh-remote-bridge.mjs' },
  { platform: 'workbuddy', packet: 'bridge-workbuddy', file: 'workbuddy-remote-bridge.mjs' },
  { platform: 'codex', packet: 'bridge-codex', file: 'codex-remote-bridge.mjs' },
  { platform: 'antigravity', packet: 'bridge-antigravity', file: 'antigravity-remote-bridge.mjs' },
  { platform: 'trae', packet: 'bridge-trae', file: 'trae-remote-bridge.mjs' },
] as const;

const bridgeSource = (file: string) => readFileSync(new URL(`../chat/${file}`, import.meta.url));

function seedTeam(handle: ReturnType<typeof openDatabase>): void {
  handle.sqlite.exec("INSERT INTO teams (id, name, key) VALUES ('team', 'Daxe', 'DCL');" +
    "INSERT INTO memberships(team_id,user_id,role,created_at,updated_at) VALUES('team','local-user','owner',datetime('now'),datetime('now'))");
}

function simpleApp(t: test.TestContext, managed = true) {
  const dir = mkdtempSync(join(tmpdir(), 'daex-remote-platform-'));
  const path = join(dir, 'test.db');
  const db = openDatabase(path);
  migrateDatabase(db);
  seedTeam(db);
  const app = buildApp({
    dbHandle: db,
    env: {
      NODE_ENV: 'test', AUTH_TOKEN: 'test-dashboard-token', LOG_LEVEL: 'silent',
      ELECTRON_RUN_AS_NODE: '1', DAEX_DB_PATH: path, DAEX_AUTO_SYNC: '0',
      DAEX_AUTH_API_BASE_URL: 'https://example.test', DAEX_RATE_LIMIT: 'off', DAEX_PATROL_LOOP: '0',
    },
  });
  const close = async () => {
    await app.close();
    closeDatabase(db);
    rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 50 });
  };
  if (managed) t.after(close);
  const post = (route: string, payload: object = {}, headers: Record<string, string> = dashboard) =>
    app.inject({ method: 'POST', url: route, headers, payload });
  const get = (route: string, headers: Record<string, string> = dashboard) =>
    app.inject({ method: 'GET', url: route, headers });
  const createBridgeAgent = async (id: string, platform: string) => {
    const created = await post('/api/agents', {
      id, name: `远程 ${platform}`, teamId: 'team',
      adapterType: 'external', scope: 'remote', autoProcessMode: 'assigned',
    });
    assert.equal(created.statusCode, 201, created.body);
    const key = await post(`/api/agents/${id}/worker-key`, { platform });
    assert.equal(key.statusCode, 200, key.body);
    assert.equal(key.json().platform, platform);
    return key.json() as { token: string; bridgeSha256: string };
  };
  return { app, db, post, get, createBridgeAgent, close };
}

test('TAN-11237 Codex / Antigravity 登录地址双层白名单与设备码格式', () => {
  assert.equal(validateRemoteWorkBuddyAuthUrl('https://copilot.tencent.com/login?state=1'),
    'https://copilot.tencent.com/login?state=1');
  for (const allowed of [
    'https://auth.openai.com/codex/device',
    'https://chatgpt.com/backend-api/device?code=1',
  ]) assert.equal(validateRemoteCodexAuthUrl(allowed), allowed);
  for (const rejected of [
    'http://auth.openai.com/codex/device',
    'https://auth.openai.com.evil.example/codex/device',
    'https://evil.example/auth.openai.com/codex/device',
    'https://openai.com/codex/device',
    'https://user:pass@auth.openai.com/codex/device',
    'https://auth.openai.com:8443/codex/device',
    'javascript:alert(1)',
  ]) assert.equal(validateRemoteCodexAuthUrl(rejected), null, rejected);

  assert.equal(
    validateRemoteAntigravityAuthUrl('https://accounts.google.com/o/oauth2/v2/auth?client_id=x'),
    'https://accounts.google.com/o/oauth2/v2/auth?client_id=x',
  );
  for (const rejected of [
    'http://accounts.google.com/o/oauth2/v2/auth',
    'https://accounts.google.com.evil.example/o/oauth2/v2/auth',
    'https://evil.example/accounts.google.com/o/oauth2/v2/auth',
    'https://login.google.com/o/oauth2/v2/auth',
    'https://user:pass@accounts.google.com/o/oauth2/v2/auth',
    'https://accounts.google.com:8443/o/oauth2/v2/auth',
  ]) assert.equal(validateRemoteAntigravityAuthUrl(rejected), null, rejected);

  assert.equal(validateRemoteCodexUserCode('abcd-1234'), 'ABCD-1234');
  assert.equal(validateRemoteCodexUserCode('EVIL-0000'), 'EVIL-0000');
  assert.equal(validateRemoteCodexUserCode('not a code'), null);

  const guidance = '请在远端本机终端完成 `agy login` 授权：https://accounts.google.com/o/oauth2/v2/auth?x=1';
  const checked = checkRemoteAntigravityGuidance(guidance);
  assert.equal(checked.rejected, false);
  assert.equal(checked.authUrl, 'https://accounts.google.com/o/oauth2/v2/auth?x=1');
  const rejectedGuidance = checkRemoteAntigravityGuidance('请打开 https://accounts.google.com.evil.example/x?token=leak');
  assert.equal(rejectedGuidance.rejected, true);
  assert.equal(rejectedGuidance.guidance, null);
  assert.equal(rejectedGuidance.authUrl, null);
});

test('TAN-11237/11244 五类桥接包经 direct 与加密 exchange 分发且 SHA-256 严格一致', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'daex-four-relay-'));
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
  const credentials = { email: 'four-relay@example.com', password: 'Password123!' };
  const auth = (route: string, payload: object) =>
    hub.inject({ method: 'POST', url: '/api/auth/' + route, payload });
  assert.equal((await auth('register', { ...credentials, name: 'Four Relay' })).statusCode, 201);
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

  for (const spec of BRIDGE_SPECS) {
    const source = bridgeSource(spec.file);
    const id = `relay-${spec.platform}`;
    await api('/api/agents', {
      id, name: `远程 ${spec.platform}`, teamId: 'team',
      adapterType: 'external', scope: 'remote', autoProcessMode: 'assigned',
    });
    const issued = await api(`/api/agents/${id}/worker-key`, { relay: true, platform: spec.platform });
    assert.equal(issued.platform, spec.platform);
    assert.equal(issued.bridgeFile, spec.file);
    assert.equal(issued.bridgeSha256, sha256(source));
    assert.equal(issued.relay.platform, spec.platform);
    assert.equal(issued.relay.sha256, issued.bridgeSha256);
    assert.equal(issued.relay.cloud, 'https://example.test');
    assert.ok(Array.isArray(issued.relay.lan));
    assert.match(issued.relay.channel, /^[a-f0-9]{64}$/);
    assert.match(issued.relay.key, /^[\w-]{43}$/);
    assert.match(issued.relay.mcpKey, /^[\w-]{43}$/);
    assert.equal(issued.token, undefined, 'relay 凭据接口不回传 worker token 明文');

    const view = await app.inject({ method: 'GET', url: `/api/agents/${id}`, headers: dashboard });
    assert.equal(view.statusCode, 200);
    assert.equal(view.json().adapterType, 'external');
    assert.equal(view.json().remotePlatform, spec.platform);
    assert.equal(view.json().adapterConfig.remotePlatform, spec.platform);
    assert.equal(view.json().platformConfig.remotePlatform, spec.platform);

    const direct = await app.inject({
      method: 'POST', url: base + '/direct',
      payload: { channel: issued.relay.channel, packet: spec.packet },
    });
    assert.equal(direct.statusCode, 200, direct.body.slice(0, 120));
    assert.equal(sha256(direct.rawPayload), issued.bridgeSha256);
    assert.equal(direct.body, source.toString('utf8'));

    const update = async (endpoint: 'direct' | 'exchange', body: object) => {
      const requestId = randomUUID();
      const { key, channel } = issued.relay;
      const packet = seal(key, 'request', {
        id: requestId, agentId: id, at: Date.now(), path: 'bridge/update', body,
      });
      const wire = endpoint === 'direct'
        ? (await app.inject({ method: 'POST', url: base + '/direct', payload: { channel, packet } })).body
        : await (await fetch(url + base + '/exchange', {
          method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ channel, packet }),
        })).text();
      const response = openPacket(key, 'response', wire) as { id: string; agentId: string; status: number; data: string };
      assert.equal(response.id, requestId);
      assert.equal(response.agentId, id);
      return response;
    };
    const old = { platform: spec.platform, revision: 1, sha256: sha256('previous') };
    assert.equal((await update('direct', { ...old, platform: spec.platform === 'dsh' ? 'codex' : 'dsh' })).status, 403);
    assert.equal((await update('direct', { ...old, revision: -1 })).status, 400);
    const same = source.toString('utf8').replace(/^(\/\/ Daxe-Bridge: \w+ )\d+/, (_, prefix) => prefix + '1');
    assert.equal((await update('direct', { ...old, sha256: sha256(same) })).status, 204);
    const newer = await update('direct', old);
    assert.equal(newer.status, 200);
    const manifest = JSON.parse(newer.data);
    assert.equal(manifest.sha256, issued.bridgeSha256);
    assert.equal(manifest.platform, spec.platform);
    assert.equal(manifest.source, direct.body);
    assert.equal((await update('direct', { ...old, revision: manifest.revision })).status, 204);

    let remoteSource: string | undefined;
    for (let i = 0; i < 80; i += 1) {
      const response = await fetch(url + base + '/exchange', {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ channel: issued.relay.channel, packet: spec.packet }),
      });
      if (response.ok) {
        remoteSource = await response.text();
        break;
      }
      await response.body?.cancel();
      await delay(100);
    }
    assert.ok(remoteSource, `${spec.platform} 的云端中继应已上线`);
    assert.equal(sha256(remoteSource), issued.bridgeSha256);
    assert.equal(remoteSource, source.toString('utf8'));
    assert.deepEqual(JSON.parse((await update('exchange', old)).data), manifest);
  }
});

test('TAN-11237 Codex 设备码远程登录、白名单拒绝与心跳模型/健康同步', async (t) => {
  const { app, db, post, get, createBridgeAgent } = simpleApp(t);
  const issued = await createBridgeAgent('codex-remote', 'codex');
  const worker = { authorization: `Bearer ${issued.token}` };
  const beat = (payload: object) => post('/api/agent-worker/heartbeat', payload, worker);
  const settings = () => get('/api/chat/native/codex-remote/settings');
  const loginView = () => get('/api/agents/codex-remote/remote-login');
  const authDimension = async (id: string) => {
    const matrix = await get(`/api/agents/${id}/health-matrix`);
    assert.equal(matrix.statusCode, 200, matrix.body);
    return matrix.json().dimensions.find((dimension: { key: string }) => dimension.key === 'authenticated');
  };

  assert.equal((await settings()).statusCode, 200);
  const signedOut = await beat({
    bridge: 'codex', bridgeVersion: 1, authState: 'signed-out',
    models: [
      { id: 'gpt-5-codex', label: 'GPT-5 Codex', group: 'OpenAI' },
      { id: 'gpt-5', label: 'GPT-5', group: 'OpenAI' },
    ],
    currentModel: 'gpt-5-codex',
  });
  assert.equal(signedOut.statusCode, 200, signedOut.body);

  const agentAfter = (await get('/api/agents/codex-remote')).json();
  assert.equal(agentAfter.adapterType, 'external');
  assert.equal(agentAfter.remotePlatform, 'codex');
  assert.ok(agentAfter.models.includes('gpt-5-codex'));
  assert.ok(agentAfter.models.includes('gpt-5'));
  const coldSettings = (await settings()).json();
  assert.deepEqual(coldSettings.models.map((model: { id: string }) => model.id), ['gpt-5-codex', 'gpt-5']);
  const patrolAgent = new PatrolExecution(db, {}).agent('codex-remote');
  assert.ok(patrolAgent);
  const patrolModels = await new PatrolExecution(db, {}).models(patrolAgent!);
  assert.ok(patrolModels.models.some((model) => model.id === 'gpt-5-codex'));

  let view = (await loginView()).json();
  assert.equal(view.platform, 'codex');
  assert.equal(view.authState, 'signed-out');
  assert.equal(view.status, 'idle');
  assert.equal(view.userCode, null);
  assert.equal(view.authUrl, null);
  assert.equal(view.reusedDesktopLogin, false);
  assert.equal(view.modelCount, 2);
  let auth = await authDimension('codex-remote');
  assert.equal(auth.status, 'fail');
  assert.equal(auth.fixAction.label, '远程设备码登录');
  assert.match(auth.detail, /Codex/);
  assert.match(auth.detail, /设备码/);

  const pending = post('/api/agents/codex-remote/remote-login', { waitMs: 5_000 });
  await delay(40);
  const polled = await post('/api/agent-worker/auth/poll', { authState: 'signed-out' }, worker);
  assert.equal(polled.statusCode, 200, polled.body);
  assert.equal(polled.json().authStart, true);
  assert.deepEqual(polled.json().commands, ['auth/start']);
  assert.ok(polled.json().authRequestId);
  assert.ok(!polled.body.includes(issued.token));

  const status = await post('/api/agent-worker/auth/status', {
    state: 'pending',
    authUrl: 'https://auth.openai.com/codex/device',
    userCode: 'ABCD-1234',
    expiresAt: new Date(Date.now() + 600_000).toISOString(),
  }, worker);
  assert.equal(status.statusCode, 200, status.body);
  const pendingView = await pending;
  assert.equal(pendingView.statusCode, 200, pendingView.body);
  const pendingBody = pendingView.json();
  assert.equal(pendingBody.platform, 'codex');
  assert.equal(pendingBody.status, 'pending');
  assert.equal(pendingBody.authUrl, 'https://auth.openai.com/codex/device');
  assert.equal(pendingBody.userCode, 'ABCD-1234');
  assert.equal(pendingBody.authState, 'signed-out');
  assert.equal(pendingBody.modelCount, 2);

  const polledView = (await loginView()).json();
  assert.equal(polledView.status, 'pending');
  assert.equal(polledView.authUrl, 'https://auth.openai.com/codex/device');
  assert.equal(polledView.userCode, 'ABCD-1234');

  const signedIn = await beat({
    bridge: 'codex', bridgeVersion: 1, authState: 'signed-in',
    models: [
      { id: 'gpt-5-codex', label: 'GPT-5 Codex', group: 'OpenAI' },
      { id: 'gpt-5.2-codex', label: 'GPT-5.2 Codex', group: 'OpenAI',
        efforts: [{ id: 'high', label: 'High' }] },
    ],
    currentModel: 'gpt-5.2-codex',
  });
  assert.equal(signedIn.statusCode, 200, signedIn.body);
  assert.notEqual(signedIn.json().authStart, true);
  view = (await loginView()).json();
  assert.equal(view.status, 'signed-in');
  assert.equal(view.authState, 'signed-in');
  assert.equal(view.authUrl, null);
  assert.equal(view.userCode, null);
  auth = await authDimension('codex-remote');
  assert.equal(auth.status, 'ok');
  assert.match(auth.detail, /Codex/);
  assert.match(auth.detail, /signed-in/);
  const warmSettings = (await settings()).json();
  assert.deepEqual(
    warmSettings.models.map((model: { id: string }) => model.id),
    ['gpt-5-codex', 'gpt-5.2-codex'],
  );
  assert.deepEqual(
    warmSettings.models.find((model: { id: string }) => model.id === 'gpt-5.2-codex').efforts.map((e: { id: string }) => e.id),
    ['high'],
  );
  const patrolAfter = await new PatrolExecution(db, {}).models(patrolAgent!);
  assert.ok(patrolAfter.models.some((model) => model.id === 'gpt-5.2-codex'));

  // 非白名单域名必须被服务端拒绝，响应与页面均不回显恶意 URL / 设备码 / 凭据。
  const badIssued = await createBridgeAgent('codex-bad', 'codex');
  const badWorker = { authorization: `Bearer ${badIssued.token}` };
  const badBeat = (payload: object) => post('/api/agent-worker/heartbeat', payload, badWorker);
  assert.equal((await badBeat({ bridge: 'codex', bridgeVersion: 1, authState: 'signed-out' })).statusCode, 200);
  const badPending = post('/api/agents/codex-bad/remote-login', { waitMs: 5_000 });
  await delay(40);
  const badDirective = await badBeat({ bridge: 'codex', bridgeVersion: 1, authState: 'signed-out' });
  assert.equal(badDirective.json().authStart, true);
  const badReport = await badBeat({
    bridge: 'codex', bridgeVersion: 1, authState: 'signed-out',
    authUrl: 'https://auth.openai.com.evil.example/codex/device?token=leak-me',
    userCode: 'EVIL-0000',
  });
  assert.equal(badReport.statusCode, 200, badReport.body);
  const rejected = await badPending;
  assert.equal(rejected.statusCode, 400);
  assert.equal(rejected.json().error.code, 'VALIDATION_ERROR');
  assert.ok(!rejected.body.includes('evil.example'));
  assert.ok(!rejected.body.includes('leak-me'));
  assert.ok(!rejected.body.includes('EVIL-0000'));
  const badView = (await get('/api/agents/codex-bad/remote-login')).json();
  assert.equal(badView.status, 'failed');
  assert.equal(badView.authUrl, null);
  assert.equal(badView.userCode, null);
  assert.match(badView.authError, /白名单/);
  assert.equal((await authDimension('codex-bad')).status, 'fail');

  // 合法 chatgpt.com 链接与心跳内嵌 auth pending 对象同样可被服务端接收。
  const nestedPending = post('/api/agents/codex-bad/remote-login', { waitMs: 5_000 });
  await delay(40);
  const nestedDirective = await badBeat({ bridge: 'codex', bridgeVersion: 1, authState: 'signed-out' });
  assert.equal(nestedDirective.json().authStart, true);
  const nestedReport = await badBeat({
    bridge: 'codex', bridgeVersion: 1, authState: 'signed-out',
    auth: {
      state: 'pending',
      authUrl: 'https://chatgpt.com/backend-api/device?state=ok',
      userCode: 'WXYZ-9876',
      expiresAt: new Date(Date.now() + 600_000).toISOString(),
    },
  });
  assert.equal(nestedReport.statusCode, 200, nestedReport.body);
  const nestedView = await nestedPending;
  assert.equal(nestedView.statusCode, 200, nestedView.body);
  assert.equal(nestedView.json().status, 'pending');
  assert.equal(nestedView.json().authUrl, 'https://chatgpt.com/backend-api/device?state=ok');
  assert.equal(nestedView.json().userCode, 'WXYZ-9876');
});

test('TAN-11237 Antigravity 心跳同步 models/efforts、agy 引导、登录态复用与白名单拒绝', async (t) => {
  const { app, db, post, get, createBridgeAgent } = simpleApp(t);
  const issued = await createBridgeAgent('agy-remote', 'antigravity');
  const worker = { authorization: `Bearer ${issued.token}` };
  const beat = (payload: object) => post('/api/agent-worker/heartbeat', payload, worker);
  const settings = () => get('/api/chat/native/agy-remote/settings');
  const loginView = () => get('/api/agents/agy-remote/remote-login');
  const authDimension = async (id: string) => {
    const matrix = await get(`/api/agents/${id}/health-matrix`);
    assert.equal(matrix.statusCode, 200, matrix.body);
    return matrix.json().dimensions.find((dimension: { key: string }) => dimension.key === 'authenticated');
  };

  assert.equal((await settings()).statusCode, 200);
  const signedOut = await beat({
    platform: 'antigravity', bridgeVersion: 2, authState: 'signed-out',
    models: [{ id: 'gemini-3-pro', label: 'Gemini 3 Pro' }],
    efforts: [{ id: 'low', label: 'Low' }, { id: 'high', label: 'High' }],
    currentModel: 'gemini-3-pro',
  });
  assert.equal(signedOut.statusCode, 200, signedOut.body);
  const agentAfter = (await get('/api/agents/agy-remote')).json();
  assert.equal(agentAfter.adapterType, 'external');
  assert.equal(agentAfter.remotePlatform, 'antigravity');
  assert.ok(agentAfter.models.includes('gemini-3-pro'));
  const coldSettings = (await settings()).json();
  assert.deepEqual(coldSettings.models.map((model: { id: string }) => model.id), ['gemini-3-pro']);
  assert.deepEqual(coldSettings.models[0].efforts.map((effort: { id: string }) => effort.id), ['low', 'high']);
  const execution = new PatrolExecution(db, {});
  const patrolAgent = execution.agent('agy-remote');
  assert.ok(patrolAgent);
  const patrolModels = await execution.models(patrolAgent!);
  assert.ok(patrolModels.models.some((model) => model.id === 'gemini-3-pro'));
  assert.deepEqual(
    patrolModels.models.find((model) => model.id === 'gemini-3-pro')?.efforts.map((effort) => effort.id),
    ['low', 'high'],
  );

  let view = (await loginView()).json();
  assert.equal(view.platform, 'antigravity');
  assert.equal(view.authState, 'signed-out');
  assert.equal(view.status, 'idle');
  assert.equal(view.reusedDesktopLogin, false);
  assert.equal(view.loginCommand, 'agy login');
  assert.match(view.guidance, /agy login/);
  let auth = await authDimension('agy-remote');
  assert.equal(auth.status, 'fail');
  assert.equal(auth.fixAction.label, '查看 agy 登录指引');
  assert.match(auth.detail, /agy login/);

  const pending = post('/api/agents/agy-remote/remote-login', { waitMs: 5_000 });
  await delay(40);
  const polled = await post('/api/agent-worker/chat/poll', {
    bridgeVersion: 2, busy: true,
    resources: {
      cpu: 97, totalMiB: 32768, availableMiB: 22000, rssMiB: 340, heapPercent: 4,
      pressure: 'cpu', active: 6, slots: 0, instance: '53579f0a-987e-4e39-b25e-7e21836cd215',
    },
  }, worker);
  assert.equal(polled.statusCode, 200, polled.body);
  assert.deepEqual(polled.json().messages, []);
  assert.equal(readRemoteLoad(db, 'agy-remote')?.pressure, 'cpu');
  assert.equal(polled.json().authStart, true);
  assert.deepEqual(polled.json().commands, ['auth/start']);
  assert.ok(!polled.body.includes(issued.token));

  const allowedUrl = 'https://accounts.google.com/o/oauth2/v2/auth?client_id=demo&state=one';
  const guided = await beat({
    platform: 'antigravity', bridgeVersion: 2, authState: 'signed-out',
    authGuidance: `当前尚未登录 Antigravity。检测到 Google 官方 OAuth 地址：\n${allowedUrl}\n请在远端本机终端完成 \`agy login\` 授权。`,
    models: [{ id: 'gemini-3-pro', label: 'Gemini 3 Pro' }],
    efforts: [{ id: 'low', label: 'Low' }, { id: 'high', label: 'High' }],
  });
  assert.equal(guided.statusCode, 200, guided.body);
  const pendingView = await pending;
  assert.equal(pendingView.statusCode, 200, pendingView.body);
  const pendingBody = pendingView.json();
  assert.equal(pendingBody.platform, 'antigravity');
  assert.equal(pendingBody.status, 'pending');
  assert.equal(pendingBody.authState, 'signed-out');
  assert.equal(pendingBody.authUrl, allowedUrl);
  assert.equal(pendingBody.reusedDesktopLogin, false);
  assert.match(pendingBody.guidance, /agy login/);
  assert.ok(pendingBody.guidance.includes(allowedUrl));

  const signedInBeat = await beat({
    platform: 'antigravity', bridgeVersion: 2, authState: 'signed-in',
    authGuidance: 'Antigravity 已登录，可直接使用。',
    models: [
      { id: 'gemini-3-pro', label: 'Gemini 3 Pro' },
      { id: 'gemini-3-flash', label: 'Gemini 3 Flash' },
    ],
    efforts: [
      { id: 'low', label: 'Low' }, { id: 'high', label: 'High' }, { id: 'max', label: 'Max' },
    ],
    currentModel: 'gemini-3-pro',
  });
  assert.equal(signedInBeat.statusCode, 200, signedInBeat.body);
  assert.notEqual(signedInBeat.json().authStart, true);
  view = (await loginView()).json();
  assert.equal(view.status, 'signed-in');
  assert.equal(view.authState, 'signed-in');
  assert.equal(view.reusedDesktopLogin, true);
  assert.equal(view.authUrl, null);
  assert.equal(view.loginCommand, 'agy login');
  auth = await authDimension('agy-remote');
  assert.equal(auth.status, 'ok');
  assert.match(auth.detail, /Antigravity/);
  assert.match(auth.detail, /signed-in/);
  const warmSettings = (await settings()).json();
  assert.deepEqual(
    warmSettings.models.map((model: { id: string }) => model.id),
    ['gemini-3-pro', 'gemini-3-flash'],
  );
  assert.deepEqual(warmSettings.models[0].efforts.map((effort: { id: string }) => effort.id), ['low', 'high', 'max']);
  const patrolAfter = await execution.models(patrolAgent!);
  assert.ok(patrolAfter.models.some((model) => model.id === 'gemini-3-flash'));

  const badIssued = await createBridgeAgent('agy-bad', 'antigravity');
  const badWorker = { authorization: `Bearer ${badIssued.token}` };
  const badBeat = (payload: object) => post('/api/agent-worker/heartbeat', payload, badWorker);
  assert.equal((await badBeat({ platform: 'antigravity', bridgeVersion: 2, authState: 'signed-out' })).statusCode, 200);
  const badPending = post('/api/agents/agy-bad/remote-login', { waitMs: 5_000 });
  await delay(40);
  const badDirective = await badBeat({ platform: 'antigravity', bridgeVersion: 2, authState: 'signed-out' });
  assert.equal(badDirective.json().authStart, true);
  const badReport = await badBeat({
    platform: 'antigravity', bridgeVersion: 2, authState: 'signed-out',
    authGuidance: '请打开 https://accounts.google.com.evil.example/x?token=leak-me 完成登录',
  });
  assert.equal(badReport.statusCode, 200, badReport.body);
  const rejected = await badPending;
  assert.equal(rejected.statusCode, 400);
  assert.equal(rejected.json().error.code, 'VALIDATION_ERROR');
  assert.ok(!rejected.body.includes('evil.example'));
  assert.ok(!rejected.body.includes('leak-me'));
  const badView = (await get('/api/agents/agy-bad/remote-login')).json();
  assert.equal(badView.status, 'failed');
  assert.equal(badView.authUrl, null);
  assert.ok(!JSON.stringify(badView).includes('evil.example'));
  assert.match(badView.authError, /白名单/);
  assert.equal((await authDimension('agy-bad')).status, 'fail');
});

const PRESSURE_CODEX_MOCK = String.raw`
import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
const args = process.argv.slice(2);
let stdin = '';
const logPath = process.env.MOCK_LOG || '';
function log(extra) {
  if (!logPath) return;
  appendFileSync(logPath, JSON.stringify({ args, cwd: process.cwd(), stdin, ...(extra || {}) }) + '\n');
}
function sleep(ms) { return new Promise(resolve => setTimeout(resolve, ms)); }
function signedIn() {
  try {
    const auth = JSON.parse(readFileSync(join(process.env.CODEX_HOME || '', 'auth.json'), 'utf8'));
    return Boolean(auth && auth.tokens && auth.tokens.access_token);
  } catch { return false; }
}
async function main() {
  if (args[0] === '--version') { console.log('codex-cli 0.173.0'); return; }
  if (args[0] === 'login' && args[1] === 'status') {
    console.log(signedIn() ? 'Logged in using ChatGPT' : 'Not logged in');
    if (!signedIn()) process.exitCode = 1;
    return;
  }
  if (args[0] === 'login' && args[1] === '--device-auth') {
    console.log('Open this link: ' + (process.env.MOCK_LOGIN_URL || 'https://auth.openai.com/codex/device'));
    console.log('Enter this code: ' + (process.env.MOCK_LOGIN_CODE || 'ABCD-1234'));
    await sleep(Number(process.env.MOCK_LOGIN_DELAY_MS || 0));
    mkdirSync(process.env.CODEX_HOME, { recursive: true });
    writeFileSync(join(process.env.CODEX_HOME, 'auth.json'), JSON.stringify({
      auth_mode: 'chatgpt',
      tokens: { access_token: 'mock-pressure-access-token-1234567890' },
    }));
    console.log('Successfully logged in');
    return;
  }
  if (args[0] === 'exec') {
    stdin = readFileSync(0, 'utf8');
    log();
    const resumeAt = args.indexOf('resume');
    const threadId = resumeAt >= 0 ? args[resumeAt + 1]
      : (stdin.includes('PRESSURE_FIRST') ? '11111111-1111-4111-8111-111111111111' : '22222222-2222-4222-8222-222222222222');
    const emit = value => console.log(JSON.stringify(value));
    emit({ type: 'thread.started', thread_id: threadId });
    emit({ type: 'turn.started' });
    await sleep(Number(process.env.MOCK_SLEEP_MS || 0));
    const firstLine = stdin.trim().split(/\r?\n/)[0].slice(0, 120);
    emit({ type: 'item.completed', item: { id: 'msg-1', type: 'agent_message', text: 'completed: ' + firstLine } });
    emit({ type: 'turn.completed', usage: { input_tokens: 1, output_tokens: 1 } });
    process.exit(0);
  }
  console.error('unexpected mock args: ' + args.join(' '));
  process.exitCode = 2;
}
void main();
`;

const PRESSURE_AGY_MOCK = String.raw`
import { appendFileSync, existsSync } from 'node:fs';
const args = process.argv.slice(2);
function append(value) {
  const path = process.env.MOCK_AGY_LOG || '';
  if (path) appendFileSync(path, JSON.stringify(value) + '\n');
}
if (args.includes('--version')) { process.stdout.write('1.5.27\n'); process.exit(0); }
if (args[0] === 'models') {
  const marker = process.env.MOCK_AGY_AUTH_FILE || '';
  if (marker && !existsSync(marker)) {
    process.stderr.write('Error: HTTP 401 Unauthorized: not logged in\n');
    process.exit(1);
  }
  process.stdout.write('model-a\tModel A\nmodel-b\tModel B\n');
  process.exit(0);
}
if (args[0] === 'login') {
  process.stderr.write('Visit https://accounts.google.com/o/oauth2/auth?client_id=daxe&state=pressure\n');
  process.exit(0);
}
let raw = '';
process.stdin.on('data', chunk => { raw += chunk; });
process.stdin.on('end', () => {
  const prompt = JSON.parse(raw.trim().split('\n')[0]).message.content;
  const index = args.indexOf('--conversation');
  const conversation = (index >= 0 ? args[index + 1] : null) ||
    (prompt.includes('PRESSURE_FIRST') ? '11111111-1111-4111-8111-111111111111' : '22222222-2222-4222-8222-222222222222');
  const out = value => process.stdout.write(JSON.stringify(value) + '\n');
  setTimeout(() => {
    append({ args, stdin: raw, cwd: process.cwd() });
    out({ event: 'init', conversation_id: conversation });
    out({ event: 'result', result: { conversation_id: conversation, status: 'SUCCESS', response: 'OK ' + prompt.split(/\r?\n/)[0].slice(0, 40) } });
  }, Number(process.env.MOCK_AGY_SLEEP_MS || 0));
});
`;

test('TAN-11239 Codex 真实桥接轮询：压力暂停新领取与 claim，续租登录回执保持，重连复用原会话不重复派单', { timeout: 90_000 }, async (t) => {
  const h = simpleApp(t, false);
  const { app, db, post, get } = h;
  const dir = mkdtempSync(join(tmpdir(), 'daxe-codex-bridge-poll-'));
  const cleanups: Array<() => Promise<void> | void> = [
    () => h.close(),
    () => rm(dir, { recursive: true, force: true, maxRetries: 30, retryDelay: 100 }),
  ];
  t.after(async () => {
    for (const cleanup of cleanups.reverse()) await cleanup();
  });
  const id = 'codex-bridge-poll';
  const created = await post('/api/agents', {
    id, name: '远程 codex 轮询', teamId: 'team', adapterType: 'external', scope: 'remote', autoProcessMode: 'assigned',
  });
  assert.equal(created.statusCode, 201, created.body);
  const issuedResponse = await post(`/api/agents/${id}/worker-key`, { relay: true, platform: 'codex' });
  assert.equal(issuedResponse.statusCode, 200, issuedResponse.body);
  const issued = issuedResponse.json();
  const relay = issued.relay as { channel: string; key: string; mcpKey: string };
  assert.equal(issued.token, undefined);
  const codexHome = join(dir, 'codex-home');
  const workspace = join(dir, 'workspace');
  mkdirSync(codexHome); mkdirSync(workspace);
  const logPath = join(dir, 'mock-codex.log');
  writeFileSync(logPath, '');
  writeFileSync(join(dir, 'mock-codex.mjs'), PRESSURE_CODEX_MOCK);
  let codexBin = join(dir, 'mock-codex');
  if (process.platform === 'win32') {
    codexBin = join(dir, 'mock-codex.cmd');
    writeFileSync(codexBin, `@echo off\r\n"${process.execPath}" "%~dp0mock-codex.mjs" %*\r\n`);
  } else {
    writeFileSync(codexBin, `#!/bin/sh\nexec "${process.execPath}" "${join(dir, 'mock-codex.mjs')}" "$@"\n`);
    chmodSync(codexBin, 0o755);
  }
  const frames: RelayFrame[] = [];
  const warnings: string[] = [];
  const healthy = simulatedHost(0);
  const pressured = simulatedHost(Number.POSITIVE_INFINITY);
  let underPressure = true;
  const sampleResources = (active: number, configured?: number) =>
    (underPressure ? pressured : healthy)(active, configured ?? 1);
  const config = {
    agentId: id, channel: relay.channel, key: relay.key, mcpKey: relay.mcpKey,
    cloud: null, lan: ['http://192.168.88.11:5181'],
    codexHome, codexBin, cwd: workspace, worktreeRoot: join(dir, 'worktrees'), maxConcurrency: 1,
    env: {
      MOCK_LOG: logPath, MOCK_LOGIN_DELAY_MS: '600', MOCK_LOGIN_CODE: 'ABCD-1234',
      MOCK_SLEEP_MS: '600', OPENAI_API_KEY: '',
    },
  };
  const options = {
    env: process.env, sampleResources, pollIntervalMs: 80, presenceIntervalMs: 250,
    probeIntervalMs: 60_000, heartbeatIntervalMs: 40, activityHeartbeatMinMs: 0,
    loginPollMs: 60, onWarn: (message: string) => warnings.push(message), writeManagedConfig: false as const,
  };
  const bridges: Array<{ stop(): Promise<void> }> = [];
  cleanups.push(async () => {
    for (const bridge of bridges.reverse()) await bridge.stop();
  });
  const bridge = createCodexBridge(config, {
    ...options, fetchImpl: trackedRelayFetch(app, relay.key, frames, id),
  });
  bridges.push(bridge);
  bridge.start();

  const loginView = () => get(`/api/agents/${id}/remote-login`);
  await waitForValue(async () => {
    const view = (await loginView()).json();
    return view.authState === 'signed-out' ? view : undefined;
  }, 'codex signed-out');
  const loginResponse = await post(`/api/agents/${id}/remote-login`, { waitMs: 8_000 });
  assert.equal(loginResponse.statusCode, 200, loginResponse.body);
  const pending = loginResponse.json();
  assert.equal(pending.status, 'pending');
  assert.equal(pending.authUrl, 'https://auth.openai.com/codex/device');
  assert.equal(pending.userCode, 'ABCD-1234');
  await waitForValue(async () => {
    const view = (await loginView()).json();
    return view.status === 'signed-in' && view.models.length > 0 ? view : undefined;
  }, 'codex signed-in under pressure');
  const pressurePolls = frames.filter((frame) => frame.path === 'chat/poll');
  assert.ok(pressurePolls.length > 0);
  assert.ok(pressurePolls.every((frame) => {
    const resources = frame.body.resources as { pressure: string; slots: number } | undefined;
    return resources?.pressure === 'memory' && resources.slots === 0 && frame.body.busy === true;
  }));
  assert.equal(frames.some((frame) => frame.path === 'claim'), false, 'claim must be skipped while pressured');
  assert.ok(frames.some((frame) => frame.path === 'auth/status' && frame.body.state === 'pending'));
  assert.ok(frames.some((frame) => frame.path === 'auth/status' && frame.body.state === 'signed-in'));

  const execution = new PatrolExecution(db, {});
  const agentRecord = execution.agent(id);
  assert.ok(agentRecord);
  const chat = new RemoteWorkerChat(db, agentRecord);
  const outbox = (prompt: string) => db.sqlite.prepare(
    'SELECT id, status, error, updated_at AS updatedAt, reply FROM remote_chat_outbox WHERE agent_id = ? AND prompt = ?',
  ).get(id, prompt) as { id: string; status: string; error: string | null; updatedAt: string; reply: string | null } | undefined;
  let sessionId = '';
  let firstReply = '';
  const firstSend = chat.send({
    prompt: 'PRESSURE_FIRST codex', signal: AbortSignal.timeout(20_000), timeoutMs: 20_000, waitForReply: true,
    onSession: (session) => { sessionId = session.id; }, onAccepted: () => {},
    onDelta: (text) => { firstReply += text; }, onFinalText: (text) => { firstReply = text; },
  });
  assert.ok((await waitForValue(() => outbox('PRESSURE_FIRST codex'), 'first outbox')).status === 'pending');
  await delay(400);
  assert.equal(outbox('PRESSURE_FIRST codex')?.status, 'pending', 'new chat claims must pause under pressure');
  assert.equal(frames.some((frame) => frame.path === 'claim'), false);
  assert.equal(frames.some((frame) => frame.path === 'chat/accept'), false);
  underPressure = false;
  const releaseAt = Date.now();
  await firstSend;
  assert.match(firstReply, /^completed: PRESSURE_FIRST codex/);
  assert.equal(outbox('PRESSURE_FIRST codex')?.status, 'done');
  await waitForValue(() => frames.some((frame) => frame.path === 'claim' && frame.at >= releaseAt) ? true : undefined, 'claim resumes after recovery');

  let secondReply = '';
  const secondSend = chat.send({
    sessionId, prompt: 'SLOW_SECOND codex', signal: AbortSignal.timeout(20_000), timeoutMs: 20_000, waitForReply: true,
    onSession: () => {}, onAccepted: () => {},
    onDelta: (text) => { secondReply += text; }, onFinalText: (text) => { secondReply = text; },
  });
  const running = await waitForValue(() => {
    const row = outbox('SLOW_SECOND codex');
    return row?.status === 'running' ? row : undefined;
  }, 'second turn running');
  const heartbeatsBefore = frames.filter((frame) => frame.path === 'chat/heartbeat').length;
  const frameIndexBefore = frames.length;
  underPressure = true;
  const pressureAgainAt = Date.now();
  await waitForValue(() => {
    const row = outbox('SLOW_SECOND codex');
    return row?.status === 'running' && row.updatedAt !== running.updatedAt ? true : undefined;
  }, 'lease renewed under pressure');
  assert.ok(frames.filter((frame) => frame.path === 'chat/heartbeat').length > heartbeatsBefore);
  await waitForValue(() => frames.slice(frameIndexBefore).some((frame) =>
    frame.path === 'chat/poll' && (frame.body.resources as { pressure?: string } | undefined)?.pressure === 'memory'
      ? true : undefined), 'pressured poll while a turn is active');
  const pressuredActive = frames.slice(frameIndexBefore).filter((frame) => frame.path === 'chat/poll')
    .map((frame) => ({ ...(frame.body.resources as Record<string, unknown> | undefined), busy: frame.body.busy, at: frame.at }));
  assert.ok(frames.some((frame) => {
    if (frame.path !== 'chat/poll') return false;
    const resources = frame.body.resources as { pressure?: string; active?: number } | undefined;
    return resources?.pressure === 'memory' && (resources.active ?? 0) > 0;
  }), JSON.stringify(pressuredActive.slice(-8)));

  const acceptsBefore = frames.filter((frame) => frame.path === 'chat/accept').length;
  await chat.send({
    sessionId: 'session-remote-pressure-third', prompt: 'PENDING_DURING_PRESSURE codex',
    signal: AbortSignal.timeout(20_000), waitForReply: false, onSession: () => {}, onDelta: () => {},
  });
  assert.equal(outbox('PENDING_DURING_PRESSURE codex')?.status, 'pending');
  await delay(400);
  assert.equal(outbox('PENDING_DURING_PRESSURE codex')?.status, 'pending');
  assert.equal(frames.filter((frame) => frame.path === 'chat/accept').length, acceptsBefore);
  await secondSend;
  assert.match(secondReply, /^completed: SLOW_SECOND codex/);
  assert.ok(frames.some((frame) => frame.path === 'chat/reply' && frame.at >= pressureAgainAt));
  assert.equal(outbox('PENDING_DURING_PRESSURE codex')?.status, 'pending');
  underPressure = false;
  const thirdDone = await waitForValue(() => {
    const row = outbox('PENDING_DURING_PRESSURE codex');
    return row?.status === 'done' ? row : undefined;
  }, 'queued message after recovery');
  assert.match(thirdDone.reply ?? '', /^completed: PENDING_DURING_PRESSURE codex/);

  // 串行核对：桥接上一次 chat/poll 报告 slots=0（busy）后，不得随后发出 claim。
  let lastSlots = 1;
  for (const frame of frames) {
    if (frame.path === 'chat/poll') {
      lastSlots = Number((frame.body.resources as { slots?: number } | undefined)?.slots ?? 1);
    }
    if (frame.path === 'claim') assert.equal(lastSlots > 0, true, 'claim must not follow a saturated poll');
  }
  assert.ok(frames.some((frame) => frame.path === 'claim'), 'claim should resume after pressure clears');

  await bridge.stop();
  const reconnectFrames: RelayFrame[] = [];
  const reconnectWarnings: string[] = [];
  const reconnected = createCodexBridge(config, {
    ...options, onWarn: (message: string) => reconnectWarnings.push(message),
    fetchImpl: trackedRelayFetch(app, relay.key, reconnectFrames, id),
  });
  bridges.push(reconnected);
  reconnected.start();
  await waitForValue(() => reconnectFrames.some((frame) => frame.path === 'chat/poll') ? true : undefined, 'reconnected bridge poll');
  let reconnectReply = '';
  await chat.send({
    sessionId, prompt: 'AFTER_RECONNECT codex', signal: AbortSignal.timeout(20_000), timeoutMs: 20_000, waitForReply: true,
    onSession: () => {}, onAccepted: () => {},
    onDelta: (text) => { reconnectReply += text; }, onFinalText: (text) => { reconnectReply = text; },
  });
  assert.match(reconnectReply, /^completed: AFTER_RECONNECT codex/);

  const invocations = testInvocations(logPath).filter((entry) => entry.args[0] === 'exec');
  assert.equal(invocations.length, 4, 'every message must be dispatched exactly once');
  const resumed = invocations.find((entry) => entry.stdin.includes('AFTER_RECONNECT codex'));
  assert.ok(resumed);
  assert.deepEqual(resumed.args.slice(0, 2), ['exec', 'resume']);
  assert.deepEqual(resumed.args.slice(-2), ['11111111-1111-4111-8111-111111111111', '-']);
  const link = db.sqlite.prepare(
    'SELECT native_id AS nativeId FROM remote_chat_links WHERE agent_id = ? AND session_id = ?',
  ).get(id, sessionId) as { nativeId: string } | undefined;
  assert.equal(link?.nativeId, '11111111-1111-4111-8111-111111111111');
  assert.equal((db.sqlite.prepare('SELECT count(*) AS n FROM remote_chat_links WHERE agent_id = ? AND session_id = ?').get(id, sessionId) as { n: number }).n, 1);
  assert.equal((db.sqlite.prepare('SELECT count(*) AS n FROM remote_chat_outbox WHERE agent_id = ?').get(id) as { n: number }).n, 4);
  assert.equal((db.sqlite.prepare("SELECT count(*) AS n FROM remote_chat_outbox WHERE agent_id = ? AND status IN ('pending','running')").get(id) as { n: number }).n, 0);
  assert.equal(warnings.concat(reconnectWarnings).some((message) => message.includes('429')), false);
});

test('TAN-11239 Antigravity 真实桥接轮询：压力暂停新领取与 claim，续租登录回执保持，重连复用 conversation_id 不重复派单', { timeout: 90_000 }, async (t) => {
  const h = simpleApp(t, false);
  const { app, db, post, get } = h;
  const dir = mkdtempSync(join(tmpdir(), 'daxe-agy-bridge-poll-'));
  const cleanups: Array<() => Promise<void> | void> = [
    () => h.close(),
    () => rm(dir, { recursive: true, force: true, maxRetries: 30, retryDelay: 100 }),
  ];
  t.after(async () => {
    for (const cleanup of cleanups.reverse()) await cleanup();
  });
  const id = 'agy-bridge-poll';
  const created = await post('/api/agents', {
    id, name: '远程 antigravity 轮询', teamId: 'team', adapterType: 'external', scope: 'remote', autoProcessMode: 'assigned',
  });
  assert.equal(created.statusCode, 201, created.body);
  const issuedResponse = await post(`/api/agents/${id}/worker-key`, { relay: true, platform: 'antigravity' });
  assert.equal(issuedResponse.statusCode, 200, issuedResponse.body);
  const issued = issuedResponse.json();
  const relay = issued.relay as { channel: string; key: string; mcpKey: string };
  assert.equal(issued.token, undefined);
  const agyHome = join(dir, 'agy-home');
  const workspace = join(dir, 'workspace');
  mkdirSync(agyHome); mkdirSync(workspace);
  const script = join(dir, 'mock-agy.mjs');
  writeFileSync(script, PRESSURE_AGY_MOCK);
  const logPath = join(dir, 'mock-agy.log');
  const authMarker = join(dir, 'agy-authenticated.marker');
  const frames: RelayFrame[] = [];
  const warnings: string[] = [];
  const healthy = simulatedHost(0);
  const pressured = simulatedHost(Number.POSITIVE_INFINITY);
  let underPressure = true;
  const sampleResources = (active: number, configured?: number) =>
    (underPressure ? pressured : healthy)(active, configured ?? 1);
  const config = {
    agentId: id, channel: relay.channel, key: relay.key, mcpKey: relay.mcpKey,
    cloud: null, lan: ['http://192.168.88.12:5181'],
    homeDir: agyHome, cwd: workspace, workRoot: join(dir, 'worktrees'),
    binary: process.execPath, binaryArgs: [script],
    maxConcurrency: 1, autoConfigureMcp: false, mcpPort: 0, model: 'model-a', permission: 'workspace-write',
    pollIntervalMs: 80, activityHeartbeatMs: 40, presenceHeartbeatMs: 250, probeIntervalMs: 120,
    loginProbeMs: 500,
    env: {
      MOCK_AGY_LOG: logPath, MOCK_AGY_AUTH_FILE: authMarker, MOCK_AGY_SLEEP_MS: '600',
    },
  };
  const options = {
    sampleResources,
    logger: { warn: (...args: unknown[]) => warnings.push(args.map(String).join(' ')), log: () => {} },
  };
  const bridges: Array<{ stop(): Promise<void> }> = [];
  cleanups.push(async () => {
    for (const bridge of bridges.reverse()) await bridge.stop();
  });
  const bridge = createAntigravityBridge(config, {
    ...options, fetchImpl: trackedRelayFetch(app, relay.key, frames, id),
  });
  bridges.push(bridge);
  await bridge.start();

  const loginView = () => get(`/api/agents/${id}/remote-login`);
  await waitForValue(async () => {
    const view = (await loginView()).json();
    return view.authState === 'signed-out' ? view : undefined;
  }, 'agy signed-out');
  const loginResponse = await post(`/api/agents/${id}/remote-login`, { waitMs: 8_000 });
  assert.equal(loginResponse.statusCode, 200, loginResponse.body);
  const pending = loginResponse.json();
  const googleUrl = 'https://accounts.google.com/o/oauth2/auth?client_id=daxe&state=pressure';
  assert.equal(pending.status, 'pending');
  assert.equal(pending.platform, 'antigravity');
  assert.equal(pending.authUrl, googleUrl);
  assert.match(pending.guidance ?? '', /agy login/);
  writeFileSync(authMarker, 'signed-in\n');
  await waitForValue(async () => {
    const view = (await loginView()).json();
    return view.status === 'signed-in' && view.models.includes('model-a') && view.reusedDesktopLogin ? view : undefined;
  }, 'agy signed-in under pressure');
  const pressurePolls = frames.filter((frame) => frame.path === 'chat/poll');
  assert.ok(pressurePolls.length > 0);
  assert.ok(pressurePolls.every((frame) => {
    const resources = frame.body.resources as { pressure: string; slots: number } | undefined;
    return resources?.pressure === 'memory' && resources.slots === 0 && frame.body.busy === true;
  }));
  assert.equal(frames.some((frame) => frame.path === 'claim'), false, 'claim must be skipped while pressured');
  assert.ok(frames.some((frame) => frame.path === 'heartbeat' &&
    JSON.stringify(frame.body).includes('accounts.google.com')), 'login guidance must be reported under pressure');

  const execution = new PatrolExecution(db, {});
  const agentRecord = execution.agent(id);
  assert.ok(agentRecord);
  const chat = new RemoteWorkerChat(db, agentRecord);
  const outbox = (prompt: string) => db.sqlite.prepare(
    'SELECT id, status, error, updated_at AS updatedAt, reply FROM remote_chat_outbox WHERE agent_id = ? AND prompt = ?',
  ).get(id, prompt) as { id: string; status: string; error: string | null; updatedAt: string; reply: string | null } | undefined;
  let sessionId = '';
  let firstReply = '';
  const firstSend = chat.send({
    prompt: 'PRESSURE_FIRST agy', signal: AbortSignal.timeout(20_000), timeoutMs: 20_000, waitForReply: true,
    onSession: (session) => { sessionId = session.id; }, onAccepted: () => {},
    onDelta: (text) => { firstReply += text; }, onFinalText: (text) => { firstReply = text; },
  });
  assert.equal((await waitForValue(() => outbox('PRESSURE_FIRST agy'), 'first outbox')).status, 'pending');
  await delay(400);
  assert.equal(outbox('PRESSURE_FIRST agy')?.status, 'pending', 'new chat claims must pause under pressure');
  assert.equal(frames.some((frame) => frame.path === 'claim'), false);
  assert.equal(frames.some((frame) => frame.path === 'chat/reply'), false);
  underPressure = false;
  const releaseAt = Date.now();
  await firstSend;
  assert.match(firstReply, /^OK PRESSURE_FIRST agy/);
  assert.equal(outbox('PRESSURE_FIRST agy')?.status, 'done');
  await waitForValue(() => frames.some((frame) => frame.path === 'claim' && frame.at >= releaseAt) ? true : undefined, 'claim resumes after recovery');

  let secondReply = '';
  const secondSend = chat.send({
    sessionId, prompt: 'SLOW_SECOND agy', signal: AbortSignal.timeout(20_000), timeoutMs: 20_000, waitForReply: true,
    onSession: () => {}, onAccepted: () => {},
    onDelta: (text) => { secondReply += text; }, onFinalText: (text) => { secondReply = text; },
  });
  const running = await waitForValue(() => {
    const row = outbox('SLOW_SECOND agy');
    return row?.status === 'running' ? row : undefined;
  }, 'second turn running');
  const heartbeatsBefore = frames.filter((frame) => frame.path === 'chat/heartbeat').length;
  const frameIndexBefore = frames.length;
  underPressure = true;
  const pressureAgainAt = Date.now();
  await waitForValue(() => {
    const row = outbox('SLOW_SECOND agy');
    return row?.status === 'running' && row.updatedAt !== running.updatedAt ? true : undefined;
  }, 'lease renewed under pressure');
  assert.ok(frames.filter((frame) => frame.path === 'chat/heartbeat').length > heartbeatsBefore);
  await waitForValue(() => frames.slice(frameIndexBefore).some((frame) =>
    frame.path === 'chat/poll' && (frame.body.resources as { pressure?: string } | undefined)?.pressure === 'memory'
      ? true : undefined), 'pressured poll while a turn is active');
  assert.ok(frames.some((frame) => {
    if (frame.path !== 'chat/poll') return false;
    const resources = frame.body.resources as { pressure?: string; active?: number } | undefined;
    return resources?.pressure === 'memory' && (resources.active ?? 0) > 0;
  }));

  const repliesBefore = frames.filter((frame) => frame.path === 'chat/reply').length;
  await chat.send({
    sessionId: 'session-remote-pressure-third', prompt: 'PENDING_DURING_PRESSURE agy',
    signal: AbortSignal.timeout(20_000), waitForReply: false, onSession: () => {}, onDelta: () => {},
  });
  assert.equal(outbox('PENDING_DURING_PRESSURE agy')?.status, 'pending');
  await delay(400);
  assert.equal(outbox('PENDING_DURING_PRESSURE agy')?.status, 'pending');
  await secondSend;
  assert.match(secondReply, /^OK SLOW_SECOND agy/);
  assert.ok(frames.some((frame) => frame.path === 'chat/reply' && frame.at >= pressureAgainAt));
  assert.equal(outbox('PENDING_DURING_PRESSURE agy')?.status, 'pending');
  assert.equal(frames.filter((frame) => frame.path === 'chat/reply').length, repliesBefore + 1);
  underPressure = false;
  const thirdDone = await waitForValue(() => {
    const row = outbox('PENDING_DURING_PRESSURE agy');
    return row?.status === 'done' ? row : undefined;
  }, 'queued message after recovery');
  assert.match(thirdDone.reply ?? '', /^OK PENDING_DURING_PRESSURE agy/);

  let lastSlots = 1;
  for (const frame of frames) {
    if (frame.path === 'chat/poll') {
      lastSlots = Number((frame.body.resources as { slots?: number } | undefined)?.slots ?? 1);
    }
    if (frame.path === 'claim') assert.equal(lastSlots > 0, true, 'claim must not follow a saturated poll');
  }
  assert.ok(frames.some((frame) => frame.path === 'claim'), 'claim should resume after pressure clears');

  await bridge.stop();
  const reconnectFrames: RelayFrame[] = [];
  const reconnectWarnings: string[] = [];
  const reconnected = createAntigravityBridge(config, {
    ...options,
    logger: { warn: (...args: unknown[]) => reconnectWarnings.push(args.map(String).join(' ')), log: () => {} },
    fetchImpl: trackedRelayFetch(app, relay.key, reconnectFrames, id),
  });
  bridges.push(reconnected);
  await reconnected.start();
  await waitForValue(() => reconnectFrames.some((frame) => frame.path === 'chat/poll') ? true : undefined, 'reconnected bridge poll');
  let reconnectReply = '';
  await chat.send({
    sessionId, prompt: 'AFTER_RECONNECT agy', signal: AbortSignal.timeout(20_000), timeoutMs: 20_000, waitForReply: true,
    onSession: () => {}, onAccepted: () => {},
    onDelta: (text) => { reconnectReply += text; }, onFinalText: (text) => { reconnectReply = text; },
  });
  assert.match(reconnectReply, /^OK AFTER_RECONNECT agy/);

  const invocations = testInvocations(logPath);
  assert.equal(invocations.length, 4, 'every message must be dispatched exactly once');
  const resumed = invocations.find((entry) => entry.stdin.includes('AFTER_RECONNECT agy'));
  assert.ok(resumed);
  assert.equal(resumed.args[resumed.args.indexOf('--conversation') + 1], '11111111-1111-4111-8111-111111111111');
  const link = db.sqlite.prepare(
    'SELECT native_id AS nativeId FROM remote_chat_links WHERE agent_id = ? AND session_id = ?',
  ).get(id, sessionId) as { nativeId: string } | undefined;
  assert.equal(link?.nativeId, '11111111-1111-4111-8111-111111111111');
  assert.equal((db.sqlite.prepare('SELECT count(*) AS n FROM remote_chat_links WHERE agent_id = ? AND session_id = ?').get(id, sessionId) as { n: number }).n, 1);
  assert.equal((db.sqlite.prepare('SELECT count(*) AS n FROM remote_chat_outbox WHERE agent_id = ?').get(id) as { n: number }).n, 4);
  assert.equal((db.sqlite.prepare("SELECT count(*) AS n FROM remote_chat_outbox WHERE agent_id = ? AND status IN ('pending','running')").get(id) as { n: number }).n, 0);
  assert.equal(warnings.concat(reconnectWarnings).some((message) => message.includes('429')), false);
});

test('TAN-11244 Trae 心跳同步登录态与模型、远程登录引导与重新检测', async (t) => {
  const { app, db, post, get, createBridgeAgent } = simpleApp(t);
  const issued = await createBridgeAgent('trae-remote', 'trae');
  const worker = { authorization: `Bearer ${issued.token}` };
  const beat = (payload: object) => post('/api/agent-worker/heartbeat', payload, worker);
  const settings = () => get('/api/chat/native/trae-remote/settings');
  const loginView = () => get('/api/agents/trae-remote/remote-login');
  const authDimension = async (id: string) => {
    const matrix = await get(`/api/agents/${id}/health-matrix`);
    assert.equal(matrix.statusCode, 200, matrix.body);
    return matrix.json().dimensions.find((dimension: { key: string }) => dimension.key === 'authenticated');
  };

  assert.equal((await settings()).statusCode, 200);
  assert.equal(validateRemoteAuthUrl('trae', 'https://example.test/login'), null,
    'Trae 远程登录不接受任何浏览器授权地址');
  assert.equal(validateRemoteAuthUrl('trae', null), null);
  const agent = (await get('/api/agents/trae-remote')).json();
  assert.equal(agent.adapterType, 'external');
  assert.equal(agent.remotePlatform, 'trae');

  // 1) 未安装 TRAE CLI：missing 状态给出安装与终端登录引导。
  const missing = await beat({
    bridge: 'trae', platform: 'trae', bridgeVersion: 4, authState: 'missing',
    authError: '未找到 Trae CLI（traecli），请安装 TRAE CLI 2.0 并运行 traecli login',
  });
  assert.equal(missing.statusCode, 200, missing.body);
  assert.ok(!missing.body.includes(issued.token), '心跳响应不得回显 worker 凭据');
  let view = (await loginView()).json();
  assert.equal(view.platform, 'trae');
  assert.equal(view.authState, 'missing');
  assert.equal(view.status, 'idle');
  assert.equal(view.loginCommand, 'traecli login');
  assert.match(view.guidance, /TRAE CLI 2\.0/);
  assert.match(view.guidance, /traecli login/);
  assert.equal(view.authUrl, null);
  assert.equal(view.reusedDesktopLogin, false);
  let auth = await authDimension('trae-remote');
  assert.equal(auth.status, 'fail');
  assert.equal(auth.fixAction.label, '查看 Trae 登录引导');
  assert.match(auth.detail, /Trae CLI/);

  // 2) 已安装未登录：POST remote-login 只做重检，不下发桥接 auth/start。
  await beat({ bridge: 'trae', platform: 'trae', bridgeVersion: 4, authState: 'signed-out' });
  view = (await loginView()).json();
  assert.equal(view.platform, 'trae');
  assert.equal(view.authState, 'signed-out');
  assert.equal(view.status, 'idle');
  assert.equal(view.loginCommand, 'traecli login');
  assert.match(view.guidance, /traecli login/);
  assert.equal(view.authUrl, null);
  auth = await authDimension('trae-remote');
  assert.equal(auth.status, 'fail');
  assert.match(auth.detail, /Trae/);
  const recheck = await post('/api/agents/trae-remote/remote-login', { waitMs: 0 });
  assert.equal(recheck.statusCode, 200, recheck.body);
  assert.equal(recheck.json().platform, 'trae');
  assert.equal(recheck.json().status, 'idle');
  assert.equal(recheck.json().loginCommand, 'traecli login');
  assert.ok(!recheck.body.includes(issued.token));
  const poll = await post('/api/agent-worker/chat/poll', {
    bridgeVersion: 2, busy: false,
    resources: {
      cpu: 3, totalMiB: 8192, availableMiB: 5000, rssMiB: 100, heapPercent: 2,
      pressure: 'normal', active: 0, slots: 1, instance: '00000000-0000-4000-8000-000000000000',
    },
  }, worker);
  assert.equal(poll.statusCode, 200, poll.body);
  assert.notEqual(poll.json().authStart, true, 'Trae 登录由远端终端完成，不应下发 auth/start');
  assert.equal(poll.json().commands, undefined);
  assert.ok(!poll.body.includes(issued.token));

  // 3) 登录成功后心跳同步 authState/models 至健康矩阵、模型选择器与轮巡模型目录。
  const signedIn = await beat({
    bridge: 'trae', platform: 'trae', bridgeVersion: 4, authState: 'signed-in',
    models: [
      { id: 'trae-pro', label: 'Trae Pro' },
      { id: 'trae-lite', label: 'Trae Lite' },
    ],
    currentModel: 'trae-pro',
  });
  assert.equal(signedIn.statusCode, 200, signedIn.body);
  assert.ok(!signedIn.body.includes(issued.token));
  view = (await loginView()).json();
  assert.equal(view.platform, 'trae');
  assert.equal(view.status, 'signed-in');
  assert.equal(view.authState, 'signed-in');
  assert.equal(view.modelCount, 2);
  assert.deepEqual(view.models, ['trae-pro', 'trae-lite']);
  assert.equal(view.currentModel, 'trae-pro');
  assert.equal(view.loginCommand, 'traecli login');
  assert.match(view.guidance, /Trae CLI 已登录/);
  auth = await authDimension('trae-remote');
  assert.equal(auth.status, 'ok');
  assert.match(auth.detail, /Trae/);
  assert.match(auth.detail, /signed-in/);
  const agentAfter = (await get('/api/agents/trae-remote')).json();
  assert.equal(agentAfter.remotePlatform, 'trae');
  assert.ok(agentAfter.models.includes('trae-pro'));
  assert.ok(agentAfter.models.includes('trae-lite'));
  const chatSettings = (await settings()).json();
  assert.deepEqual(chatSettings.models.map((model: { id: string }) => model.id), ['trae-pro', 'trae-lite']);
  const execution = new PatrolExecution(db, {});
  const patrolAgent = execution.agent('trae-remote');
  assert.ok(patrolAgent);
  const patrolModels = await execution.models(patrolAgent!);
  assert.ok(patrolModels.models.some((model) => model.id === 'trae-pro'));
  assert.ok(!(await loginView()).body.includes(issued.token));
});
