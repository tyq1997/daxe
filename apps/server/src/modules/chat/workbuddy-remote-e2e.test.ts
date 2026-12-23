import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import test from 'node:test';
import Fastify from 'fastify';
import { buildApp } from '../../app.ts';
import { closeDatabase, openDatabase } from '../../db/client.ts';
import { migrateDatabase } from '../../db/migrate.ts';
import { CloudTokenManager } from '../auth/cloud-session.ts';
import { IssueService } from '../issues/service.ts';
import { Settings } from '../automation-patrol/contracts.ts';
import { PatrolExecution } from '../automation-patrol/execution.ts';
import { PatrolService } from '../automation-patrol/service.ts';
import { fixtureMetrics } from '../automation-patrol/capacity-fixture.test-support.ts';
import { base as relayBase, registerRelayHub } from '../agent-worker/relay-hub.ts';
import { RemoteWorkerChat } from './remote-chat.ts';
import { simulatedHost } from './bridge-load-fixture.mjs';
import * as bridge from './workbuddy-remote-bridge.mjs';
import { readRemoteLoad } from './remote-load.ts';

const dashboard = { 'x-daex-token': 'test-dashboard-token' };
const sha256 = (value: string | Buffer) => createHash('sha256').update(value).digest('hex');
const BRIDGE_SOURCE = readFileSync(new URL('./workbuddy-remote-bridge.mjs', import.meta.url), 'utf8');
const VALID_URL = 'https://copilot.tencent.com/login?state=mock-test';
const EVIL_URL = 'https://copilot.tencent.com.evil.example/login?token=leak-me';

function seedTeam(db: ReturnType<typeof openDatabase>): void {
  db.sqlite.exec("INSERT INTO teams (id, name, key) VALUES ('team', 'Daxe', 'DCL');" +
    "INSERT INTO memberships(team_id,user_id,role,created_at,updated_at) VALUES('team','local-user','owner',datetime('now'),datetime('now'))");
}

async function waitFor<T>(
  check: () => Promise<T | undefined | false | null | 0> | T | undefined | false | null | 0,
  label: string,
  timeoutMs = 20_000,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  let lastError: unknown;
  while (Date.now() < deadline) {
    try {
      const value = await check();
      if (value) return value as T;
    } catch (error) {
      lastError = error;
    }
    await delay(30);
  }
  const suffix = lastError instanceof Error ? '：' + lastError.message : '';
  throw new Error('等待超时：' + label + suffix);
}

function testEnv(dir: string, extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  return {
    ...process.env, NODE_ENV: 'test', LOG_LEVEL: 'silent', ELECTRON_RUN_AS_NODE: '1',
    DAEX_DB_PATH: join(dir, 'test.db'), DAEX_AUTO_SYNC: '0', DAEX_AUTH_API_BASE_URL: 'https://example.test',
    // The test owns its PatrolService; never let buildApp start a second loop.
    DAEX_PATROL_LOOP: '0', DAEX_RATE_LIMIT: 'off',
    ...extra,
  };
}

const MOCK_ACP_SOURCE = String.raw`
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';

const logPath = process.env.MOCK_ACP_LOG;
const scenario = process.env.MOCK_ACP_SCENARIO || 'normal';
const configDir = process.env.CODEBUDDY_CONFIG_DIR || process.env.WORKBUDDY_CONFIG_DIR || '';
let activeId = randomUUID();
let sessionCwd = process.cwd();
const current = { model: 'hy4flash-free', thought_level: 'medium', mode: 'default' };
const values = { model: ['hy4flash-free', 'hy4flash', 'glm-4.5'], thought_level: ['low', 'medium', 'high'], mode: ['default', 'acceptEdits', 'plan', 'fullAccess'] };
const options = () => Object.entries(values).map(([category, ids]) => ({ id: category, category, type: 'select', currentValue: current[category], options: ids.map(value => ({ name: value, value })) }));
let serverId = 9000;
const waiting = new Map();
function send(message) { process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\n'); }
function ask(method, params) { const id = serverId++; send({ id, method, params }); return new Promise(resolve => waiting.set(id, resolve)); }
function log(entry) { if (logPath) fs.appendFileSync(logPath, JSON.stringify({ pid: process.pid, ...entry }) + '\n'); }
function signedIn() { try { return fs.existsSync(path.join(configDir, 'signed-in')); } catch { return false; } }
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
let buffer = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', chunk => {
  buffer += chunk;
  let index;
  while ((index = buffer.indexOf('\n')) >= 0) {
    const line = buffer.slice(0, index); buffer = buffer.slice(index + 1);
    if (line.trim()) void handleRequest(JSON.parse(line));
  }
});
process.stdin.on('end', () => process.exit(0));
function git(args) { return execFileSync('git', args, { cwd: sessionCwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }); }
async function handleRequest(req) {
  if (req.method === undefined) {
    const resolve = waiting.get(req.id);
    if (resolve) { waiting.delete(req.id); resolve(req); }
    return;
  }
  log({ method: req.method, params: req.params });
  try {
    let result;
    switch (req.method) {
      case 'initialize':
        result = { protocolVersion: 1, agentCapabilities: { loadSession: true, mcpCapabilities: { http: true } }, authMethods: [{ id: 'internal' }] };
        break;
      case '_codebuddy.ai/getUserInfo':
        result = signedIn() ? { userInfo: { userId: 'mock-user' } } : {};
        break;
      case 'authenticate': {
        if (scenario === 'bad-url') {
          send({ method: '_codebuddy.ai/authUrl', params: { authUrl: process.env.MOCK_BAD_URL || 'https://evil.example/login' } });
          await new Promise(() => {});
          return;
        }
        send({ method: '_codebuddy.ai/authUrl', params: { authUrl: 'https://copilot.tencent.com/login?state=mock-test' } });
        await sleep(Number(process.env.MOCK_ACP_LOGIN_DELAY_MS || 0));
        fs.mkdirSync(configDir, { recursive: true });
        fs.writeFileSync(path.join(configDir, 'signed-in'), '1');
        result = {};
        break;
      }
      case 'session/new':
        if (req.params && req.params.cwd) sessionCwd = req.params.cwd;
        result = { sessionId: activeId, configOptions: options() };
        break;
      case 'session/load':
        if (req.params && req.params.sessionId) activeId = req.params.sessionId;
        if (req.params && req.params.cwd) sessionCwd = req.params.cwd;
        result = { configOptions: options() };
        break;
      case 'session/set_config_option':
        if (!(req.params.configId in current)) throw new Error('unknown config option');
        current[req.params.configId] = req.params.value;
        result = { configOptions: options() };
        break;
      case 'session/prompt': {
        const prompt = (req.params.prompt || []).filter(part => part.type === 'text').map(part => part.text).join('\n');
        log({ event: 'prompt', prompt });
        if (prompt.includes('LEAK_ERROR') || prompt.includes('LEAK_STDERR')) {
          let secret = '';
          try { secret = fs.readFileSync(String(process.env.MOCK_LEAK_FILE || ''), 'utf8').trim(); } catch {}
          const message = 'mock boom ' + secret + ' key=' + (process.env.MOCK_LEAK_KEY || '') + ' mcpKey=' + (process.env.MOCK_LEAK_MCP_KEY || '');
          if (prompt.includes('LEAK_STDERR')) { process.stderr.write(message + '\n'); process.exit(3); }
          send({ id: req.id, error: { code: -32000, message } });
          return;
        }
        let reply = 'hello world';
        if (prompt.includes('修复 Daxe 事项')) {
          git(['fetch', '--no-tags', 'origin', 'dev']);
          try {
            git(['-c', 'user.name=Mock WorkBuddy', '-c', 'user.email=mock@example.test', 'merge', '--no-edit', 'origin/dev']);
          } catch {
            const listed = git(['diff', '--name-only', '--diff-filter=U']).trim().split(/\r?\n/).filter(Boolean);
            for (const file of listed) fs.writeFileSync(path.join(sessionCwd, file), 'merged-by-workbuddy\n');
            git(['add', '-A']);
            git(['-c', 'user.name=Mock WorkBuddy', '-c', 'user.email=mock@example.test', 'commit', '-m', 'resolve merge conflict']);
          }
          log({ event: 'repair', head: git(['rev-parse', 'HEAD']).trim() });
          reply = '合并冲突已解决并推送';
        } else {
          if (prompt.includes('NATIVE_QUESTION')) {
            const answer = await ask('_codebuddy.ai/question', { sessionId: activeId, inputType: 'question', toolCallId: 'tc-9',
              schema: { questions: [{ id: 'q_0', question: '选择环境', options: [{ label: '开发' }, { label: '测试' }] },
                { id: 'q_1', question: '说明', options: [] }] } });
            if (answer.result?.outcome !== 'submitted') throw Error('missing native response');
            reply = 'received:' + answer.result.answers.q_0 + '/' + answer.result.answers.q_1;
          }
          if (prompt.includes('NEED_PERMISSION')) {
            const answer = await ask('session/request_permission', {
              sessionId: activeId, toolCall: { toolCallId: 'tc-1' },
              options: [{ optionId: 'deny-1', kind: 'reject_once', name: '拒绝' }, { optionId: 'allow-1', kind: 'allow_once', name: '允许本次' }],
            });
            const outcome = answer && answer.result && answer.result.outcome;
            log({ permissionOutcome: outcome || null });
            if (!outcome || outcome.outcome !== 'selected') {
              send({ method: 'session/update', params: { sessionId: activeId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'permission-cancelled' } } } });
              send({ id: req.id, result: { sessionId: activeId, stopReason: 'end_turn' } });
              return;
            }
            reply = 'allowed:' + outcome.optionId;
          }
          if (prompt.includes('HOLD_BARRIER')) {
            const barrier = process.env.MOCK_ACP_BARRIER;
            fs.mkdirSync(barrier, { recursive: true });
            fs.writeFileSync(path.join(barrier, 'ready-' + process.pid + '-' + Math.random().toString(36).slice(2)), '1');
            const release = path.join(barrier, 'release');
            const stop = Date.now() + Number(process.env.MOCK_ACP_BARRIER_MS || 45000);
            while (!fs.existsSync(release) && Date.now() < stop) await sleep(20);
            log({ event: 'barrierReleased', released: fs.existsSync(release) });
          }
          if (prompt.includes('COMMIT')) {
            const marker = (/MARKER:([A-Za-z0-9_-]+)/.exec(prompt) || [])[1] || 'X';
            const shared = (/SHARED:([A-Za-z0-9_-]+)/.exec(prompt) || [])[1];
            fs.writeFileSync(path.join(sessionCwd, 'marker-' + marker + '.txt'), 'from ' + marker + '\n');
            if (shared) fs.writeFileSync(path.join(sessionCwd, 'shared.txt'), 'shared-' + shared + '\n');
            git(['add', '-A']);
            git(['-c', 'user.name=Mock WorkBuddy', '-c', 'user.email=mock@example.test', 'commit', '-m', 'mock workbuddy ' + marker]);
            log({ event: 'committed', marker });
          }
        }
        send({ method: 'session/update', params: { sessionId: activeId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: reply } } } });
        result = { sessionId: activeId, stopReason: 'end_turn' };
        break;
      }
      default:
        throw new Error('unexpected method ' + req.method);
    }
    send({ id: req.id, result });
  } catch (error) {
    send({ id: req.id, error: { code: -32000, message: String(error && error.message || error) } });
  }
}
`;

