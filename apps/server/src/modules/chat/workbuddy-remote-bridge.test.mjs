import { simulatedHost } from './bridge-load-fixture.mjs';
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import {
  existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync,
} from 'node:fs';
import { rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { createServer as createNetServer } from 'node:net';
import { homedir, tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import * as bridge from './workbuddy-remote-bridge.mjs';
import * as dshBridge from './dsh-remote-bridge.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const BRIDGE_PATH = join(HERE, 'workbuddy-remote-bridge.mjs');
const VALID_URL = 'https://copilot.tencent.com/login?state=mock-test';

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

async function waitFor(check, label, timeoutMs = 10000) {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    const value = await check();
    if (value) return value;
    await sleep(15);
  }
  throw Error('等待超时：' + label);
}

async function freePort() {
  const server = createNetServer();
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  await new Promise(resolve => server.close(resolve));
  return port;
}

function readLog(path) {
  if (!existsSync(path)) return [];
  return readFileSync(path, 'utf8').split(/\r?\n/).filter(Boolean).flatMap(line => {
    try { return [JSON.parse(line)]; } catch { return []; }
  });
}

const MOCK_ACP_SOURCE = `
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';

const logPath = process.env.MOCK_ACP_LOG;
const scenario = process.env.MOCK_ACP_SCENARIO || 'normal';
const configDir = process.env.CODEBUDDY_CONFIG_DIR || process.env.WORKBUDDY_CONFIG_DIR || '';
let activeId = randomUUID();
let sessionCwd = process.cwd();
function log(entry) { if (logPath) fs.appendFileSync(logPath, JSON.stringify({ pid: process.pid, ...entry }) + '\\n'); }
function send(message) { process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\\n'); }
function signedIn() { try { return fs.existsSync(path.join(configDir, 'signed-in')); } catch { return false; } }
const current = { model: 'hy4flash-free', thought_level: 'medium', mode: 'default' };
const values = { model: ['hy4flash-free', 'hy4flash', 'glm-4.5'], thought_level: ['low', 'medium', 'high'], mode: ['default', 'acceptEdits', 'plan', 'fullAccess'] };
const options = () => Object.entries(values).map(([category, ids]) => ({ id: category, category, type: 'select', currentValue: current[category], options: ids.map(value => ({ name: value, value })) }));
let serverId = 9000;
const waiting = new Map();
function ask(method, params) { const id = serverId++; send({ id, method, params }); return new Promise(resolve => waiting.set(id, resolve)); }
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
let buffer = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', chunk => {
  buffer += chunk;
  let index;
  while ((index = buffer.indexOf('\\n')) >= 0) {
    const line = buffer.slice(0, index); buffer = buffer.slice(index + 1);
    if (line.trim()) void handleRequest(JSON.parse(line));
  }
});
process.stdin.on('end', () => process.exit(0));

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
        send({ method: '_codebuddy.ai/authUrl', params: { authUrl: 'https://copilot.tencent.com/login?state=mock-test' } });
        fs.mkdirSync(configDir, { recursive: true });
        fs.writeFileSync(path.join(configDir, 'signed-in'), '1');
        result = {};
        break;
      }
      case 'session/new':
        sessionCwd = req.params.cwd;
        result = { sessionId: activeId, configOptions: options() };
        break;
      case 'session/load':
        if (req.params.sessionId) activeId = req.params.sessionId;
        if (req.params.cwd) sessionCwd = req.params.cwd;
        result = { configOptions: options() };
        break;
      case 'session/set_config_option':
        if (!(req.params.configId in current)) throw new Error('unknown config option');
        current[req.params.configId] = req.params.value;
        result = { configOptions: options() };
        break;
      case 'session/steer':
        result = { steered: req.params.sessionId === activeId && req.params.clientUserMessageId === 'live-steer' };
        break;
      case 'session/prompt': {
        const prompt = (req.params.prompt || []).filter(part => part.type === 'text').map(part => part.text).join('\\n');
        send({ method: 'session/update', params: { sessionId: activeId, update: { sessionUpdate: 'tool_call', toolCallId: 'tc-1', title: 'mock tool', kind: 'execute', status: 'in_progress' } } });
        if (prompt.includes('NEED_PERMISSION')) {
          const answer = await ask('session/request_permission', { sessionId: activeId, toolCall: { toolCallId: 'tc-1' }, options: [{ optionId: 'deny-1', kind: 'reject_once', name: '拒绝' }, { optionId: 'allow-1', kind: 'allow_once', name: '允许本次' }] });
          const outcome = answer.result && answer.result.outcome;
          log({ permissionOutcome: outcome });
          const text = outcome && outcome.outcome === 'selected' ? 'allowed:' + outcome.optionId : 'cancelled';
          send({ method: 'session/update', params: { sessionId: activeId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } } } });
          result = { sessionId: activeId, stopReason: 'end_turn' };
          break;
        }
        if (prompt.includes('HOLD')) {
          const barrier = process.env.MOCK_ACP_BARRIER;
          fs.mkdirSync(barrier, { recursive: true });
          const ready = path.join(barrier, process.pid + '-' + Math.random().toString(36).slice(2) + '.ready');
          fs.writeFileSync(ready, '1');
          const stop = Date.now() + 15000;
          while (fs.readdirSync(barrier).filter(name => name.endsWith('.ready')).length < 2 && Date.now() < stop) await sleep(15);
          if (fs.readdirSync(barrier).filter(name => name.endsWith('.ready')).length < 2) {
            send({ method: 'session/update', params: { sessionId: activeId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'barrier-timeout' } } } });
            result = { sessionId: activeId, stopReason: 'end_turn' };
            break;
          }
        }
        if (prompt.includes('COMMIT')) {
          const marker = prompt.includes(' A') ? 'A' : prompt.includes(' B') ? 'B' : 'X';
          fs.writeFileSync(path.join(sessionCwd, 'marker-' + marker + '.txt'), 'from ' + marker + '\\n');
          execFileSync('git', ['add', '-A'], { cwd: sessionCwd });
          execFileSync('git', ['-c', 'user.name=Mock WorkBuddy', '-c', 'user.email=mock@example.test', 'commit', '-m', 'mock workbuddy ' + marker], { cwd: sessionCwd });
        }
        send({ method: 'session/update', params: { sessionId: activeId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'hello ' } } } });
        await sleep(Number(process.env.MOCK_ACP_DELAY_MS || 0));
        send({ method: 'session/update', params: { sessionId: activeId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'world' } } } });
        send({ method: 'session/update', params: { sessionId: activeId, update: { sessionUpdate: 'tool_call_update', toolCallId: 'tc-1', status: 'completed' } } });
        result = { sessionId: activeId, stopReason: 'end_turn' };
        break;
      }
      default: throw new Error('unexpected method ' + req.method);
    }
    send({ id: req.id, result });
  } catch (error) {
    send({ id: req.id, error: { code: -32000, message: String(error && error.message || error) } });
  }
}
`;

function writeMockAcp(dir) {
  const entry = join(dir, 'mock-acp.mjs');
  writeFileSync(entry, MOCK_ACP_SOURCE);
  return entry;
}

test('WorkBuddy sends a native image block over ACP before its original prompt returns', { timeout: 10000 }, async t => {
  const dir = mkdtempSync(join(tmpdir(), 'daxe-wb-steer-'));
  t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 5 }));
  const log = join(dir, 'acp.log');
  const cli = { node: process.execPath, entry: writeMockAcp(dir), cwd: dir,
    env: { ...process.env, MOCK_ACP_LOG: log, MOCK_ACP_DELAY_MS: '1600' } };
  const { promise: ready, resolve } = Promise.withResolvers();
  let done = false;
  const running = bridge.runAcpTurn(cli, { prompt: 'original', timeoutMs: 5000 }, { onSteerReady: resolve })
    .finally(() => { done = true; });
  const steer = await ready;
  const image = { mimeType: 'image/png', data: 'dGVzdA==' };
  assert.equal(await steer({ id: 'live-steer', text: 'remote document path', images: [image] }), true);
  assert.equal(done, false);
  assert.equal((await running).reply, 'hello world');
  const entries = readLog(log);
  const original = entries.find(entry => entry.method === 'session/prompt');
  const injected = entries.find(entry => entry.method === 'session/steer');
  assert.equal(injected.params.sessionId, original.params.sessionId);
  assert.deepEqual(injected.params.contentBlocks, [{ type: 'text', text: 'remote document path' }, { type: 'image', ...image }]);
});

