import { simulatedHost } from './bridge-load-fixture.mjs';
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import {
  existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync,
} from 'node:fs';
import { rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { createServer as createNetServer } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import * as bridge from './trae-remote-bridge.mjs';
import * as dshBridge from './dsh-remote-bridge.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const BRIDGE_PATH = join(HERE, 'trae-remote-bridge.mjs');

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

const MOCK_TRAE_SOURCE = `
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';

const argv = process.argv.slice(2);
const logPath = process.env.MOCK_ACP_LOG;
const stateFile = process.env.MOCK_TRAE_STATE || '';
const delayMs = Number(process.env.MOCK_ACP_DELAY_MS || 0);
const noConfig = process.env.MOCK_ACP_NO_CONFIG === '1';
function log(entry) { if (logPath) fs.appendFileSync(logPath, JSON.stringify({ pid: process.pid, argv, ...entry }) + '\\n'); }
function send(message) { process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\\n'); }
function signedIn() { try { return Boolean(stateFile) && fs.existsSync(stateFile); } catch { return false; } }

log({ event: 'invoke' });
if (argv.includes('--version')) {
  process.stdout.write('trae-cli version 0.121.3 build mock\\n');
  process.exit(0);
}
if (argv[0] === 'login' && argv[1] === 'status') {
  if (signedIn()) { process.stdout.write('Logged in as mock@trae.test\\n'); process.exit(0); }
  process.stdout.write('Not logged in. Run traecli login.\\n');
  process.exit(1);
}
if (argv[0] === 'login') {
  if (stateFile) { fs.mkdirSync(path.dirname(stateFile), { recursive: true }); fs.writeFileSync(stateFile, '1'); }
  process.stdout.write('Login success\\n');
  process.exit(0);
}
if (!argv.includes('acp')) {
  process.stderr.write('unknown command ' + argv.join(' ') + '\\n');
  process.exit(2);
}

const yolo = argv.includes('--yolo');
const availableModels = [
  { modelId: 'trae-pro', name: 'Trae Pro', description: 'Flagship coding model' },
  { modelId: 'trae-lite', name: 'Trae Lite', description: 'Fast coding model' },
];
let currentModel = 'trae-pro';
let currentEffort = 'medium';
const efforts = ['low', 'medium', 'high'];
let activeId = randomUUID();
let sessionCwd = process.cwd();
function modelsPayload() { return { availableModels, currentModelId: currentModel }; }
function configOptions() {
  return [
    { id: 'model', category: 'model', type: 'select', currentValue: currentModel,
      options: availableModels.map(item => ({ name: item.name, value: item.modelId, description: item.description })) },
    { id: 'thought_level', category: 'thought_level', type: 'select', currentValue: currentEffort,
      options: efforts.map(value => ({ name: value, value })) },
  ];
}
function resultOfSession() {
  return { sessionId: activeId, models: modelsPayload(), ...(noConfig ? {} : { configOptions: configOptions() }) };
}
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
        result = { protocolVersion: 1, agentCapabilities: { loadSession: true, mcpCapabilities: { http: true } } };
        break;
      case 'session/new':
        if (req.params && req.params.cwd) sessionCwd = req.params.cwd;
        result = resultOfSession();
        break;
      case 'session/load':
        if (req.params && req.params.sessionId) activeId = req.params.sessionId;
        if (req.params && req.params.cwd) sessionCwd = req.params.cwd;
        result = resultOfSession();
        break;
      case 'session/set_config_option':
        if (req.params.configId === 'model') currentModel = req.params.value;
        else if (req.params.configId === 'thought_level') currentEffort = req.params.value;
        else throw new Error('unknown config option');
        result = { configOptions: configOptions(), models: modelsPayload() };
        break;
      case 'session/set_model':
        currentModel = req.params.modelId;
        result = { models: modelsPayload() };
        break;
      case 'session/prompt': {
        const prompt = (req.params.prompt || []).filter(part => part.type === 'text').map(part => part.text).join('\\n');
        send({ method: 'session/update', params: { sessionId: activeId, update: { sessionUpdate: 'tool_call', toolCallId: 'tc-1', title: 'mock tool', kind: 'execute', status: 'in_progress' } } });
        if (prompt.includes('NEED_PERMISSION')) {
          const answer = await ask('session/request_permission', { sessionId: activeId, toolCall: { toolCallId: 'tc-1' }, options: [{ optionId: 'deny-1', kind: 'reject_once', name: 'Deny' }, { optionId: 'allow-1', kind: 'allow_once', name: 'Allow once' }] });
          const outcome = answer.result && answer.result.outcome;
          log({ permissionOutcome: outcome, yolo });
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
        }
        if (prompt.includes('COMMIT')) {
          const marker = prompt.includes(' A') ? 'A' : prompt.includes(' B') ? 'B' : 'X';
          fs.writeFileSync(path.join(sessionCwd, 'marker-' + marker + '.txt'), 'from ' + marker + '\\n');
          execFileSync('git', ['add', '-A'], { cwd: sessionCwd });
          execFileSync('git', ['-c', 'user.name=Mock Trae', '-c', 'user.email=mock@example.test', 'commit', '-m', 'mock trae ' + marker], { cwd: sessionCwd });
        }
        send({ method: 'session/update', params: { sessionId: activeId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'hello ' } } } });
        await sleep(delayMs);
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

function writeMockTrae(dir) {
  const entry = join(dir, 'mock-traecli.mjs');
  writeFileSync(entry, MOCK_TRAE_SOURCE);
  return entry;
}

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
    agentId: 'remote-trae',
    cloud: 'https://cloud.daxe.test',
    lan: ['http://192.168.1.50:5181'],
    mcpPort: await freePort(),
    mcpKey: randomBytes(32).toString('base64url'),
    maxConcurrency: 1,
    ...overrides,
  };
}

function makeTempDir(t, prefix = 'daxe-trae-') {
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

function envWithoutPath(source) {
  const env = { ...source };
  for (const key of Object.keys(env)) {
    if (key.toUpperCase() === 'PATH') delete env[key];
  }
  for (const key of ['DAEX_TRAE_CLI', 'TRAECLI_BIN', 'TRAE_CLI_BIN', 'TRAECLI_INSTALL_DIR', 'XDG_BIN_HOME', 'LOCALAPPDATA']) {
    delete env[key];
  }
  return env;
}

test('Relay v4：与 DSH 桥接双向兼容的 AES-256-GCM，LAN 优先且云端回退复用同一密文包', async t => {
  const key = randomBytes(32).toString('base64url');
  const secret = { hello: 'secret', nested: [1, 2, 3] };
  const traeSealed = bridge.seal(key, 'request', secret);
  assert.deepEqual(dshBridge.openPacket(key, 'request', traeSealed), secret);
  const dshSealed = dshBridge.seal(key, 'response', secret);
  assert.deepEqual(bridge.openPacket(key, 'response', dshSealed), secret);
  assert.throws(() => bridge.openPacket(key, 'request', dshSealed));
  assert.notEqual(bridge.seal(key, 'request', secret), traeSealed);

  const stub = await createRelayStub(t, { key, agentId: 'remote-trae', channel: 'a'.repeat(64) });
  const fetchImpl = makeRelayFetch(stub);
  const config = {
    channel: 'a'.repeat(64), key, agentId: 'remote-trae',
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

test('零外部依赖单文件 ESM：仅导入 node: 内置模块，可独立启动 --help', async () => {
  const source = readFileSync(BRIDGE_PATH, 'utf8');
  const specifiers = [...source.matchAll(/\bfrom\s+['"]([^'"]+)['"]/g)].map(match => match[1]);
  assert.ok(specifiers.length >= 8, '应只从 node: 内置模块导入');
  for (const specifier of specifiers) assert.ok(specifier.startsWith('node:'), specifier);
  assert.ok(!/\brequire\s*\(/.test(source));
  // The only dynamic import is the authenticated local update, never a package or URL from the host.
  assert.deepEqual(source.split('\n').filter(line => /\bimport\s*\(/.test(line)).map(line => line.trim()),
    ['const module = await import(bridgeURL(path).href);']);
  const result = await new Promise(resolve => {
    const child = spawn(process.execPath, [BRIDGE_PATH, '--help'], { windowsHide: true });
    let stdout = '';
    child.stdout.setEncoding('utf8').on('data', chunk => { stdout += chunk; });
    child.once('close', code => resolve({ code, stdout }));
  });
  assert.equal(result.code, 0);
  assert.match(result.stdout, /node trae-remote-bridge\.mjs/);
  assert.match(result.stdout, /--login/);
});

test('TRAE CLI 解析、版本与登录判定、acp serve/--yolo 参数构造', async t => {
  const dir = makeTempDir(t);
  const mockEntry = writeMockTrae(dir);
  assert.equal(bridge.HEARTBEAT_MS, 20000);
  assert.equal(bridge.BRIDGE_VERSION, 4);
  assert.deepEqual(bridge.AUTH_STATES, ['missing', 'signed-out', 'signed-in']);

  assert.equal(bridge.parseTraeVersion('trae-cli version 0.121.3 build mock'), '0.121.3');
  assert.equal(bridge.parseTraeVersion('0.120.0\nmore'), '0.120.0');
  assert.equal(bridge.parseTraeVersion(''), null);
  assert.equal(bridge.isTraeLoggedIn('Logged in as mock@trae.test', 0), true);
  assert.equal(bridge.isTraeLoggedIn('Not logged in. Run traecli login.', 0), false);
  assert.equal(bridge.isTraeLoggedIn('Logged in as mock', 1), false);
  assert.equal(bridge.isTraeLoggedIn('', 0), false);
  assert.equal(bridge.isTraeLoggedIn('未登录', 0), false);
  assert.equal(bridge.classifyTraeLogin('Not logged in', 1), 'signed-out');
  assert.equal(bridge.classifyTraeLogin('Logged in as mock', 0), 'signed-in');

  assert.deepEqual(bridge.traeAcpArgs(undefined, undefined), ['acp', 'serve']);
  assert.deepEqual(bridge.traeAcpArgs(['acp', 'serve'], 'danger-full-access'), ['acp', 'serve', '--yolo']);
  assert.deepEqual(bridge.traeAcpArgs(['--profile', 'work'], 'danger-full-access'),
    ['--profile', 'work', 'acp', 'serve', '--yolo']);
  assert.deepEqual(bridge.traeAcpArgs(['acp'], 'danger-full-access'), ['acp', 'serve', '--yolo']);
  assert.deepEqual(bridge.traeAcpArgs(['serve'], 'workspace-write'), ['acp', 'serve']);
  assert.deepEqual(bridge.traeAcpArgs(['acp', 'serve', '--yolo'], 'danger-full-access'),
    ['acp', 'serve', '--yolo']);
  assert.deepEqual(bridge.traeAcpArgs(['acp', 'serve', '--permission-mode', 'ask'], 'danger-full-access'),
    ['acp', 'serve', '--permission-mode', 'ask']);

  // Resolver order: config.cliEntry / TRAECLI_BIN, then PATH, then installer dir.
  const emptyEnv = envWithoutPath({ ...process.env, HOME: join(dir, 'empty-home'), USERPROFILE: join(dir, 'empty-home') });
  assert.equal(bridge.resolveTraeCli({}, emptyEnv), undefined);
  const fromOverride = bridge.resolveTraeCli({}, { ...emptyEnv, TRAECLI_BIN: mockEntry });
  assert.equal(fromOverride?.binary, mockEntry);
  assert.equal(fromOverride?.command, process.execPath);
  assert.equal(fromOverride?.entry, mockEntry);
  const explicit = bridge.resolveTraeCli({ cliEntry: mockEntry }, emptyEnv);
  assert.equal(explicit?.entry, mockEntry);

  const binDir = join(dir, 'bin');
  mkdirSync(binDir, { recursive: true });
  const executableName = process.platform === 'win32' ? 'traecli.cmd' : 'traecli';
  writeFileSync(join(binDir, executableName), '@echo off\r\n');
  const fromPath = bridge.resolveTraeCli({}, { ...emptyEnv, PATH: binDir });
  assert.equal(fromPath?.command, join(binDir, executableName));

  const installDir = join(dir, 'installed');
  mkdirSync(installDir, { recursive: true });
  writeFileSync(join(installDir, executableName), '@echo off\r\n');
  const fromInstall = bridge.resolveTraeCli({}, {
    ...emptyEnv, DAEX_TRAE_CLI: undefined, TRAECLI_INSTALL_DIR: installDir,
  });
  assert.equal(fromInstall?.command, join(installDir, executableName));

  if (process.platform === 'win32') {
    const launch = bridge.buildTraeSpawn('C:\\tools\\traecli.cmd', ['acp', 'serve'], {}, 'win32');
    assert.equal(launch.command, 'cmd.exe');
    assert.deepEqual(launch.args.slice(0, 3), ['/d', '/s', '/c']);
    assert.ok(launch.args[3].includes('traecli.cmd'));
    assert.ok(launch.args[3].includes('"acp"'));
    assert.equal(launch.windowsVerbatimArguments, true);
  }
  const direct = bridge.buildTraeSpawn('traecli', ['acp', 'serve'], {}, 'linux');
  assert.deepEqual(direct, { command: 'traecli', args: ['acp', 'serve'], windowsVerbatimArguments: false });

  // Runtime probe: --version + login status.
  const stateFile = join(dir, 'signed-in');
  const probeCli = bridge.resolveTraeCli({ cliEntry: mockEntry }, { ...process.env, MOCK_TRAE_STATE: stateFile });
  const before = await bridge.probeTraeRuntime(probeCli);
  assert.equal(before.authState, 'signed-out');
  assert.equal(before.version, '0.121.3');
  writeFileSync(stateFile, '1');
  const after = await bridge.probeTraeRuntime(probeCli);
  assert.equal(after.authState, 'signed-in');
  assert.equal(after.version, '0.121.3');
});

test('远程守护：启动探测登录态与 CLI 版本，登录后定时刷新并随心跳上报模型清单', async t => {
  const dir = makeTempDir(t);
  const mockEntry = writeMockTrae(dir);
  const dataDir = join(dir, 'data');
  const workDir = join(dir, 'work');
  const logPath = join(dir, 'acp.log');
  const stateFile = join(dir, 'signed-in');
  const config = await relayConfig();
  const stub = await createRelayStub(t, config);
  const fetchImpl = makeRelayFetch(stub);
  const trae = bridge.createTraeBridge({
    sampleResources: simulatedHost(),
    config, fetchImpl, logger: { warn() {} }, dataDir, workDir,
    heartbeatMs: 50, pollIntervalMs: 15, authProbeMs: 60, modelProbeMs: 600000,
    presenceHeartbeatMs: 50,
    env: {
      ...process.env, MOCK_ACP_LOG: logPath, MOCK_TRAE_STATE: stateFile,
    },
  });
  config.cliEntry = mockEntry;
  t.after(() => trae.stop());
  trae.start();

  const initial = await waitFor(
    () => stub.heartbeats.find(item => item.authState === 'signed-out' && item.bridge === 'trae'),
    '初始 signed-out 心跳');
  assert.equal(initial.bridgeVersion, 4);
  assert.equal(initial.platform, 'trae');
  assert.equal(trae.state.authState, 'signed-out');
  const versionBeat = await waitFor(
    () => stub.heartbeats.find(item => item.authState === 'signed-out' && item.version === '0.121.3'),
    'CLI 版本心跳');
  assert.equal(versionBeat.version, '0.121.3');
  assert.ok(!stub.heartbeats.some(item => Array.isArray(item.models) && item.models.length),
    '未登录时不得上报模型');

  // Simulate `traecli login` landing its credential on the remote host.
  writeFileSync(stateFile, '1');
  const signedBeat = await waitFor(
    () => stub.heartbeats.find(item => item.authState === 'signed-in'), 'signed-in 心跳');
  assert.equal(signedBeat.version, '0.121.3');
  const modelsBeat = await waitFor(
    () => stub.heartbeats.find(item => Array.isArray(item.models) && item.models.length), 'models 心跳');
  assert.deepEqual(modelsBeat.models.map(item => item.id), ['trae-pro', 'trae-lite']);
  assert.equal(modelsBeat.models[0].label, 'Trae Pro');
  assert.equal(modelsBeat.models[0].description, 'Flagship coding model');
  assert.equal(modelsBeat.currentModel, 'trae-pro');
  assert.deepEqual(modelsBeat.models[0].efforts.map(item => item.id), ['low', 'medium', 'high']);
  assert.equal(trae.state.authState, 'signed-in');
  assert.equal(trae.state.version, '0.121.3');

  const polled = await waitFor(
    () => stub.polls.find(item => item.bridge === 'trae' && item.platform === 'trae' &&
      item.authState === 'signed-in' && Array.isArray(item.models) && item.models.length),
    'poll 携带模型与登录态');
  assert.equal(polled.maxMessages >= 1, true);
  assert.equal(polled.acceptsImages, true);
  assert.equal(polled.version, '0.121.3');

  // Everything sensitive (models, login state) stays inside the AES-GCM envelope.
  for (const raw of stub.wireBodies) {
    assert.ok(!raw.includes(config.key));
    assert.ok(!raw.includes('trae-pro'));
  }
  const entries = readLog(logPath);
  assert.ok(entries.some(item => item.argv.includes('--version')));
  assert.ok(entries.some(item => item.argv[0] === 'login' && item.argv[1] === 'status'));
  assert.ok(entries.some(item => item.method === 'session/new'), '模型探测应创建 ACP 会话');
  assert.ok(!entries.some(item => item.method === 'session/prompt'),
    '模型探测不得发送 prompt');
});

test('远程守护：找不到 traecli 时上报 authState=missing 且不创建 ACP 会话', async t => {
  const dir = makeTempDir(t);
  const config = await relayConfig();
  const stub = await createRelayStub(t, config);
  const fetchImpl = makeRelayFetch(stub);
  const trae = bridge.createTraeBridge({
    sampleResources: simulatedHost(),
    config, fetchImpl, logger: { warn() {} },
    dataDir: join(dir, 'data'), workDir: join(dir, 'work'),
    heartbeatMs: 50, pollIntervalMs: 15, authProbeMs: 10000, presenceHeartbeatMs: 50,
    env: envWithoutPath({
      ...process.env, HOME: join(dir, 'empty-home'), USERPROFILE: join(dir, 'empty-home'),
    }),
  });
  t.after(() => trae.stop());
  trae.start();
  const beat = await waitFor(
    () => stub.heartbeats.find(item => item.authState === 'missing' &&
      typeof item.authError === 'string' && item.bridge === 'trae'),
    'missing 心跳与安装引导');
  assert.match(beat.authError, /traecli/);
  assert.equal(trae.state.authState, 'missing');
  assert.deepEqual(trae.state.models, []);
  assert.ok(stub.polls.some(item => item.bridge === 'trae' && item.authState === 'missing'));
});

test('ACP 会话：流式文本/tool_call 转发、心跳保活、绑定、回复与 session/load 续接注入 loopback MCP', async t => {
  const dir = makeTempDir(t);
  const mockEntry = writeMockTrae(dir);
  const dataDir = join(dir, 'data');
  const workDir = join(dir, 'work');
  const logPath = join(dir, 'acp.log');
  const stateFile = join(dir, 'signed-in');
  writeFileSync(stateFile, '1');
  const config = await relayConfig();
  config.cliEntry = mockEntry;
  const stub = await createRelayStub(t, config);
  const fetchImpl = makeRelayFetch(stub);
  const trae = bridge.createTraeBridge({
    sampleResources: simulatedHost(),
    config, fetchImpl, logger: { warn() {} }, dataDir, workDir,
    heartbeatMs: 40, pollIntervalMs: 15, authProbeMs: 10000, presenceHeartbeatMs: 500,
    env: {
      ...process.env, MOCK_ACP_LOG: logPath, MOCK_TRAE_STATE: stateFile,
      MOCK_ACP_DELAY_MS: '160',
    },
  });
  t.after(() => trae.stop());
  trae.start();
  await waitFor(() => trae.state.authState === 'signed-in' && trae.state.models.length, '登录就绪与模型列表');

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
  const beats = stub.chatHeartbeats.filter(item => item.id === first.id);
  assert.ok(beats.length > 0);
  assert.ok(beats.every(item => item.activity === 'tool'));
  assert.ok(beats.some(item => item.toolCall?.toolCallId === 'tc-1'),
    'tool_call 事件应随 chat/heartbeat 转发');
  assert.ok(beats.some(item => typeof item.text === 'string' && item.text.includes('hello')),
    '流式文本应随心跳转发');

  const entries = readLog(logPath);
  const newEntry = entries.find(item => item.method === 'session/new' && item.params.cwd === workDir);
  assert.ok(newEntry, '应在工作目录创建 ACP 会话');
  assert.equal(newEntry.params.mcpServers[0].type, 'http');
  assert.equal(newEntry.params.mcpServers[0].name, 'daxe');
  assert.equal(newEntry.params.mcpServers[0].url, `http://127.0.0.1:${config.mcpPort}/mcp`);
  assert.equal(newEntry.params.mcpServers[0].headers[0].value, 'Bearer ' + config.mcpKey);
  assert.ok(entries.filter(item => item.method === 'initialize')
    .every(item => item.argv.includes('acp') && item.argv.includes('serve')));
  assert.ok(!entries.some(item => item.argv.includes('--yolo')),
    '非自动会话不得默认带 --yolo');
  assert.ok(stub.polls.some(item => item.bridge === 'trae' && item.authState === 'signed-in' &&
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

test('权限策略：仅自动轮巡 + danger-full-access 传 --yolo 并放行 allow_once，非自动会话取消拦截', async t => {
  assert.equal(bridge.shouldAutoAllow({ auto: true, permission: 'danger-full-access' }), true);
  assert.equal(bridge.shouldAutoAllow({ auto: true, permission: 'workspace-write' }), false);
  assert.equal(bridge.shouldAutoAllow({ auto: false, permission: 'danger-full-access' }), false);
  assert.equal(bridge.shouldAutoAllow({ auto: undefined, permission: 'danger-full-access' }), false);
  assert.equal(bridge.shouldAutoAllow({
    auto: true, permission: 'danger-full-access', autoDecisions: false,
  }), false);

  const dir = makeTempDir(t);
  const mockEntry = writeMockTrae(dir);
  const dataDir = join(dir, 'data');
  const workDir = join(dir, 'work');
  const logPath = join(dir, 'acp.log');
  const stateFile = join(dir, 'signed-in');
  writeFileSync(stateFile, '1');
  const config = await relayConfig();
  config.cliEntry = mockEntry;
  const stub = await createRelayStub(t, config);
  const fetchImpl = makeRelayFetch(stub);
  const trae = bridge.createTraeBridge({
    sampleResources: simulatedHost(),
    config, fetchImpl, logger: { warn() {} }, dataDir, workDir,
    heartbeatMs: 40, pollIntervalMs: 15, authProbeMs: 10000, presenceHeartbeatMs: 500,
    env: { ...process.env, MOCK_ACP_LOG: logPath, MOCK_TRAE_STATE: stateFile },
  });
  t.after(() => trae.stop());
  trae.start();
  await waitFor(() => trae.state.authState === 'signed-in' && trae.state.models.length, '登录就绪');

  const task = {
    runId: 'run-' + randomUUID(),
    permission: 'danger-full-access',
    issue: { promptText: 'NEED_PERMISSION', goal: 'NEED_PERMISSION' },
  };
  stub.tasks.push(task);
  const report = await waitFor(() => stub.reports.find(item => item.runId === task.runId), '任务回执', 15000);
  assert.equal(report.outcome, 'succeeded', JSON.stringify(report));
  assert.equal(report.summary, 'allowed:allow-1');
  const entries = readLog(logPath);
  assert.ok(entries.some(item => item.method === 'initialize' && item.argv.includes('--yolo')),
    '轮巡自动派单应以 --yolo 启动 traecli acp serve');
  assert.ok(entries.some(item => item.permissionOutcome?.outcome === 'selected' &&
    item.permissionOutcome?.optionId === 'allow-1'));
  assert.ok(stub.taskHeartbeats.some(item => item.runId === task.runId && item.activity === 'tool'));

  // Non-automatic session: no --yolo, permission request cancelled, turn fails.
  const cli = bridge.resolveTraeCli({ cliEntry: mockEntry }, {
    ...process.env, MOCK_ACP_LOG: logPath, MOCK_TRAE_STATE: stateFile,
  });
  writeFileSync(logPath, '');
  await assert.rejects(bridge.runAcpTurn(cli, { prompt: 'NEED_PERMISSION', timeoutMs: 15000 }, {
    permission: 'danger-full-access', autoApprove: false,
  }), /需要在客户端确认此授权/);
  const denied = readLog(logPath);
  assert.ok(denied.some(item => item.permissionOutcome?.outcome === 'cancelled'));
  assert.ok(!denied.some(item => item.argv.includes('--yolo')),
    '非自动会话不得通过 --yolo 绕过确认');
});

test('模型切换：优先 session/set_config_option，缺少 configOptions 时回退 session/set_model 与 thought_level', async t => {
  const dir = makeTempDir(t);
  const mockEntry = writeMockTrae(dir);
  const logPath = join(dir, 'acp.log');
  const baseEnv = { ...process.env, MOCK_ACP_LOG: logPath };
  const cwd = join(dir, 'work');
  mkdirSync(cwd, { recursive: true });

  // English error checks are avoided: assertions rely on the model switch calls.
  const noConfigCli = bridge.resolveTraeCli({ cliEntry: mockEntry }, {
    ...baseEnv, MOCK_ACP_NO_CONFIG: '1',
  });
  const viaSetModel = await bridge.runAcpTurn(noConfigCli, {
    prompt: 'switch model', model: 'trae-lite', timeoutMs: 15000,
  }, { permission: 'workspace-write' });
  assert.equal(viaSetModel.settings?.currentModel, 'trae-lite');
  let entries = readLog(logPath);
  const setModel = entries.find(item => item.method === 'session/set_model');
  assert.ok(setModel, '无 configOptions 时应使用 session/set_model');
  assert.equal(setModel.params.modelId, 'trae-lite');
  assert.equal(setModel.params.sessionId, viaSetModel.sessionId);
  assert.equal(viaSetModel.settings?.models?.some(item => item.id === 'trae-pro'), true);

  writeFileSync(logPath, '');
  const configCli = bridge.resolveTraeCli({ cliEntry: mockEntry }, baseEnv);
  const viaConfig = await bridge.runAcpTurn(configCli, {
    prompt: 'switch model and effort', model: 'trae-lite', effort: 'high', timeoutMs: 15000,
  }, { permission: 'workspace-write' });
  entries = readLog(logPath);
  assert.ok(entries.some(item => item.method === 'session/set_config_option' &&
    item.params.configId === 'model' && item.params.value === 'trae-lite'));
  assert.ok(entries.some(item => item.method === 'session/set_config_option' &&
    item.params.configId === 'thought_level' && item.params.value === 'high'));
  assert.ok(!entries.some(item => item.method === 'session/set_model'));
  assert.equal(viaConfig.settings?.currentModel, 'trae-lite');
  assert.equal(viaConfig.settings?.currentEffort, 'high');
});

test('remoteGit：按基线检出隔离工作树，独立提交并推送 patrol/* 交付分支', async t => {
  const dir = makeTempDir(t);
  const remote = createGitRemote(dir);
  const root = join(dir, 'patrol');
  const a = { remoteUrl: remote.remoteUrl, base: remote.base, branch: 'patrol/tan-11243-a' };
  const b = { remoteUrl: remote.remoteUrl, base: remote.base, branch: 'patrol/tan-11243-b' };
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
  const mockEntry = writeMockTrae(dir);
  const dataDir = join(dir, 'data');
  const workDir = join(dir, 'work');
  const logPath = join(dir, 'acp.log');
  const stateFile = join(dir, 'signed-in');
  writeFileSync(stateFile, '1');
  const barrier = join(dir, 'barrier');
  const remote = createGitRemote(dir);
  const gitRoot = join(dir, 'patrol');
  const config = await relayConfig({ maxConcurrency: 2 });
  config.cliEntry = mockEntry;
  const stub = await createRelayStub(t, config);
  const fetchImpl = makeRelayFetch(stub);
  const trae = bridge.createTraeBridge({
    sampleResources: simulatedHost(),
    config, fetchImpl, logger: { warn() {} }, dataDir, workDir, gitRoot,
    heartbeatMs: 40, pollIntervalMs: 15, authProbeMs: 10000, presenceHeartbeatMs: 500,
    env: {
      ...process.env, MOCK_ACP_LOG: logPath, MOCK_TRAE_STATE: stateFile,
      MOCK_ACP_BARRIER: barrier,
    },
  });
  t.after(() => trae.stop());
  // Pre-create the shared clone and both worktrees so slow Git startup does
  // not eat the overlap window; the daemon still runs its own prepare path.
  for (const branch of ['patrol/tan-11243-daemon-a', 'patrol/tan-11243-daemon-b']) {
    await bridge.prepareRemoteWorktree({
      remoteUrl: remote.remoteUrl, base: remote.base, branch,
    }, { root: gitRoot });
  }
  trae.start();
  await waitFor(() => trae.state.authState === 'signed-in' && trae.state.models.length, '登录就绪');

  const messageA = {
    id: 'rout-' + randomUUID(), sessionId: 'session-remote-' + randomUUID().slice(0, 12),
    prompt: 'HOLD COMMIT A',
    remoteGit: { remoteUrl: remote.remoteUrl, base: remote.base, branch: 'patrol/tan-11243-daemon-a' },
  };
  const messageB = {
    id: 'rout-' + randomUUID(), sessionId: 'session-remote-' + randomUUID().slice(0, 12),
    prompt: 'HOLD COMMIT B',
    remoteGit: { remoteUrl: remote.remoteUrl, base: remote.base, branch: 'patrol/tan-11243-daemon-b' },
  };
  stub.messages.push(messageA, messageB);
  const replies = await waitFor(
    () => stub.replies.length >= 2 ? stub.replies.slice(0, 2) : null, '两路并发回复', 35000);
  for (const reply of replies) assert.equal(reply.reply, 'hello world', JSON.stringify(reply));
  assert.ok(stub.polls.some(poll => poll.resources?.slots === 1));
  assert.equal(stub.reports.length, 0);
  assert.ok(stub.chatHeartbeats.some(item => item.id === messageA.id && item.activity === 'tool'));
  assert.ok(stub.chatHeartbeats.some(item => item.id === messageB.id && item.activity === 'tool'));
  const branchA = 'refs/heads/patrol/tan-11243-daemon-a';
  const branchB = 'refs/heads/patrol/tan-11243-daemon-b';
  const headA = git(['--git-dir', remote.bare, 'rev-parse', branchA]);
  const headB = git(['--git-dir', remote.bare, 'rev-parse', branchB]);
  assert.notEqual(headA, remote.base);
  assert.notEqual(headB, remote.base);
  assert.equal(git(['--git-dir', remote.bare, 'show', 'patrol/tan-11243-daemon-a:marker-A.txt']), 'from A');
  assert.equal(git(['--git-dir', remote.bare, 'show', 'patrol/tan-11243-daemon-b:marker-B.txt']), 'from B');
  assert.throws(() => git(['--git-dir', remote.bare, 'show', 'patrol/tan-11243-daemon-a:marker-B.txt'], dir));
  assert.throws(() => git(['--git-dir', remote.bare, 'show', 'patrol/tan-11243-daemon-b:marker-A.txt'], dir));
  assert.equal(git(['--git-dir', remote.bare, 'rev-parse', 'refs/heads/dev']), remote.base);
});

test('--login 命令行兜底：运行 traecli login 并在 login status 确认后返回 0', async t => {
  const dir = makeTempDir(t);
  const mockEntry = writeMockTrae(dir);
  const logPath = join(dir, 'login.log');
  const stateFile = join(dir, 'login-state');
  const configPath = join(dir, 'login-config.json');
  writeFileSync(configPath, JSON.stringify({
    cliEntry: mockEntry, workDir: join(dir, 'login-work'),
    loginTimeoutMs: 5000,
  }));
  const result = await new Promise(resolve => {
    const child = spawn(process.execPath, [BRIDGE_PATH, '--login', '--config', configPath], {
      env: { ...process.env, MOCK_ACP_LOG: logPath, MOCK_TRAE_STATE: stateFile },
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
  assert.match(result.stdout, /Login success/);
  assert.match(result.stdout, /Trae CLI 已登录/);
  assert.ok(existsSync(stateFile));
  const entries = readLog(logPath);
  assert.ok(entries.some(item => item.argv[0] === 'login'));
});