type MockLogEntry = {
  pid?: number; method?: string; event?: string; prompt?: string; marker?: string;
  permissionOutcome?: { outcome?: string; optionId?: string } | null;
  params?: { configId?: string; value?: string; [key: string]: unknown };
  released?: boolean; head?: string;
};

function readMockLog(path: string): MockLogEntry[] {
  if (!existsSync(path)) return [];
  return readFileSync(path, 'utf8').split(/\r?\n/).filter(Boolean).flatMap((line) => {
    try { return [JSON.parse(line) as MockLogEntry]; } catch { return []; }
  });
}

function writeMockAcp(dir: string): string {
  const entry = join(dir, 'mock-acp.mjs');
  writeFileSync(entry, MOCK_ACP_SOURCE);
  return entry;
}

/** Real Relay v4 desktop hub (auth service is not needed for relay listen/answer). */
async function startHub(): Promise<{ url: string; close: () => Promise<void> }> {
  const hub = Fastify({ logger: false });
  registerRelayHub(hub, (token) => token ? 'desktop-user' : '');
  const url = await hub.listen({ host: '127.0.0.1', port: 0 });
  return { url, close: () => hub.close() };
}

test('TAN-11234 远程 WorkBuddy 全链路：Relay v4 下载 → 启动桥接 → 扫码登录 → 模型/健康矩阵 → 安全护栏', { timeout: 120_000 }, async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'daex-wb-e2e-login-'));
  const path = join(dir, 'test.db');
  const db = openDatabase(path);
  migrateDatabase(db);
  seedTeam(db);
  const hub = await startHub();
  const session = new CloudTokenManager({ centralBase: hub.url, fetchImpl: fetch });
  session.getAccessToken = async () => 'hub-token';
  const app = buildApp({
    dbHandle: db,
    auth: { cloudSession: session },
    env: testEnv(dir, { AUTH_TOKEN: 'test-dashboard-token' }),
  });
  const appUrl = await app.listen({ host: '127.0.0.1', port: 0 });
  const holder: { wb?: ReturnType<typeof bridge.createWorkbuddyBridge> } = {};
  t.after(async () => {
    holder.wb?.stop();
    await delay(60);
    await app.close().catch(() => undefined);
    await hub.close().catch(() => undefined);
    closeDatabase(db);
    rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 50 });
  });
  const post = (route: string, payload: object = {}, headers: Record<string, string> = dashboard) =>
    app.inject({ method: 'POST', url: route, headers, payload });
  const get = (route: string, headers: Record<string, string> = dashboard) =>
    app.inject({ method: 'GET', url: route, headers });

  const created = await post('/api/agents', {
    id: 'wb-e2e', name: '远程 WorkBuddy E2E', teamId: 'team',
    adapterType: 'external', scope: 'remote', autoProcessMode: 'assigned',
  });
  assert.equal(created.statusCode, 201, created.body);
  const issued = await post('/api/agents/wb-e2e/worker-key', { relay: true, platform: 'workbuddy' });
  assert.equal(issued.statusCode, 200, issued.body);
  const relay = issued.json().relay as {
    platform?: string; channel: string; key: string; mcpKey: string; cloud: string; lan: string[];
  };
  assert.equal(issued.json().token, undefined, 'relay 凭据接口不得回传 worker token 明文');
  assert.equal(issued.json().bridgeFile, 'workbuddy-remote-bridge.mjs');
  assert.equal(issued.json().bridgeSha256, sha256(BRIDGE_SOURCE));
  assert.equal(relay.platform, 'workbuddy');
  assert.match(relay.channel, /^[a-f0-9]{64}$/);
  assert.match(relay.key, /^[\w-]{43}$/);
  assert.match(relay.mcpKey, /^[\w-]{43}$/);

  // 1) /relay/direct（LAN 直连）下载桥接包并核对 SHA-256。
  const direct = await fetch(appUrl + relayBase + '/direct', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ channel: relay.channel, packet: 'bridge-workbuddy' }),
  });
  assert.equal(direct.status, 200, 'LAN direct should serve the WorkBuddy bridge');
  const directSource = await direct.text();
  assert.equal(directSource, BRIDGE_SOURCE);
  assert.equal(sha256(directSource), issued.json().bridgeSha256);

  // 2) 云端 /relay/exchange 等待桌面端监听房间后同样返回 WorkBuddy 桥接文件。
  let exchangeSource: string | undefined;
  for (let i = 0; i < 150; i++) {
    const response = await fetch(hub.url + relayBase + '/exchange', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ channel: relay.channel, packet: 'bridge-workbuddy' }),
    });
    if (response.ok) { exchangeSource = await response.text(); break; }
    await response.body?.cancel();
    await delay(60);
  }
  assert.ok(exchangeSource, '桌面端云端中继应已上线');
  assert.equal(sha256(exchangeSource), issued.json().bridgeSha256);

  // 把通过中继下载到字节落盘，再真正加载并启动这份桥接。
  const bridgeFile = join(dir, 'downloaded-bridge.mjs');
  writeFileSync(bridgeFile, exchangeSource);
  const downloaded = await import(pathToFileURL(bridgeFile).href + '?e2e=' + Date.now()) as typeof bridge;
  const mockEntry = writeMockAcp(dir);
  const acpLogPath = join(dir, 'acp.log');
  const configDir = join(dir, 'workbuddy-config');
  const dataDir = join(dir, 'bridge-data');
  const workDir = join(dir, 'bridge-work');
  const gitRoot = join(dir, 'bridge-worktrees');
  const credentialFile = join(configDir, 'credentials.json');
  mkdirSync(configDir, { recursive: true });
  const credentialSecret = 'wb-access-secret-' + Date.now();
  writeFileSync(credentialFile, JSON.stringify({ access_token: credentialSecret, refresh_token: 'wb-refresh-secret-value' }));

  const wireBodies: string[] = [];
  const fetchImpl = (async (target: string | URL | Request, init?: RequestInit) => {
    const url = typeof target === 'string' ? target : target instanceof URL ? target.href : target.url;
    wireBodies.push(String(init?.body ?? ''));
    if (url.startsWith('https://cloud.daxe.test')) {
      return fetch(hub.url + relayBase + '/exchange', {
        method: init?.method, body: init?.body, headers: { 'content-type': 'application/json' },
      });
    }
    if (url.startsWith('http://192.168.1.50:5181')) {
      return fetch(appUrl + new URL(url).pathname, {
        method: init?.method, body: init?.body, headers: { 'content-type': 'application/json' },
      });
    }
    throw new Error('unexpected bridge fetch target: ' + url);
  }) as typeof fetch;

  const config = {
    ...relay, agentId: 'wb-e2e', cloud: 'https://cloud.daxe.test',
    lan: ['http://192.168.1.50:5181'], maxConcurrency: 3, configDir, dataDir, workDir, gitRoot,
  };
  const warnings: string[] = [];
  const mockEnv: NodeJS.ProcessEnv = {
    ...process.env, DAEX_WORKBUDDY_CLI: mockEntry, DAEX_WORKBUDDY_NO_BROWSER: '1',
    MOCK_ACP_LOG: acpLogPath, MOCK_ACP_LOGIN_DELAY_MS: '1500',
    MOCK_LEAK_FILE: credentialFile, MOCK_LEAK_KEY: relay.key, MOCK_LEAK_MCP_KEY: relay.mcpKey,
  };
  const localBridge = downloaded.createWorkbuddyBridge({
    config, fetchImpl, env: mockEnv, dataDir, workDir, gitRoot,
    logger: { warn: (...args: unknown[]) => warnings.push(args.map(String).join(' ')) },
    sampleResources: simulatedHost(),
    heartbeatMs: 100, pollIntervalMs: 25, presenceHeartbeatMs: 80,
    authProbeMs: 3000, modelProbeMs: 3000, loginPollMs: 20, loginTimeoutMs: 15_000,
  });
  holder.wb = localBridge;
  localBridge.start();

  // 3) 桥接上报 signed-out，健康矩阵要求远程扫码登录。
  const view = async () => (await get('/api/agents/wb-e2e/remote-workbuddy-login')).json();
  await waitFor(async () => (await view()).authState === 'signed-out', '桥接上报 signed-out');
  assert.equal(bridge.HEARTBEAT_MS, 20_000);
  let health = (await get('/api/agents/wb-e2e/health-matrix')).json();
  let authDimension = health.dimensions.find((item: { key: string }) => item.key === 'authenticated');
  assert.equal(authDimension.status, 'fail');
  assert.equal(authDimension.fixAction.action, 'login');
  assert.equal(authDimension.fixAction.label, '远程扫码登录');

  // 4) 本机 POST remote-workbuddy-login 下发 auth/start，并拿到白名单 authUrl。
  const loginResponsePromise = post('/api/agents/wb-e2e/remote-workbuddy-login', { waitMs: 8_000 });
  const loginResponse = await loginResponsePromise;
  assert.equal(loginResponse.statusCode, 200, loginResponse.body);
  const loginBody = loginResponse.json();
  assert.equal(loginBody.authUrl, VALID_URL, JSON.stringify(loginBody));
  assert.ok(['pending', 'waiting'].includes(loginBody.status), loginBody.status);
  assert.equal(loginBody.modelCount, 0);
  assert.ok(!loginResponse.body.includes(relay.key));
  assert.ok(!loginResponse.body.includes(relay.mcpKey));
  assert.ok(!loginResponse.body.includes(credentialSecret));
  // 统一入口与 WorkBuddy 兼容入口共享同一实现。
  assert.equal((await get('/api/agents/wb-e2e/remote-login')).json().authUrl, VALID_URL);

  // 5) 模拟扫码完成：桥接上报 signed-in 与模型列表，健康矩阵/目录同步更新。
  const signedInView = await waitFor(async () => {
    const current = await view();
    return current.status === 'signed-in' && current.models?.length === 3 ? current : undefined;
  }, '桥接上报 signed-in 和模型列表');
  assert.equal(signedInView.authState, 'signed-in');
  assert.equal(signedInView.authUrl, null);
  assert.deepEqual(signedInView.models, ['hy4flash-free', 'hy4flash', 'glm-4.5']);
  assert.equal(signedInView.currentModel, 'hy4flash-free');
  health = (await get('/api/agents/wb-e2e/health-matrix')).json();
  authDimension = health.dimensions.find((item: { key: string }) => item.key === 'authenticated');
  assert.equal(authDimension.status, 'ok');
  const settings = (await get('/api/chat/native/wb-e2e/settings')).json();
  assert.deepEqual(settings.models.map((model: { id: string }) => model.id), ['hy4flash-free', 'hy4flash', 'glm-4.5']);
  assert.deepEqual(settings.models[0].efforts.map((effort: { id: string }) => effort.id), ['low', 'medium', 'high']);
  const execution = new PatrolExecution(db, {});
  const agentRecord = execution.agent('wb-e2e');
  assert.ok(agentRecord);
  const catalog = await execution.models(agentRecord!);
  assert.ok(catalog.models.some((model) => model.id === 'hy4flash-free'));
  const agentView = (await get('/api/agents/wb-e2e')).json();
  assert.equal(agentView.remotePlatform, 'workbuddy');
  assert.equal(agentView.adapterType, 'external');
  assert.ok(agentView.models.includes('hy4flash-free'));

  // 桥接确实通过 chat/poll.resources 上报了宿主负载采样。
  const load = readRemoteLoad(db, 'wb-e2e');
  assert.ok(load, 'chat/poll.resources 应写入 remote-load');
  assert.equal(load!.pressure, 'normal');
  assert.ok(load!.slots >= 1);
  for (const body of wireBodies) {
    assert.ok(!body.includes(relay.key), 'wire 包内不得出现明文 key');
    assert.ok(!body.includes(relay.mcpKey), 'wire 包内不得出现明文 mcpKey');
    assert.ok(!body.includes('copilot.tencent.com'), 'authUrl 只能出现在 AES-GCM 密文包内');
  }

  // ---- 安全护栏：双层白名单 ----
  for (const allowed of [VALID_URL, ' https://copilot.tencent.com/login?state=abc#scan ']) {
    assert.ok(downloaded.validateAuthUrl(allowed), allowed);
  }
  for (const rejected of [
    'http://copilot.tencent.com/login', EVIL_URL, 'https://evil.example/copilot.tencent.com/login',
    'https://copilot.tencent.com/login/extra', 'https://copilot.tencent.com/logout',
    'https://copilot.tencent.com:8443/login', 'https://user:pass@copilot.tencent.com/login',
    'https://sub.copilot.tencent.com/login', 'https://copilot.tencent.com/LOGIN',
    'javascript:alert(1)', 'not a url', '',
  ]) {
    assert.equal(downloaded.validateAuthUrl(rejected), null, rejected);
  }

  // 桥接侧：mock ACP 返回非白名单 authUrl 时桥接直接拒绝、不回调、不落 authUrl。
  const badConfigDir = join(dir, 'bad-config');
  const badDataDir = join(dir, 'bad-data');
  const badWorkDir = join(dir, 'bad-work');
  const badEnv: NodeJS.ProcessEnv = {
    ...process.env, DAEX_WORKBUDDY_CLI: mockEntry, MOCK_ACP_SCENARIO: 'bad-url',
    MOCK_BAD_URL: EVIL_URL, DAEX_WORKBUDDY_NO_BROWSER: '1',
  };
  const badCli = downloaded.resolveWorkbuddyCli({ cliEntry: mockEntry, configDir: badConfigDir, dataDir: badDataDir, workDir: badWorkDir }, badEnv);
  assert.ok(badCli);
  let emitted = 0;
  await assert.rejects(downloaded.startWorkbuddyLogin(badCli!, {
    timeoutMs: 2500, pollMs: 20, onAuthUrl: () => { emitted += 1; },
  }), /登录地址/);
  assert.equal(emitted, 0, '非法 authUrl 不得交给二维码/浏览器');

  // 服务端二次拦截：伪造心跳直接上报恶意 authUrl，登录等待失败且响应不回显 URL/密钥。
  const rogueCreated = await post('/api/agents', {
    id: 'wb-rogue', name: '远程 WorkBuddy Rogue', teamId: 'team',
    adapterType: 'external', scope: 'remote', autoProcessMode: 'assigned',
  });
  assert.equal(rogueCreated.statusCode, 201, rogueCreated.body);
  const rogueKey = await post('/api/agents/wb-rogue/worker-key', { platform: 'workbuddy' });
  assert.equal(rogueKey.statusCode, 200, rogueKey.body);
  const rogueWorker = { authorization: 'Bearer ' + String(rogueKey.json().token) };
  const roguePending = post('/api/agents/wb-rogue/remote-workbuddy-login', { waitMs: 5_000 });
  await delay(60);
  const roguePoll = await post('/api/agent-worker/chat/poll', { bridgeVersion: 2, bridge: 'workbuddy', busy: false }, rogueWorker);
  assert.equal(roguePoll.statusCode, 200, roguePoll.body);
  assert.equal(roguePoll.json().authStart, true);
  const rogueHeartbeat = await post('/api/agent-worker/heartbeat', {
    bridge: 'workbuddy', bridgeVersion: 4, authState: 'signed-out', authUrl: EVIL_URL, authError: 'invalid login url',
  }, rogueWorker);
  assert.equal(rogueHeartbeat.statusCode, 200, rogueHeartbeat.body);
  const rogueRejected = await roguePending;
  assert.equal(rogueRejected.statusCode, 400, rogueRejected.body);
  assert.equal(rogueRejected.json().error.code, 'VALIDATION_ERROR');
  for (const secret of ['evil.example', 'leak-me', relay.key, relay.mcpKey, credentialSecret]) {
    assert.ok(!rogueRejected.body.includes(secret), '400 response must not echo ' + secret);
  }
  const rogueView = (await get('/api/agents/wb-rogue/remote-workbuddy-login')).json();
  assert.equal(rogueView.status, 'failed');
  assert.equal(rogueView.authState, 'signed-out');
  assert.equal(rogueView.authUrl, null);
  const rogueStored = JSON.stringify(db.sqlite.prepare("SELECT * FROM remote_chat_models WHERE agent_id='wb-rogue'").get());
  assert.ok(!rogueStored.includes('evil.example') && !rogueStored.includes('leak-me'));

  // ---- 安全护栏：日志、接口响应与错误摘要零凭据泄露 ----
  const chat = new RemoteWorkerChat(db, agentRecord!);
  const questionSession = 'session-remote-wb-question';
  await chat.send({ sessionId: questionSession, prompt: 'NATIVE_QUESTION', signal: AbortSignal.timeout(5000),
    onSession() {}, onDelta() {}, onQueued() {} });
  const card = await waitFor(async () => (await chat.read(questionSession)).remoteQuestion, 'WorkBuddy 原生提问');
  assert.equal(card.items[0]?.options[1]?.label, '测试');
  const answerPath = '/api/chat/native/wb-e2e/sessions/' + questionSession + '/answer';
  const input = { id: card.id, turnId: card.turnId, answers: [{ selected: [1] }, { selected: [], custom: '验收' }] };
  const accepted = await post(answerPath, input);
  assert.equal(accepted.statusCode, 200, accepted.body);
  assert.equal((await post(answerPath, input)).statusCode, 409);
  await waitFor(async () => {
    const snapshot = await chat.read(questionSession);
    return !snapshot.remoteQuestion && JSON.stringify(snapshot).includes('received:测试/验收');
  }, 'WorkBuddy 原会话继续');
  const sendLeakMessage = async (prompt: string, sessionId: string) => {
    await chat.send({ sessionId, prompt, signal: AbortSignal.timeout(5000), onSession() {}, onDelta() {}, onQueued() {} });
    const failed = await waitFor(() => {
      const row = db.sqlite.prepare('SELECT status, error FROM remote_chat_outbox WHERE agent_id=? AND session_id=? ORDER BY created_at DESC LIMIT 1')
        .get('wb-e2e', sessionId) as { status: string; error: string | null } | undefined;
      return row?.status === 'failed' ? row : undefined;
    }, '桥接错误回执 ' + prompt, 10_000);
    return failed;
  };
  const leakError = await sendLeakMessage('LEAK_ERROR', 'session-remote-leak-error');
  assert.match(leakError.error ?? '', /mock boom/);
  const leakStderr = await sendLeakMessage('LEAK_STDERR', 'session-remote-leak-stderr');
  assert.ok(leakStderr.error && leakStderr.error.length > 0);
  const forbidden = [relay.key, relay.mcpKey, credentialSecret, 'wb-refresh-secret-value'];
  const leaked: string[] = [];
  for (const secret of forbidden) {
    if ((leakError.error ?? '').includes(secret)) leaked.push('outbox-error:' + secret);
    if ((leakStderr.error ?? '').includes(secret)) leaked.push('outbox-stderr:' + secret);
    if (warnings.join('\n').includes(secret)) leaked.push('logger:' + secret);
    if (wireBodies.join('\n').includes(secret)) leaked.push('wire:' + secret);
    const snapshot = JSON.stringify(await chat.read('session-remote-leak-error'));
    if (snapshot.includes(secret)) leaked.push('snapshot-error:' + secret);
    const snapshot2 = JSON.stringify(await chat.read('session-remote-leak-stderr'));
    if (snapshot2.includes(secret)) leaked.push('snapshot-stderr:' + secret);
    const login = (await get('/api/agents/wb-e2e/remote-workbuddy-login')).body;
    if (login.includes(secret)) leaked.push('login-view:' + secret);
    const matrix = (await get('/api/agents/wb-e2e/health-matrix')).body;
    if (matrix.includes(secret)) leaked.push('health-matrix:' + secret);
    const chatRows = JSON.stringify(db.sqlite.prepare('SELECT * FROM remote_chat_outbox').all())
      + JSON.stringify(db.sqlite.prepare('SELECT * FROM remote_chat_messages').all())
      + JSON.stringify(db.sqlite.prepare('SELECT * FROM remote_chat_models').all());
    if (chatRows.includes(secret)) leaked.push('db:' + secret);
  }
  assert.deepEqual(leaked, [], '未脱敏的凭据泄露: ' + leaked.join(', '));

  // 桥接实际处理过登录和模型探测，且日志里保留了可诊断的非敏感信息。
  const entries = readMockLog(acpLogPath);
  assert.ok(entries.some((entry) => entry.method === 'authenticate'));
  assert.ok(entries.some((entry) => entry.method === 'session/new'));
  assert.ok(entries.some((entry) => entry.method === 'session/load'));
  for (const line of warnings) {
    for (const secret of forbidden) assert.ok(!line.includes(secret), 'logger warn leaked ' + secret);
  }
});