async function createRelayStub(t, { key, agentId, channel }) {
  const state = {
    heartbeats: [], taskHeartbeats: [], replies: [], reports: [], polls: [], chatHeartbeats: [],
    accepts: [], binds: [], claims: [], messages: [], tasks: [], pollExtras: [], heartbeatExtras: [],
    wireBodies: [], via: [],
    lan: 0, cloud: 0, lanDown: false, lanAttemptBodies: [],
  };
  const route = async (path, body) => {
    switch (path) {
      case 'heartbeat':
        if (body.runId) {
          state.taskHeartbeats.push(body);
          return { ok: true };
        }
        state.heartbeats.push(body);
        return {
          ok: true, agentId, mode: 'presence', timestamp: new Date().toISOString(),
          ...(state.heartbeatExtras.length ? state.heartbeatExtras.shift() : {}),
        };
      case 'claim': {
        state.claims.push(body);
        return { task: state.tasks.shift() ?? null };
      }
      case 'chat/poll': {
        state.polls.push(body);
        const result = { ok: true, message: null, messages: [] };
        if (state.pollExtras.length) Object.assign(result, state.pollExtras.shift());
        if (!body.busy && state.messages.length) {
          const batch = state.messages.splice(0, Math.max(1, Number(body.maxMessages) || 1));
          result.messages = batch;
          result.message = batch[0];
        }
        return result;
      }
      case 'chat/heartbeat':
        state.chatHeartbeats.push(body);
        return { ok: true };
      case 'chat/accept':
        state.accepts.push(body);
        return { ok: true };
      case 'chat/bind':
        state.binds.push(body);
        return { ok: true };
      case 'chat/reply':
        state.replies.push(body);
        return { ok: true };
      case 'report':
        state.reports.push(body);
        return { ok: true };
      case 'git/credential':
        return { ok: true, available: false };
      case 'mcp':
        return { ok: true, path };
      default:
        return { ok: false };
    }
  };
  const server = createServer(async (req, res) => {
    const done = (status, value = '') => {
      res.writeHead(status, { 'content-type': 'text/plain; charset=utf-8' });
      res.end(value);
    };
    try {
      if (req.method !== 'POST') return done(405);
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      const raw = Buffer.concat(chunks).toString('utf8');
      state.wireBodies.push(raw);
      if (req.url === '/api/agent-worker/relay/direct' || req.url === '/api/agent-worker/relay/exchange') {
        const parsed = JSON.parse(raw);
        if (parsed.channel !== channel) return done(403);
        let data;
        try { data = bridge.openPacket(key, 'request', parsed.packet); } catch { return done(403); }
        if (data.agentId !== agentId) return done(403);
        state.via.push(req.url.endsWith('direct') ? 'direct' : 'exchange');
        const payload = await route(data.path, data.body || {});
        return done(200, bridge.seal(key, 'response', {
          id: data.id, agentId, status: 200, type: 'application/json', data: JSON.stringify(payload),
        }));
      }
      if (req.url === '/tarball') {
        const bytes = Buffer.from(req.headers['x-tarball'] || '');
        return done(200, bytes);
      }
      return done(404);
    } catch (error) {
      done(500, String(error?.stack || error));
    }
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  state.url = 'http://127.0.0.1:' + server.address().port;
  t.after(() => new Promise(resolve => server.close(resolve)));
  return state;
}

function makeRelayFetch(state) {
  return async (target, options = {}) => {
    const url = new URL(String(target));
    state.wireBodies.push(String(options.body ?? ''));
    if (url.origin === 'https://cloud.daxe.test') {
      state.cloud++;
      return fetch(state.url + '/api/agent-worker/relay/exchange', {
        ...options, headers: { 'content-type': 'application/json' },
      });
    }
    if (url.origin === 'http://192.168.1.50:5181') {
      state.lan++;
      if (state.lanDown) {
        state.lanAttemptBodies.push(String(options.body ?? ''));
        throw Error('LAN down');
      }
      return fetch(state.url + '/api/agent-worker/relay/direct', {
        ...options, headers: { 'content-type': 'application/json' },
      });
    }
    throw Error('unexpected fetch target: ' + target);
  };
}

async function relayConfig(overrides = {}) {
  return {
    channel: 'a'.repeat(64),
    key: randomBytes(32).toString('base64url'),
    agentId: 'remote-wb',
    cloud: 'https://cloud.daxe.test',
    lan: ['http://192.168.1.50:5181'],
    mcpPort: await freePort(),
    mcpKey: randomBytes(32).toString('base64url'),
    maxConcurrency: 1,
    ...overrides,
  };
}

function makeTempDir(t, prefix = 'daxe-wb-') {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));
  return dir;
}