test('TAN-11234 WorkBuddy resourceSampler 与 DSH 同构：压力零槽、滞回恢复、渐进放量', () => {
  const sample = bridge.resourceSampler();
  const idle = { cpu: 30, totalMiB: 32768, availableMiB: 18000, rssMiB: 1200, heapPercent: 41 };
  // First sample ramps up one slot; an active host cannot start another session for 15s.
  assert.equal(sample(0, 4, idle, 1000).slots, 1);
  assert.equal(sample(1, 4, idle, 2000).slots, 0);
  assert.equal(sample(1, 4, idle, 10_000).slots, 0);
  // After the ramp window a large host may grow to two slots, not jump to maxConcurrency.
  assert.equal(sample(1, 4, idle, 18_000).slots, 2);
  // Host pressure (memory or CPU) or max concurrency zeroes slots.
  assert.equal(sample(1, 4, { ...idle, heapPercent: 91 }, 40_000).pressure, 'memory');
  assert.equal(sample(1, 4, { ...idle, availableMiB: 320 }, 40_000).slots, 0);
  assert.equal(sample(1, 4, { ...idle, cpu: 93 }, 40_000).pressure, 'cpu');
  // Recovery needs two healthy samples before cooling clears, then ramps one at a time.
  const recovering = sample(2, 2, idle, 40_000);
  assert.equal(recovering.pressure, 'recovering');
  assert.equal(recovering.slots, 0);
  const recovered = sample(2, 4, idle, 40_000);
  assert.equal(recovered.pressure, 'normal');
  assert.equal(recovered.slots, 0, '恢复后的第一刻仍受 15s 启动间隔约束');
  assert.equal(sample(2, 4, idle, 60_000).slots, 2, '恢复后按 1→2 渐进放量，不直接跳到上限 4');
  // A real default sample is valid for RemoteLoad.
  const real = bridge.resourceSampler()(0);
  assert.ok(real.totalMiB > 0 && real.availableMiB > 0 && real.slots >= 0);
  assert.match(real.instance, /^[0-9a-f-]{36}$/);
});

test('TAN-11234 资源紧张 slots=0 时 chat/poll 与 claim 均不领新任务，续租正常、恢复渐进放量，登录与模型不丢失，旧桥接仍可连接', { timeout: 60_000 }, async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'daex-wb-e2e-load-'));
  const path = join(dir, 'test.db');
  const db = openDatabase(path);
  migrateDatabase(db);
  seedTeam(db);
  const app = buildApp({ dbHandle: db, env: testEnv(dir, { AUTH_TOKEN: 'test-dashboard-token' }) });
  t.after(async () => {
    await app.close();
    closeDatabase(db);
    rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 50 });
  });
  const post = (route: string, payload: object = {}, headers: Record<string, string> = dashboard) =>
    app.inject({ method: 'POST', url: route, headers, payload });
  const get = (route: string, headers: Record<string, string> = dashboard) =>
    app.inject({ method: 'GET', url: route, headers });
  const createAgent = async (id: string) => {
    const created = await post('/api/agents', {
      id, name: id, teamId: 'team', adapterType: 'external', scope: 'remote', autoProcessMode: 'assigned',
    });
    assert.equal(created.statusCode, 201, created.body);
    const key = await post(`/api/agents/${id}/worker-key`, { platform: 'workbuddy' });
    assert.equal(key.statusCode, 200, key.body);
    return { authorization: 'Bearer ' + String(key.json().token) };
  };
  let issueNumber = 0;
  const assignIssue = async (id: string, agentId: string) => {
    db.sqlite.prepare(`INSERT INTO issues (id,identifier,title,description,state,creator_type,creator_id,team_id)
      VALUES (?,?,?,?,?,?,?,?)`).run(id, 'DCL-' + String(++issueNumber), id, 'load test', 'todo', 'user', 'local-user', 'team');
    const assigned = await app.inject({
      method: 'PATCH', url: '/api/issues/' + id, headers: dashboard,
      payload: { version: 1, assigneeId: agentId, assigneeType: 'agent' },
    });
    assert.equal(assigned.statusCode, 200, assigned.body);
  };

  const worker = await createAgent('wb-load');
  await assignIssue('load-issue-1', 'wb-load');
  await assignIssue('load-issue-2', 'wb-load');
  const execution = new PatrolExecution(db, {});
  const agentRecord = execution.agent('wb-load');
  assert.ok(agentRecord);
  const chat = new RemoteWorkerChat(db, agentRecord!);
  const enqueue = (sessionId: string, prompt: string) => chat.send({
    sessionId, prompt, signal: AbortSignal.timeout(5000), onSession() {}, onDelta() {}, onQueued() {},
  });
  const controller = new AbortController();
  const waiting = chat.send({ sessionId: 'session-load-1', prompt: 'first queued message', waitForReply: true,
    signal: controller.signal, onSession() {}, onDelta() {} });
  void waiting.catch(() => {});
  t.after(() => controller.abort());
  await enqueue('session-load-2', 'second queued message');

  const normal = {
    instance: '22222222-2222-4222-8222-222222222222',
    cpu: 10, totalMiB: 32768, availableMiB: 20000, rssMiB: 100, heapPercent: 10,
    pressure: 'normal', active: 0, slots: 1,
  };
  const zero = { ...normal, pressure: 'memory', slots: 0 };
  const poll = (body: object) => post('/api/agent-worker/chat/poll', { bridgeVersion: 2, bridge: 'workbuddy', ...body }, worker);
  const claim = () => post('/api/agent-worker/claim', {}, worker);

  // slots=0：即使 busy=false、maxMessages 很大，也不下发新消息，claim 也不给新任务。
  const zeroPoll = await poll({ busy: false, maxMessages: 50, resources: zero });
  assert.equal(zeroPoll.statusCode, 200, zeroPoll.body);
  assert.deepEqual(zeroPoll.json().messages, []);
  assert.equal(zeroPoll.json().message, null);
  const zeroClaim = await claim();
  assert.equal(zeroClaim.statusCode, 200, zeroClaim.body);
  assert.equal(zeroClaim.json().task, null);
  assert.equal(readRemoteLoad(db, 'wb-load')?.slots, 0);

  // slots=1：放行恰好一条消息和一个任务。
  const onePoll = await poll({ busy: false, maxMessages: 50, resources: normal, questionReady: true, steerReady: [] });
  assert.equal(onePoll.statusCode, 200, onePoll.body);
  assert.equal(onePoll.json().messages.length, 1);
  const message = onePoll.json().messages[0];
  assert.equal(message.liveQuestions, true);
  assert.equal(message.liveSteer, undefined);
  const firstClaim = await claim();
  assert.equal(firstClaim.statusCode, 200, firstClaim.body);
  const claimedTask = firstClaim.json().task;
  assert.ok(claimedTask?.runId);

  // 再次压力：已有消息心跳、已有任务心跳照常成功，但不领新消息/新任务。
  await enqueue('session-load-3', 'third queued message');
  const beforeRow = db.sqlite.prepare('SELECT updated_at AS updatedAt, status FROM remote_chat_outbox WHERE id=?')
    .get(message.id) as { updatedAt: string; status: string };
  await delay(20);
  const zeroAgain = await poll({ busy: false, maxMessages: 50, resources: zero });
  assert.deepEqual(zeroAgain.json().messages, []);
  const blockedClaim = await claim();
  assert.equal(blockedClaim.statusCode, 200, blockedClaim.body);
  assert.equal(blockedClaim.json().task, null);
  const chatBeat = await post('/api/agent-worker/chat/heartbeat', {
    id: message.id, activity: 'tool', text: 'progress', toolCall: { toolCallId: 'tc-1' },
  }, worker);
  assert.equal(chatBeat.statusCode, 200, chatBeat.body);
  assert.equal(chatBeat.json().ok, true);
  const afterRow = db.sqlite.prepare('SELECT updated_at AS updatedAt, status FROM remote_chat_outbox WHERE id=?')
    .get(message.id) as { updatedAt: string; status: string };
  assert.equal(afterRow.status, 'running', '续租不得把运行中消息判死');
  assert.ok(afterRow.updatedAt >= beforeRow.updatedAt, 'chat/heartbeat 应刷新 running 租约');
  const taskBeat = await post('/api/agent-worker/heartbeat', { runId: claimedTask.runId, activity: 'tool' }, worker);
  assert.equal(taskBeat.statusCode, 200, taskBeat.body);
  assert.equal(taskBeat.json().runId, claimedTask.runId);
  assert.notEqual(taskBeat.json().cancelRequested, true);

  // slots=0 时登录和模型同步仍然正常（只影响新领取，不影响登录控制面）。
  const signedOut = await post('/api/agent-worker/heartbeat', {
    bridge: 'workbuddy', bridgeVersion: 4, authState: 'signed-out',
    models: [{ id: 'load-model', label: 'Load Model' }, { id: 'load-model-2', label: 'Load Model 2' }],
    currentModel: 'load-model',
  }, worker);
  assert.equal(signedOut.statusCode, 200, signedOut.body);
  const pendingLogin = post('/api/agents/wb-load/remote-workbuddy-login', { waitMs: 5000 });
  await delay(40);
  const zeroWithDirective = await poll({ busy: false, maxMessages: 50, resources: zero, authState: 'signed-out' });
  assert.equal(zeroWithDirective.statusCode, 200, zeroWithDirective.body);
  assert.equal(zeroWithDirective.json().authStart, true);
  assert.deepEqual(zeroWithDirective.json().commands, ['auth/start']);
  assert.deepEqual(zeroWithDirective.json().messages, []);
  const validUrl = 'https://copilot.tencent.com/login?state=load';
  const withUrl = await post('/api/agent-worker/heartbeat', {
    bridge: 'workbuddy', bridgeVersion: 4, authState: 'signed-out', authUrl: validUrl,
  }, worker);
  assert.equal(withUrl.statusCode, 200, withUrl.body);
  const waitingLogin = await pendingLogin;
  assert.equal(waitingLogin.statusCode, 200, waitingLogin.body);
  assert.equal(waitingLogin.json().authUrl, validUrl);
  assert.equal(waitingLogin.json().modelCount, 2);
  const signedIn = await post('/api/agent-worker/heartbeat', {
    bridge: 'workbuddy', bridgeVersion: 4, authState: 'signed-in',
    models: [{ id: 'load-model', label: 'Load Model' }, { id: 'load-model-2', label: 'Load Model 2' }, { id: 'load-model-3', label: 'Load Model 3' }],
    currentModel: 'load-model-3',
  }, worker);
  assert.equal(signedIn.statusCode, 200, signedIn.body);
  const loginView = (await get('/api/agents/wb-load/remote-workbuddy-login')).json();
  assert.equal(loginView.status, 'signed-in');
  assert.equal(loginView.authUrl, null);
  assert.deepEqual(loginView.models, ['load-model', 'load-model-2', 'load-model-3']);
  const settings = (await get('/api/chat/native/wb-load/settings')).json();
  assert.deepEqual(settings.models.map((model: { id: string }) => model.id), ['load-model', 'load-model-2', 'load-model-3']);
  assert.equal(settings.currentModel, 'load-model-3');

  // 恢复渐进放量：slots=1 再领 1 条（此前已有 1 条 running，新消息按会话互斥），随后 slots=2 领走剩余。
  const recoveryOne = await poll({ busy: false, maxMessages: 50, resources: { ...normal, slots: 1 } });
  assert.equal(recoveryOne.statusCode, 200, recoveryOne.body);
  assert.equal(recoveryOne.json().messages.length, 1);
  assert.equal(recoveryOne.json().messages[0].sessionId, 'session-load-2');
  const recoveryTwo = await poll({ busy: false, maxMessages: 50, resources: { ...normal, slots: 2, active: 2 } });
  assert.equal(recoveryTwo.statusCode, 200, recoveryTwo.body);
  assert.equal(recoveryTwo.json().messages.length, 1, '并发占用时已有会话仍受互斥约束');
  assert.equal(recoveryTwo.json().messages[0].sessionId, 'session-load-3');

  const completed = await post('/api/agent-worker/chat/reply', {
    id: message.id, sessionId: message.sessionId, reply: 'completed',
  }, worker);
  assert.equal(completed.statusCode, 200, completed.body);
  await waiting;

  // 旧桥接（不发送 resources 字段）仍可连接、领取和心跳。
  const legacy = await createAgent('wb-legacy');
  await assignIssue('legacy-issue-1', 'wb-legacy');
  const legacyRecord = execution.agent('wb-legacy');
  assert.ok(legacyRecord);
  await new RemoteWorkerChat(db, legacyRecord!).send({
    sessionId: 'session-legacy-1', prompt: 'legacy message',
    signal: AbortSignal.timeout(5000), onSession() {}, onDelta() {}, onQueued() {},
  });
  const legacyPoll = await post('/api/agent-worker/chat/poll', { bridgeVersion: 2, bridge: 'workbuddy', busy: false, maxMessages: 10 }, legacy);
  assert.equal(legacyPoll.statusCode, 200, legacyPoll.body);
  assert.equal(legacyPoll.json().messages.length, 1);
  assert.equal(legacyPoll.json().messages[0].sessionId, 'session-legacy-1');
  assert.equal(legacyPoll.json().messages[0].liveQuestions, undefined);
  const legacyClaim = await post('/api/agent-worker/claim', {}, legacy);
  assert.equal(legacyClaim.statusCode, 200, legacyClaim.body);
  assert.ok(legacyClaim.json().task?.runId, '旧桥接没有 resources 上报时仍可领取');
  const legacyBeat = await post('/api/agent-worker/heartbeat', {
    runId: legacyClaim.json().task.runId, activity: 'tool',
  }, legacy);
  assert.equal(legacyBeat.statusCode, 200, legacyBeat.body);
});