function git(args, cwd) {
  return execFileSync('git', args, { cwd, encoding: 'utf8', windowsHide: true }).trim();
}

function createGitRemote(dir) {
  const bare = join(dir, 'remote.git');
  const seed = join(dir, 'seed');
  mkdirSync(seed, { recursive: true });
  git(['init', '--bare', bare], dir);
  git(['init', seed], dir);
  writeFileSync(join(seed, 'README.md'), '# fixture\n');
  git(['add', '-A'], seed);
  git(['-c', 'user.name=Daxe Test', '-c', 'user.email=test@example.test', 'commit', '-m', 'fixture base'], seed);
  const base = git(['rev-parse', 'HEAD'], seed);
  git(['remote', 'add', 'origin', bare], seed);
  git(['push', 'origin', 'HEAD:refs/heads/dev'], seed);
  return { bare, base, remoteUrl: pathToFileURL(bare).href };
}

test('Relay v4：与 DSH 桥接双向兼容的 AES-256-GCM，LAN 优先且云端回退复用同一密文包', async t => {
  const key = randomBytes(32).toString('base64url');
  const secret = { hello: 'secret', nested: [1, 2, 3] };
  const wbSealed = bridge.seal(key, 'request', secret);
  assert.deepEqual(dshBridge.openPacket(key, 'request', wbSealed), secret);
  const dshSealed = dshBridge.seal(key, 'response', secret);
  assert.deepEqual(bridge.openPacket(key, 'response', dshSealed), secret);
  assert.throws(() => bridge.openPacket(key, 'request', dshSealed));
  assert.notEqual(bridge.seal(key, 'request', secret), wbSealed);

  const stub = await createRelayStub(t, { key, agentId: 'remote-wb', channel: 'a'.repeat(64) });
  const fetchImpl = makeRelayFetch(stub);
  const config = {
    channel: 'a'.repeat(64), key, agentId: 'remote-wb',
    cloud: 'https://cloud.daxe.test', lan: ['http://192.168.1.50:5181'],
  };
  stub.lanDown = true;
  const first = await bridge.forward(config, 'chat/poll', { bridgeVersion: 2, probe: 'probe-secret-payload' }, fetchImpl);
  assert.equal(first.status, 200);
  assert.equal(JSON.parse(first.data).ok, true);
  assert.equal(stub.lan, 1);
  assert.equal(stub.cloud, 1);
  assert.equal(stub.lanAttemptBodies.length, 1);
  assert.equal(stub.lanAttemptBodies[0], stub.wireBodies.at(-1),
    'LAN/cloud retries must reuse the exact encrypted envelope and request id');
  const rawWire = stub.wireBodies.join('\n');
  assert.ok(!rawWire.includes('probe-secret-payload'));
  assert.ok(!rawWire.includes(key));
  assert.deepEqual(stub.polls.at(-1), { bridgeVersion: 2, probe: 'probe-secret-payload' });
  // Within the 30s retry window the same state skips the known-bad LAN origin.
  await bridge.forward(config, 'heartbeat', {}, fetchImpl);
  assert.equal(stub.lan, 1);
  assert.equal(stub.cloud, 2);
  // A fresh config tries LAN again and prefers it when reachable.
  stub.lanDown = false;
  const fresh = { ...config };
  await bridge.forward(fresh, 'heartbeat', {}, fetchImpl);
  assert.equal(stub.lan, 2);
  assert.equal(stub.cloud, 2);
  assert.equal(stub.via.at(-1), 'direct');

  // Malformed credentials never leave the bridge.
  await assert.rejects(bridge.forward({ ...config, key: 'short' }, 'heartbeat', {}, fetchImpl), /桥接配置无效/);
  await assert.rejects(bridge.forward({ ...config, channel: 'xyz' }, 'heartbeat', {}, fetchImpl), /桥接配置无效/);
});