function git(args: string[], cwd: string, env: NodeJS.ProcessEnv = process.env): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], env }).trim();
}

function makeRemote(url: string, root: string): { bare: string; repo: string; base: string; env: NodeJS.ProcessEnv } {
  const bare = join(root, 'remote.git');
  const repo = join(root, 'source');
  mkdirSync(repo, { recursive: true });
  const instead = { GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'url.' + pathToFileURL(bare).href + '.insteadOf', GIT_CONFIG_VALUE_0: url };
  const env = { ...process.env, ...instead };
  git(['init', '--bare', bare], root, env);
  git(['symbolic-ref', 'HEAD', 'refs/heads/dev'], bare, env);
  git(['init', '--initial-branch=dev', repo], root, env);
  writeFileSync(join(repo, 'shared.txt'), 'base\n');
  writeFileSync(join(repo, 'README.md'), '# remote workbuddy e2e\n');
  git(['add', '-A'], repo, env);
  git(['-c', 'user.name=Daxe Test', '-c', 'user.email=test@example.test', 'commit', '-m', 'fixture base'], repo, env);
  const base = git(['rev-parse', 'HEAD'], repo, env);
  git(['remote', 'add', 'origin', url], repo, env);
  git(['push', 'origin', 'dev'], repo, env);
  return { bare, repo, base, env };
}

test('TAN-11234 远程 WorkBuddy 轮巡并发交付 + 续租 + danger-full-access 自动放行 + remoteGit 推送/fetchRemoteDelivery + repairMerge 冲突返修', { timeout: 300_000 }, async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'daex-wb-e2e-patrol-'));
  const dbPath = join(root, 'data', 'test.db');
  mkdirSync(join(root, 'data'), { recursive: true });
  const remoteUrl = 'https://gitee.test/daxe-wb-e2e-' + sha256(root).slice(0, 8) + '.git';
  const repoFixture = makeRemote(remoteUrl, root);
  const previousGitEnv = new Map<string, string | undefined>();
  for (const key of ['GIT_CONFIG_COUNT', 'GIT_CONFIG_KEY_0', 'GIT_CONFIG_VALUE_0']) previousGitEnv.set(key, process.env[key]);
  process.env.GIT_CONFIG_COUNT = '1';
  process.env.GIT_CONFIG_KEY_0 = 'url.' + pathToFileURL(repoFixture.bare).href + '.insteadOf';
  process.env.GIT_CONFIG_VALUE_0 = remoteUrl;

  const db = openDatabase(dbPath);
  migrateDatabase(db);
  seedTeam(db);
  db.sqlite.prepare("INSERT INTO projects (id,name,slug,team_id) VALUES ('project-1','e2e','e2e','team')").run();
  const app = buildApp({ dbHandle: db, env: testEnv(join(root, 'data'), { AUTH_TOKEN: 'test-dashboard-token' }) });
  const appUrl = await app.listen({ host: '127.0.0.1', port: 0 });
  const holder: {
    service?: PatrolService;
    wb?: ReturnType<typeof bridge.createWorkbuddyBridge>;
  } = {};
  t.after(async () => {
    holder.wb?.stop();
    if (holder.service) await holder.service.close().catch(() => undefined);
    await app.close().catch(() => undefined);
    closeDatabase(db);
    for (const [key, value] of previousGitEnv) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    rmSync(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 50 });
  });
  const post = (route: string, payload: object = {}, headers: Record<string, string> = dashboard) =>
    app.inject({ method: 'POST', url: route, headers, payload });
  const get = (route: string, headers: Record<string, string> = dashboard) =>
    app.inject({ method: 'GET', url: route, headers });

  const created = await post('/api/agents', {
    id: 'wb-patrol', name: '远程 WorkBuddy 轮巡', teamId: 'team',
    adapterType: 'external', scope: 'remote', autoProcessMode: 'assigned',
  });
  assert.equal(created.statusCode, 201, created.body);
  const key = await post('/api/agents/wb-patrol/worker-key', { platform: 'workbuddy' });
  assert.equal(key.statusCode, 200, key.body);
  const token = String(key.json().token);
  assert.ok(token);

  const mockEntry = writeMockAcp(root);
  const acpLogPath = join(root, 'acp.log');
  const barrierDir = join(root, 'barrier');
  const configDir = join(root, 'workbuddy-config');
  const dataDir = join(root, 'bridge-data');
  const workDir = join(root, 'bridge-work');
  mkdirSync(configDir, { recursive: true });
  writeFileSync(join(configDir, 'signed-in'), '1');
  const bridgeFile = join(root, 'workbuddy-remote-bridge.mjs');
  writeFileSync(bridgeFile, BRIDGE_SOURCE);
  const loaded = await import(pathToFileURL(bridgeFile).href + '?patrol=' + Date.now()) as typeof bridge;
  const config = {
    origin: appUrl, token, agentId: 'wb-patrol', configDir, dataDir, workDir, gitRoot: join(root, 'bridge-worktrees'),
    maxConcurrency: 2,
  };
  const warnings: string[] = [];
  const mockEnv: NodeJS.ProcessEnv = {
    ...process.env, DAEX_WORKBUDDY_CLI: mockEntry, DAEX_WORKBUDDY_NO_BROWSER: '1',
    MOCK_ACP_LOG: acpLogPath, MOCK_ACP_BARRIER: barrierDir, MOCK_ACP_BARRIER_MS: '45000',
  };
  const patrolBridge = loaded.createWorkbuddyBridge({
    config, env: mockEnv, dataDir, workDir, gitRoot: config.gitRoot,
    logger: { warn: (...args: unknown[]) => warnings.push(args.map(String).join(' ')) },
    sampleResources: simulatedHost(),
    heartbeatMs: 100, pollIntervalMs: 20, presenceHeartbeatMs: 60,
    authProbeMs: 3000, modelProbeMs: 3000, loginPollMs: 20, loginTimeoutMs: 15_000,
  });
  holder.wb = patrolBridge;
  patrolBridge.start();
  await waitFor(async () => {
    const settings = (await get('/api/chat/native/wb-patrol/settings')).json();
    return settings.models?.some((model: { id: string }) => model.id === 'hy4flash-free');
  }, '桥接上报模型目录', 20_000);

  const issues = new IssueService(db);
  const description = (marker: string) => 'TAN-11234 e2e 轮巡并发交付 COMMIT MARKER:' + marker +
    ' SHARED:' + marker + ' NEED_PERMISSION HOLD_BARRIER';
  const issueA = issues.create({ teamId: 'team', title: '轮巡并发交付 A', description: description('A'), projectId: 'project-1', state: 'todo' });
  const issueB = issues.create({ teamId: 'team', title: '轮巡并发交付 B', description: description('B'), projectId: 'project-1', state: 'todo' });
  const execution = new PatrolExecution(db, {});
  const patrol = new PatrolService({
    metrics: fixtureMetrics, db, env: {}, issues: () => issues, eligible: () => true,
    authorizeOwner: () => undefined, execution,
  });
  holder.service = patrol;
  patrol.save('team', 'owner', Settings.parse({
    enabled: true,
    dispatch: { agentId: 'wb-patrol', model: 'hy4flash-free', effort: 'medium', permission: 'danger-full-access' },
    executor: { agents: [{ agentId: 'wb-patrol', model: 'hy4flash-free', effort: 'medium', permission: 'danger-full-access' }] },
    reviewer: null,
    projects: ['project-1'],
    syncLinear: false,
    capacity: { automatic: false, teamLimit: 2 },
    repositories: [{ projectId: 'project-1', address: repoFixture.repo }],
  }));

  const ids = [issueA.id, issueB.id];
  const waitIdle = async (timeoutMs = 150_000) => {
    const deadline = Date.now() + timeoutMs;
    while (ids.some((id) => patrol.isProcessing(id)) && Date.now() < deadline) await delay(40);
    if (ids.some((id) => patrol.isProcessing(id))) {
      const detail = JSON.stringify({
        tasks: ids.map((id) => {
          const task = patrol.task('team', id);
          return { phase: task?.phase, blocker: task?.blocker, activity: task?.activity, head: task?.head };
        }),
        outbox: db.sqlite.prepare("SELECT id, session_id AS sessionId, status, error FROM remote_chat_outbox WHERE agent_id='wb-patrol'").all(),
        logs: patrol.logs('team', 25).map((log) => log.action + ' :: ' + log.detail.slice(0, 300)),
        warnings: warnings.slice(-8),
      });
      assert.fail('轮巡任务应在时限内结束 ' + detail);
    }
  };
  await patrol.tick('team', true);

  // 两路并发占位：两条 outbox 都处于 running，桥接 activeCount=2，任务阶段为 working。
  await waitFor(() => {
    const rows = db.sqlite.prepare("SELECT id, session_id AS sessionId, status, updated_at AS updatedAt FROM remote_chat_outbox WHERE agent_id='wb-patrol'").all() as
      Array<{ id: string; sessionId: string; status: string; updatedAt: string }>;
    return rows.length === 2 && rows.every((row) => row.status === 'running') && patrolBridge.activeCount === 2
      && ids.every((id) => patrol.task('team', id)?.phase === 'working') ? rows : undefined;
  }, '两路并发占位', 30_000);
  const outboxBefore = db.sqlite.prepare("SELECT id, updated_at AS updatedAt FROM remote_chat_outbox WHERE agent_id='wb-patrol' ORDER BY id").all() as
    Array<{ id: string; updatedAt: string }>;
  const initialLease = new Map(outboxBefore.map((row) => [row.id, row.updatedAt]));
  // A loaded Windows host can stall timers for a moment, so wait for the
  // renewal instead of assuming it happens inside one fixed 450ms window.
  const outboxAfter = await waitFor(() => {
    const rows = db.sqlite.prepare("SELECT id, updated_at AS updatedAt, status FROM remote_chat_outbox WHERE agent_id='wb-patrol' ORDER BY id").all() as
      Array<{ id: string; updatedAt: string; status: string }>;
    return rows.length === 2 && rows.every((row) => row.status === 'running' && row.updatedAt > (initialLease.get(row.id) ?? ''))
      ? rows : undefined;
  }, 'chat/heartbeat 续租', 15_000);
  for (const after of outboxAfter) assert.equal(after.status, 'running', '20s 心跳周期压缩后仍保持 running（不误杀）');
  const logsSoFar = patrol.logs('team', 500);
  assert.ok(logsSoFar.some((log) => log.action === '并发占位' && /已用 2\/2/.test(log.detail)),
    '应记录两路并发占位：' + logsSoFar.filter((log) => log.action === '并发占位').map((log) => log.detail).join(' | '));

  // 确认 ACP 收到了自动放行的权限请求（进入 fullAccess 模式并选择 allow_once）。
  await waitFor(() => {
    const entries = readMockLog(acpLogPath);
    return entries.filter((entry) => entry.permissionOutcome?.outcome === 'selected' && entry.permissionOutcome.optionId === 'allow-1').length >= 2
      ? entries : undefined;
  }, 'danger-full-access 自动放行', 20_000);
  const permEntries = readMockLog(acpLogPath);
  assert.ok(permEntries.some((entry) => entry.method === 'session/set_config_option' &&
    entry.params?.configId === 'mode' && entry.params?.value === 'fullAccess'));
  assert.equal(permEntries.filter((entry) => entry.permissionOutcome?.outcome === 'selected').length, 2);

  // 放行两个等待中的 ACP 回合；它们各自提交并推送 patrol/* 隔离分支。
  writeFileSync(join(barrierDir, 'release'), 'go');
  await waitIdle();
  // 第一轮交付后可能出现合并冲突返修：下一轮审核/合并直至两条都 done。
  const rounds: string[] = [];
  for (let i = 0; i < 12; i++) {
    const phases = ids.map((id) => patrol.task('team', id)?.phase);
    rounds.push(phases.join(','));
    if (phases.every((phase) => phase === 'done')) break;
    await patrol.tick('team', true);
    await waitIdle();
  }
  const blockedDetail = JSON.stringify(ids.map((id) => patrol.task('team', id)?.blocker))
    + '\n' + patrol.logs('team', 300).slice(-12).map((log) => log.action + ' :: ' + log.detail.slice(0, 500)).join('\n');
  assert.deepEqual(ids.map((id) => patrol.task('team', id)?.phase), ['done', 'done'],
    '两条事项都应完成，阶段轨迹: ' + rounds.join(' -> ') + '\n' + blockedDetail);

  const mergedA = git(['--git-dir', repoFixture.bare, 'show', 'dev:marker-A.txt'], root);
  const mergedB = git(['--git-dir', repoFixture.bare, 'show', 'dev:marker-B.txt'], root);
  assert.equal(mergedA, 'from A');
  assert.equal(mergedB, 'from B');
  assert.equal(git(['--git-dir', repoFixture.bare, 'show', 'dev:shared.txt'], root), 'merged-by-workbuddy');

  const logs = patrol.logs('team', 1000);
  const details = logs.map((log) => log.action + ' ' + log.detail).join('\n');
  assert.match(details, /已从远端分支拉取交付提交/);
  assert.match(details, /已从远端分支拉取返修提交/);
  assert.match(details, /合并冲突返修|合并需要返修/);
  assert.match(details, /origin\/patrol\//);
  // 原会话返修基于 task.worktree + remoteGit，并且返修后的提交包含原交付和最新 dev。
  const repairs = readMockLog(acpLogPath).filter((entry) => entry.event === 'repair');
  assert.ok(repairs.length >= 1, '至少一次基于原会话的合并冲突返修');
  assert.ok(patrol.logs('team', 1000).some((log) => /已从远端分支拉取返修提交/.test(log.action)));
  assert.deepEqual(warnings, [], '正常轮巡不应有桥接告警');
});