test('本地回环 MCP 代理只接受 127.0.0.1:<mcpPort>/mcp 与 Bearer mcpKey', async t => {
  const port = await freePort();
  const mcpKey = randomBytes(32).toString('base64url');
  const calls = [];
  const server = bridge.startMcpProxy({ mcpPort: port, mcpKey }, async (config, path, body) => {
    calls.push({ path, body });
    return { status: 200, type: 'application/json', data: JSON.stringify({ ok: true, path }) };
  });
  if (!server.listening) await once(server, 'listening');
  t.after(() => new Promise(resolve => server.close(resolve)));
  const endpoint = `http://127.0.0.1:${port}/mcp`;
  const post = (token, body = { jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }) =>
    fetch(endpoint, {
      method: 'POST',
      headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
  assert.equal((await post('wrong')).status, 403);
  const ok = await post(mcpKey);
  assert.equal(ok.status, 200);
  assert.deepEqual(await ok.json(), { ok: true, path: 'mcp' });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].body.method, 'tools/list');
  assert.equal((await fetch(endpoint, { headers: { authorization: 'Bearer ' + mcpKey } })).status, 405);
  assert.equal((await fetch(`http://127.0.0.1:${port}/other`, {
    method: 'POST', headers: { authorization: 'Bearer ' + mcpKey }, body: '{}',
  })).status, 403);
});

test('远程登录与模型探测：authState 上报、auth/start 合法 authUrl、登录后模型列表上报', async t => {
  const dir = makeTempDir(t);
  const mockEntry = writeMockAcp(dir);
  const configDir = join(dir, 'config');
  const dataDir = join(dir, 'data');
  const workDir = join(dir, 'work');
  const logPath = join(dir, 'acp.log');
  const config = await relayConfig({ configDir });
  const stub = await createRelayStub(t, config);
  const fetchImpl = makeRelayFetch(stub);
  const wb = bridge.createWorkbuddyBridge({
    sampleResources: simulatedHost(),
    config, fetchImpl, logger: { warn() {} }, dataDir, workDir,
    heartbeatMs: 50, pollIntervalMs: 15, authProbeMs: 10000,
    loginPollMs: 15, loginTimeoutMs: 5000, presenceHeartbeatMs: 50,
    env: {
      ...process.env, DAEX_WORKBUDDY_CLI: mockEntry, MOCK_ACP_LOG: logPath,
      DAEX_WORKBUDDY_NO_BROWSER: '1',
    },
  });
  t.after(() => wb.stop());
  wb.start();

  await waitFor(() => stub.heartbeats.some(item => item.authState === 'signed-out'), '初始 signed-out 心跳');
  assert.ok(!stub.heartbeats.some(item => item.authUrl));
  assert.equal(wb.state.authState, 'signed-out');
  assert.equal(bridge.HEARTBEAT_MS, 20000);
  assert.equal(bridge.extractCommands({ authStart: true }).length, 1);
  assert.equal(bridge.extractCommands({ auth: { action: 'start' } }).length, 1);
  assert.equal(bridge.extractCommands({ commands: ['auth/start', { type: 'auth/start' }] }).length, 2);
  assert.equal(bridge.extractCommands({ message: { id: 'x', prompt: 'hello' } }).length, 0);

  stub.pollExtras.push({ commands: [{ type: 'auth/start' }] });
  const urlHeartbeat = await waitFor(() => stub.heartbeats.find(item => item.authUrl), 'authUrl 心跳');
  assert.equal(urlHeartbeat.authUrl, VALID_URL);
  assert.equal(urlHeartbeat.authState, 'signed-out');
  await waitFor(() => stub.heartbeats.some(item => item.authState === 'signed-in'), 'signed-in 心跳');
  const modelsHeartbeat = await waitFor(
    () => stub.heartbeats.find(item => Array.isArray(item.models) && item.models.length), 'models 心跳');
  assert.deepEqual(modelsHeartbeat.models.map(item => item.id), ['hy4flash-free', 'hy4flash', 'glm-4.5']);
  assert.equal(modelsHeartbeat.models[0].label, 'Hy4 flash 免费版');
  assert.equal(modelsHeartbeat.models[1].label, 'Hy4 flash 付费版');
  assert.equal(modelsHeartbeat.currentModel, 'hy4flash-free');
  assert.deepEqual(modelsHeartbeat.models[0].efforts.map(item => item.id), ['low', 'medium', 'high']);
  const signedIndex = stub.heartbeats.findIndex(item => item.authState === 'signed-in');
  const modelsIndex = stub.heartbeats.findIndex(item => item.models?.length);
  assert.ok(modelsIndex >= signedIndex, '模型列表应在 signed-in 之后上报');
  assert.equal(wb.state.authState, 'signed-in');

  // authUrl is only ever visible inside the AES-GCM envelope.
  for (const raw of stub.wireBodies) {
    assert.ok(!raw.includes('copilot.tencent.com'));
    assert.ok(!raw.includes(config.key));
  }
  const entries = readLog(logPath);
  assert.ok(entries.some(item => item.method === 'authenticate' && item.params?.methodId === 'internal'));
  const probeMethods = entries.map(item => item.method);
  assert.ok(probeMethods.includes('session/new'));
  assert.ok(probeMethods.includes('session/load'));
  assert.ok(!probeMethods.includes('session/prompt'), '模型探测不得发送 prompt');
  assert.ok(stub.polls.some(item => item.authState === 'signed-in'));
});

test('auth/start 严格拦截非白名单 authUrl：不泄露 URL、保持未登录并上报错误', async t => {
  assert.equal(bridge.validateAuthUrl(VALID_URL), VALID_URL);
  assert.equal(bridge.validateAuthUrl('https://copilot.tencent.com/login'), 'https://copilot.tencent.com/login');
  const invalid = [
    undefined, null, 42, '', 'not a url',
    'https://example.com/login',
    'https://copilot.tencent.com.evil.example/login',
    'https://sub.copilot.tencent.com/login',
    'http://copilot.tencent.com/login',
    'https://copilot.tencent.com/',
    'https://copilot.tencent.com/login/extra',
    'https://copilot.tencent.com/login%2f..%2fevil',
    'https://copilot.tencent.com:8443/login',
    'https://user:pass@copilot.tencent.com/login',
    'https://copilot.tencent.com/LOGIN',
    'javascript:alert(1)',
  ];
  for (const value of invalid) assert.equal(bridge.validateAuthUrl(value), null, String(value));

  const dir = makeTempDir(t);
  const mockEntry = writeMockAcp(dir);
  const configDir = join(dir, 'config');
  const dataDir = join(dir, 'data');
  const workDir = join(dir, 'work');
  const logPath = join(dir, 'acp.log');
  const config = await relayConfig({ configDir });
  const stub = await createRelayStub(t, config);
  const fetchImpl = makeRelayFetch(stub);
  const wb = bridge.createWorkbuddyBridge({
    sampleResources: simulatedHost(),
    config, fetchImpl, logger: { warn() {} }, dataDir, workDir,
    heartbeatMs: 50, pollIntervalMs: 15, authProbeMs: 10000,
    loginPollMs: 15, loginTimeoutMs: 5000, presenceHeartbeatMs: 40,
    env: {
      ...process.env, DAEX_WORKBUDDY_CLI: mockEntry, MOCK_ACP_LOG: logPath,
      MOCK_ACP_SCENARIO: 'bad-url', MOCK_BAD_URL: 'https://copilot.tencent.com.evil.example/login',
    },
  });
  t.after(() => wb.stop());
  wb.start();
  await waitFor(() => stub.heartbeats.some(item => item.authState === 'signed-out'), '初始 signed-out 心跳');
  stub.heartbeatExtras.push({ commands: ['auth/start'] });
  const failed = await waitFor(
    () => stub.heartbeats.find(item => typeof item.authError === 'string' && item.authError.includes('登录地址')),
    '非法 URL 错误心跳');
  assert.equal(failed.authState, 'signed-out');
  assert.equal(wb.state.authState, 'signed-out');
  assert.equal(wb.state.authUrl, undefined);
  assert.ok(wb.state.authError.includes('登录地址'));
  assert.ok(!stub.heartbeats.some(item => item.authUrl));
  for (const raw of stub.wireBodies) {
    assert.ok(!raw.includes('evil.example'));
    assert.ok(!raw.includes('copilot.tencent.com'));
  }
});

test('ACP 会话：tool_call/流式文本转发、心跳续期、绑定、回复与会话续接注入 loopback MCP', async t => {
  const dir = makeTempDir(t);
  const mockEntry = writeMockAcp(dir);
  const configDir = join(dir, 'config');
  mkdirSync(configDir, { recursive: true });
  writeFileSync(join(configDir, 'signed-in'), '1');
  const dataDir = join(dir, 'data');
  const workDir = join(dir, 'work');
  const logPath = join(dir, 'acp.log');
  const config = await relayConfig({ configDir });
  const stub = await createRelayStub(t, config);
  const fetchImpl = makeRelayFetch(stub);
  const wb = bridge.createWorkbuddyBridge({
    sampleResources: simulatedHost(),
    config, fetchImpl, logger: { warn() {} }, dataDir, workDir,
    heartbeatMs: 40, pollIntervalMs: 15, authProbeMs: 10000, loginPollMs: 15, loginTimeoutMs: 5000,
    env: {
      ...process.env, DAEX_WORKBUDDY_CLI: mockEntry, MOCK_ACP_LOG: logPath,
      MOCK_ACP_DELAY_MS: '160',
    },
  });
  t.after(() => wb.stop());
  wb.start();
  await waitFor(() => wb.state.authState === 'signed-in' && wb.state.models.length, '登录就绪与模型列表');

  const sessionId = 'session-remote-' + randomUUID().slice(0, 12);
  const first = {
    id: 'rout-' + randomUUID(), sessionId, prompt: 'do the work',
    createdAt: new Date().toISOString(),
  };
  stub.messages.push(first);
  const reply = await waitFor(() => stub.replies.find(item => item.id === first.id), 'chat/reply');
  assert.equal(reply.sessionId, sessionId);
  assert.equal(reply.reply, 'hello world');
  assert.ok(stub.accepts.some(item => item.id === first.id));
  const bind = stub.binds.find(item => item.id === first.id);
  assert.ok(bind?.nativeId);
  assert.ok(stub.chatHeartbeats.some(item => item.id === first.id));
  const beats = stub.chatHeartbeats.filter(item => item.id === first.id);
  assert.ok(beats.every(item => item.activity === 'tool'));
  assert.ok(beats.some(item => item.toolCall?.toolCallId === 'tc-1'),
    'tool_call 事件应随 chat/heartbeat 转发');
  assert.ok(beats.some(item => typeof item.text === 'string' && item.text.includes('hello')),
    '流式文本应随心跳转发');

  const entries = readLog(logPath);
  const newEntry = entries.find(item => item.method === 'session/new' && item.params.cwd === workDir);
  assert.ok(newEntry);
  assert.equal(newEntry.params.cwd, workDir);
  assert.equal(newEntry.params.mcpServers[0].url, `http://127.0.0.1:${config.mcpPort}/mcp`);
  assert.equal(newEntry.params.mcpServers[0].headers[0].value, 'Bearer ' + config.mcpKey);
  assert.ok(stub.polls.some(item => item.bridge === 'workbuddy' && item.authState === 'signed-in' &&
    Array.isArray(item.models) && item.models.length));

  const second = {
    id: 'rout-' + randomUUID(), sessionId, nativeId: bind.nativeId,
    prompt: 'again', createdAt: new Date().toISOString(),
  };
  stub.messages.push(second);
  const reply2 = await waitFor(() => stub.replies.find(item => item.id === second.id), '续接 chat/reply');
  assert.equal(reply2.reply, 'hello world');
  assert.ok(!stub.binds.some(item => item.id === second.id), '续接已有会话不应重复绑定');
  const entries2 = readLog(logPath);
  assert.ok(entries2.some(item => item.method === 'session/load' && item.params.sessionId === bind.nativeId &&
    item.params.mcpServers?.[0]?.url === `http://127.0.0.1:${config.mcpPort}/mcp`));
});

test('权限策略：仅自动轮巡 + danger-full-access 放行 allow-once，非自动会话取消拦截', async t => {
  assert.equal(bridge.shouldAutoAllow({ auto: true, permission: 'danger-full-access' }), true);
  assert.equal(bridge.shouldAutoAllow({ auto: true, permission: 'workspace-write' }), false);
  assert.equal(bridge.shouldAutoAllow({ auto: false, permission: 'danger-full-access' }), false);
  assert.equal(bridge.shouldAutoAllow({ auto: undefined, permission: 'danger-full-access' }), false);
  assert.equal(bridge.shouldAutoAllow({
    auto: true, permission: 'danger-full-access', autoDecisions: false,
  }), false);

  const dir = makeTempDir(t);
  const mockEntry = writeMockAcp(dir);
  const logPath = join(dir, 'acp.log');
  const configDir = join(dir, 'config');
  mkdirSync(configDir, { recursive: true });
  writeFileSync(join(configDir, 'signed-in'), '1');
  const cwd = join(dir, 'work');
  mkdirSync(cwd, { recursive: true });
  const cli = {
    node: process.execPath, entry: mockEntry, cwd, configDir,
    env: {
      ...process.env, MOCK_ACP_LOG: logPath, CODEBUDDY_CONFIG_DIR: configDir,
      WORKBUDDY_CONFIG_DIR: configDir,
    },
  };
  const allowed = await bridge.runAcpTurn(cli, { prompt: 'NEED_PERMISSION', timeoutMs: 15000 }, {
    permission: 'danger-full-access', autoApprove: true,
  });
  assert.equal(allowed.reply, 'allowed:allow-1');
  let entries = readLog(logPath);
  assert.ok(entries.some(item => item.method === 'session/set_config_option' &&
    item.params.configId === 'mode' && item.params.value === 'fullAccess'));
  assert.ok(entries.some(item => item.permissionOutcome?.outcome === 'selected' &&
    item.permissionOutcome?.optionId === 'allow-1'));

  writeFileSync(logPath, '');
  await assert.rejects(bridge.runAcpTurn(cli, { prompt: 'NEED_PERMISSION', timeoutMs: 15000 }, {
    permission: 'danger-full-access', autoApprove: false,
  }), /需要在客户端确认此授权/);
  entries = readLog(logPath);
  assert.ok(entries.some(item => item.permissionOutcome?.outcome === 'cancelled'));
  assert.ok(!entries.some(item => item.method === 'session/set_config_option' &&
    item.params.configId === 'mode' && item.params.value === 'fullAccess'),
  '非自动会话不得进入 CLI fullAccess 模式绕过确认');
});

test('remoteGit：按基线检出隔离工作树，独立提交并推送 patrol/* 交付分支', async t => {
  const dir = makeTempDir(t);
  const remote = createGitRemote(dir);
  const root = join(dir, 'patrol');
  const a = { remoteUrl: remote.remoteUrl, base: remote.base, branch: 'patrol/tan-11231-a' };
  const b = { remoteUrl: remote.remoteUrl, base: remote.base, branch: 'patrol/tan-11231-b' };
  const [workA, workB] = await Promise.all([
    bridge.prepareRemoteWorktree(a, { root }),
    bridge.prepareRemoteWorktree(b, { root }),
  ]);
  assert.notEqual(workA, workB);
  assert.equal(git(['rev-parse', 'HEAD'], workA), remote.base);
  assert.equal(git(['rev-parse', 'HEAD'], workB), remote.base);
  assert.equal(git(['branch', '--show-current'], workA), a.branch);
  assert.equal(git(['branch', '--show-current'], workB), b.branch);

  writeFileSync(join(workA, 'only-a.txt'), 'from a\n');
  writeFileSync(join(workB, 'only-b.txt'), 'from b\n');
  assert.ok(!existsSync(join(workA, 'only-b.txt')));
  assert.ok(!existsSync(join(workB, 'only-a.txt')));
  for (const [worktree, label] of [[workA, 'a'], [workB, 'b']]) {
    git(['add', '-A'], worktree);
    git(['-c', 'user.name=Daxe Test', '-c', 'user.email=test@example.test',
      'commit', '-m', 'deliver ' + label], worktree);
  }
  await Promise.all([bridge.pushRemoteWorktree(workA, a), bridge.pushRemoteWorktree(workB, b)]);
  const headA = git(['--git-dir', remote.bare, 'rev-parse', 'refs/heads/' + a.branch]);
  const headB = git(['--git-dir', remote.bare, 'rev-parse', 'refs/heads/' + b.branch]);
  assert.notEqual(headA, remote.base);
  assert.notEqual(headB, remote.base);
  assert.notEqual(headA, headB);
  assert.equal(git(['--git-dir', remote.bare, 'show', a.branch + ':only-a.txt']), 'from a');
  assert.equal(git(['--git-dir', remote.bare, 'show', b.branch + ':only-b.txt']), 'from b');
  assert.equal(git(['--git-dir', remote.bare, 'rev-parse', 'refs/heads/dev']), remote.base,
    '基线分支不得被交付改动');
});

test('并发守护执行两路 remoteGit 派单：隔离工作树并行运行并各自回推 patrol/*', async t => {
  const dir = makeTempDir(t);
  const mockEntry = writeMockAcp(dir);
  const configDir = join(dir, 'config');
  mkdirSync(configDir, { recursive: true });
  writeFileSync(join(configDir, 'signed-in'), '1');
  const dataDir = join(dir, 'data');
  const workDir = join(dir, 'work');
  const logPath = join(dir, 'acp.log');
  const barrier = join(dir, 'barrier');
  const remote = createGitRemote(dir);
  const gitRoot = join(dir, 'patrol');
  const config = await relayConfig({ configDir, maxConcurrency: 2 });
  const stub = await createRelayStub(t, config);
  const fetchImpl = makeRelayFetch(stub);
  const wb = bridge.createWorkbuddyBridge({
    sampleResources: simulatedHost(),
    config, fetchImpl, logger: { warn() {} }, dataDir, workDir, gitRoot,
    heartbeatMs: 40, pollIntervalMs: 15, authProbeMs: 10000,
    env: {
      ...process.env, DAEX_WORKBUDDY_CLI: mockEntry, MOCK_ACP_LOG: logPath,
      MOCK_ACP_BARRIER: barrier,
    },
  });
  t.after(() => wb.stop());
  // Pre-create the shared clone and both worktrees so slow Git startup does
  // not eat the overlap window; the daemon still runs its own prepare path.
  for (const branch of ['patrol/tan-11231-daemon-a', 'patrol/tan-11231-daemon-b']) {
    await bridge.prepareRemoteWorktree({
      remoteUrl: remote.remoteUrl, base: remote.base, branch,
    }, { root: gitRoot });
  }
  wb.start();
  await waitFor(() => wb.state.authState === 'signed-in' && wb.state.models.length, '登录就绪');

  const messageA = {
    id: 'rout-' + randomUUID(), sessionId: 'session-remote-' + randomUUID().slice(0, 12),
    prompt: 'HOLD COMMIT A',
    remoteGit: { remoteUrl: remote.remoteUrl, base: remote.base, branch: 'patrol/tan-11231-daemon-a' },
  };
  const messageB = {
    id: 'rout-' + randomUUID(), sessionId: 'session-remote-' + randomUUID().slice(0, 12),
    prompt: 'HOLD COMMIT B',
    remoteGit: { remoteUrl: remote.remoteUrl, base: remote.base, branch: 'patrol/tan-11231-daemon-b' },
  };
  stub.messages.push(messageA, messageB);
  const replies = await waitFor(
    () => stub.replies.length >= 2 ? stub.replies.slice(0, 2) : null, '两路并发回复', 35000);
  for (const reply of replies) assert.equal(reply.reply, 'hello world', JSON.stringify(reply));
  assert.ok(stub.polls.some(poll => poll.resources?.slots === 1));
  assert.equal(stub.reports.length, 0);
  assert.ok(stub.chatHeartbeats.some(item => item.id === messageA.id && item.activity === 'tool'));
  assert.ok(stub.chatHeartbeats.some(item => item.id === messageB.id && item.activity === 'tool'));
  const branchA = 'refs/heads/patrol/tan-11231-daemon-a';
  const branchB = 'refs/heads/patrol/tan-11231-daemon-b';
  const headA = git(['--git-dir', remote.bare, 'rev-parse', branchA]);
  const headB = git(['--git-dir', remote.bare, 'rev-parse', branchB]);
  assert.notEqual(headA, remote.base);
  assert.notEqual(headB, remote.base);
  assert.equal(git(['--git-dir', remote.bare, 'show', 'patrol/tan-11231-daemon-a:marker-A.txt']), 'from A');
  assert.equal(git(['--git-dir', remote.bare, 'show', 'patrol/tan-11231-daemon-b:marker-B.txt']), 'from B');
  assert.throws(() => git(['--git-dir', remote.bare, 'show', 'patrol/tan-11231-daemon-a:marker-B.txt'], dir));
  assert.throws(() => git(['--git-dir', remote.bare, 'show', 'patrol/tan-11231-daemon-b:marker-A.txt'], dir));
  assert.equal(git(['--git-dir', remote.bare, 'rev-parse', 'refs/heads/dev']), remote.base);
});

test('CLI 探测/配置目录、SHA-512 完整性校验与 --login 命令行兜底', async t => {
  const dir = makeTempDir(t);
  const fakeEnv = { ...process.env, LOCALAPPDATA: join(dir, 'local') };
  delete fakeEnv.DAEX_WORKBUDDY_CLI;
  delete fakeEnv.DAEX_WORKBUDDY_CONFIG_DIR;
  const legacy = join(fakeEnv.LOCALAPPDATA, 'Daxe', 'bridges', 'workbuddy', 'official-cli',
    'node_modules', '@tencent-ai', 'codebuddy-code', 'bin', 'codebuddy');
  mkdirSync(dirname(legacy), { recursive: true });
  writeFileSync(legacy, '// legacy official cli');
  const found = bridge.resolveWorkbuddyCli({}, fakeEnv);
  assert.equal(found?.entry, legacy);
  assert.equal(found.env.CODEBUDDY_CONFIG_DIR, join(homedir(), '.workbuddy'));
  assert.equal(found.env.WORKBUDDY_CONFIG_DIR, join(homedir(), '.workbuddy'));
  const custom = bridge.resolveWorkbuddyCli({ configDir: join(dir, 'cfg') }, fakeEnv);
  assert.equal(custom?.env.CODEBUDDY_CONFIG_DIR, join(dir, 'cfg'));
  assert.equal(custom?.env.WORKBUDDY_CONFIG_DIR, join(dir, 'cfg'));
  const explicit = join(dir, 'explicit.mjs');
  writeFileSync(explicit, '// explicit');
  assert.equal(bridge.resolveWorkbuddyCli({}, { ...fakeEnv, DAEX_WORKBUDDY_CLI: explicit })?.entry, explicit);

  const payload = Buffer.from('workbuddy-cli-test-payload');
  const digest = createHash('sha512').update(payload).digest('base64');
  const tarballServer = createServer((req, res) => {
    res.writeHead(200, { 'content-length': payload.length });
    res.end(payload);
  });
  await new Promise(resolve => tarballServer.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => tarballServer.close(resolve)));
  const url = `http://127.0.0.1:${tarballServer.address().port}/cli.tgz`;
  const file = join(dir, 'cli.tgz');
  await bridge.downloadVerified(url, file, digest);
  assert.deepEqual(readFileSync(file), payload);
  const badFile = join(dir, 'bad.tgz');
  await assert.rejects(bridge.downloadVerified(url, badFile, 'wrong-digest'), /完整性校验失败/);
  assert.equal(existsSync(badFile), false, '校验失败不得留下半成品文件');

  const mockEntry = writeMockAcp(dir);
  const configDir = join(dir, 'login-config');
  const logPath = join(dir, 'login.log');
  const configPath = join(dir, 'login-config.json');
  writeFileSync(configPath, JSON.stringify({
    cliEntry: mockEntry, configDir, dataDir: join(dir, 'login-data'),
    loginPollMs: 20, loginTimeoutMs: 5000,
  }));
  const result = await new Promise(resolve => {
    const child = spawn(process.execPath, [BRIDGE_PATH, '--login', '--config', configPath], {
      env: { ...process.env, MOCK_ACP_LOG: logPath, DAEX_WORKBUDDY_NO_BROWSER: '1' },
      windowsHide: true,
    });
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8').on('data', chunk => { stdout += chunk; });
    child.stderr.setEncoding('utf8').on('data', chunk => { stderr += chunk; });
    const timer = setTimeout(() => { try { child.kill(); } catch { /* already exited */ } }, 20000);
    child.once('close', code => { clearTimeout(timer); resolve({ code, stdout, stderr }); });
  });
  assert.equal(result.code, 0, result.stderr || result.stdout);
  assert.match(result.stdout, /https:\/\/copilot\.tencent\.com\/login\?state=mock-test/);
  assert.ok(existsSync(join(configDir, 'signed-in')));
});
