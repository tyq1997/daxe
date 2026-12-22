import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import test from 'node:test';
import { buildApp } from '../../app.ts';
import { closeDatabase, openDatabase } from '../../db/client.ts';
import { migrateDatabase } from '../../db/migrate.ts';
import { IssueService } from '../issues/service.ts';
import { fixtureMetrics } from '../automation-patrol/capacity-fixture.test-support.ts';
import { Settings } from '../automation-patrol/contracts.ts';
import { PatrolExecution } from '../automation-patrol/execution.ts';
import { PatrolService } from '../automation-patrol/service.ts';
import { RemoteWorkerChat } from './remote-chat.ts';
import type { AgentRecord } from './native-sessions.ts';
import { ACTIVITY_HEARTBEAT_MS as AGY_HEARTBEAT_MS } from './antigravity-remote-bridge.mjs';
import { HEARTBEAT_INTERVAL_MS as CODEX_HEARTBEAT_MS, openPacket } from './codex-remote-bridge.mjs';
import { simulatedHost } from './bridge-load-fixture.mjs';

const dashboard = { 'x-daex-token': 'test-dashboard-token' };
const sha256 = (value: string | Buffer) => createHash('sha256').update(value).digest('hex');
const delay = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

type RelayFrame = { path: string; body: Record<string, unknown>; at: number };

const MOCK_CODEX = String.raw`
import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { join } from 'node:path';
const args = process.argv.slice(2);
let stdin = '';
function log(extra) {
  const path = process.env.MOCK_LOG || '';
  if (!path) return;
  appendFileSync(path, JSON.stringify({
    args, cwd: process.cwd(), codexHome: process.env.CODEX_HOME || null, stdin,
    ...(extra || {}),
  }) + '\n');
}
function auth() {
  try {
    return JSON.parse(readFileSync(join(process.env.CODEX_HOME || '', 'auth.json'), 'utf8'));
  } catch { return null; }
}
function signedIn() {
  const value = auth();
  return Boolean(value && (value.OPENAI_API_KEY ||
    (value.tokens && (value.tokens.access_token || value.tokens.refresh_token))));
}
function sleep(ms) { return new Promise(resolve => setTimeout(resolve, ms)); }
async function main() {
  if (args[0] === '--version') { log(); console.log('codex-cli 0.173.0'); return; }
  if (args[0] === 'login' && args[1] === 'status') {
    log();
    if (signedIn()) { console.log('Logged in using ChatGPT'); return; }
    console.log('Not logged in');
    process.exitCode = 1;
    return;
  }
  if (args[0] === 'login' && args[1] === '--device-auth') {
    log();
    console.log('Follow these steps to sign in with ChatGPT using device code authorization:');
    console.log('Open this link: ' + (process.env.MOCK_LOGIN_URL || 'https://auth.openai.com/codex/device'));
    console.log('Enter this code: ' + (process.env.MOCK_LOGIN_CODE || 'ABCD-1234'));
    await sleep(Number(process.env.MOCK_LOGIN_DELAY_MS || 0));
    if (process.env.MOCK_LOGIN_WRITES_AUTH === '0') { process.exitCode = 1; return; }
    mkdirSync(process.env.CODEX_HOME, { recursive: true });
    writeFileSync(join(process.env.CODEX_HOME, 'auth.json'), JSON.stringify({
      auth_mode: 'chatgpt',
      tokens: {
        access_token: 'mock-access-token-e2e-secret-1234567890',
        refresh_token: 'mock-refresh-token-e2e-secret-0987654321',
      },
    }));
    console.log('Successfully logged in');
    return;
  }
  if (args[0] === 'exec') {
    stdin = readFileSync(0, 'utf8');
    log();
    if (stdin.includes('LEAK_ERROR')) {
      console.log(JSON.stringify({ type: 'turn.failed', message: 'fatal: ' + (process.env.MOCK_LEAK || '') }));
      process.exitCode = 1;
      return;
    }
    const resumeAt = args.indexOf('resume');
    const threadId = resumeAt >= 0 ? args.at(-2) : '11111111-1111-4111-8111-111111111111';
    const emit = value => console.log(JSON.stringify(value));
    emit({ type: 'thread.started', thread_id: threadId });
    emit({ type: 'turn.started' });
    await sleep(Number(process.env.MOCK_SLEEP_MS || 0));
    if (process.env.MOCK_GIT_COMMIT === '1' && resumeAt < 0) {
      writeFileSync(join(process.cwd(), 'delivered.txt'), 'delivered by mock codex\n');
      execFileSync('git', ['add', '-A'], { cwd: process.cwd(), stdio: 'ignore' });
      execFileSync('git', ['commit', '-m', 'mock codex delivery', '--no-gpg-sign'], { cwd: process.cwd(), stdio: 'ignore' });
    }
    const firstLine = stdin.trim().split(/\r?\n/)[0].slice(0, 120);
    emit({ type: 'item.completed', item: { id: 'msg-1', type: 'agent_message', text: 'completed: ' + firstLine } });
    emit({ type: 'turn.completed', usage: { input_tokens: 12, output_tokens: 34 } });
    process.exit(0);
    return;
  }
  log();
  console.error('unexpected mock args: ' + args.join(' '));
  process.exitCode = 2;
}
void main();
`;

const MOCK_AGY = String.raw`
import { appendFileSync, existsSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
const args = process.argv.slice(2);
function append(value) {
  const path = process.env.MOCK_AGY_LOG || '';
  if (path) appendFileSync(path, JSON.stringify(value) + '\n');
}
function authed() {
  const marker = process.env.MOCK_AGY_AUTH_FILE || '';
  return !marker || existsSync(marker);
}
if (args.includes('--version')) { process.stdout.write('1.5.27\n'); process.exit(0); }
if (args[0] === 'models') {
  if (!authed()) { process.stderr.write('Error: HTTP 401 Unauthorized: not logged in\n'); process.exit(1); }
  process.stdout.write('model-a\tModel A\nmodel-b\tModel B\n');
  process.exit(0);
}
if (args[0] === 'login') {
  if (process.env.MOCK_AGY_LOGIN_MODE === 'evil') {
    process.stdout.write('Visit https://accounts.google.com.evil.example/o/oauth2/auth?token=leak-me\n');
  } else {
    process.stderr.write('Authentication required. Please visit the URL to log in: https://accounts.google.com/o/oauth2/auth?client_id=daxe&state=e2e\n');
  }
  process.exit(0);
}
let raw = '';
process.stdin.on('data', chunk => { raw += chunk; });
process.stdin.on('end', () => {
  const prompt = JSON.parse(raw.trim().split('\n')[0]).message.content;
  const conversationIndex = args.indexOf('--conversation');
  const conversationArg = conversationIndex >= 0 ? args[conversationIndex + 1] : null;
  const conversation = conversationArg || '11111111-1111-4111-8111-111111111111';
  const out = value => process.stdout.write(JSON.stringify(value) + '\n');
  const run = () => {
    if (prompt.includes('LEAK_ERROR')) {
      append({ argv: args, stdin: raw, cwd: process.cwd(), resultStatus: 'ERROR', exitCode: 0 });
      out({ event: 'result', result: { conversation_id: conversation, status: 'ERROR', error: 'fatal: ' + (process.env.MOCK_AGY_LEAK || '') } });
      return;
    }
    if (prompt.includes('SOFT_REFUSE')) {
      out({ event: 'init', conversation_id: conversation });
      append({ argv: args, stdin: raw, cwd: process.cwd(), resultStatus: 'ERROR', exitCode: 0 });
      out({ event: 'result', result: { conversation_id: conversation, status: 'ERROR', error: 'tool call rejected: approval required' } });
      return;
    }
    if (prompt.includes('GIT_DELIVERY') || process.env.MOCK_AGY_ALWAYS_COMMIT === '1') {
      writeFileSync('delivered.txt', 'delivered by mock agy\n');
      spawnSync('git', ['add', '-A'], { cwd: process.cwd(), stdio: 'ignore' });
      spawnSync('git', ['-c', 'user.name=Daxe Test', '-c', 'user.email=daxe@example.test', 'commit', '-m', 'mock agy delivery', '--no-gpg-sign'], { cwd: process.cwd(), stdio: 'ignore' });
    }
    out({ event: 'init', conversation_id: conversation });
    out({ event: 'step_update', step_update: { step_index: 1, step_type: 'agent_response', text_delta: 'OK ' } });
    out({ event: 'step_update', step_update: { step_index: 2, step_type: 'agent_response', text_delta: 'done' } });
    append({ argv: args, stdin: raw, cwd: process.cwd(), resultStatus: 'SUCCESS', exitCode: 0 });
    out({ event: 'result', result: { conversation_id: conversation, status: 'SUCCESS', response: 'OK done' } });
  };
  const wait = Number(process.env.MOCK_AGY_SLEEP_MS || 0);
  if (wait > 0) setTimeout(run, wait); else run();
});
`;

function seedTeam(db: ReturnType<typeof openDatabase>): void {
  db.sqlite.exec(
    "INSERT INTO teams (id, name, key) VALUES ('team', 'Daxe', 'DCL');" +
    "INSERT INTO memberships(team_id,user_id,role,created_at,updated_at) VALUES('team','local-user','owner',datetime('now'),datetime('now'))",
  );
}

async function harness(t: test.TestContext, prefix: string) {
  const dir = mkdtempSync(join(tmpdir(), prefix));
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
  const post = (route: string, payload: object = {}, headers: Record<string, string> = dashboard) =>
    app.inject({ method: 'POST', url: route, headers, payload });
  const get = (route: string, headers: Record<string, string> = dashboard) =>
    app.inject({ method: 'GET', url: route, headers });
  const close = async () => {
    await app.close();
    closeDatabase(db);
    // Give Windows subprocess handles time to close without blocking the event loop.
    await rm(dir, { recursive: true, force: true, maxRetries: 30, retryDelay: 100 });
  };
  return { dir, db, app, post, get, close };
}

async function waitFor<T>(read: () => T | undefined | Promise<T | undefined>, label: string, timeoutMs = 12_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = await read();
    if (value) return value;
    await delay(25);
  }
  throw new Error('timeout waiting for ' + label);
}

function relayFetch(app: Awaited<ReturnType<typeof buildApp>>, key: string, frames: RelayFrame[], expectedAgent: string) {
  return (async (url: string | URL | Request, init?: RequestInit) => {
    const target = new URL(typeof url === 'string' ? url : url instanceof URL ? url.href : url.url);
    const headers = (init?.headers ?? {}) as Record<string, string>;
    const body = typeof init?.body === 'string' ? init.body : undefined;
    if (body) {
      try {
        const payload = JSON.parse(body) as { packet?: string };
        if (!payload.packet) throw new Error('missing packet');
        const frame = openPacket(key, 'request', payload.packet) as { path?: string; agentId?: string; body?: Record<string, unknown> };
        if (frame.path) {
          assert.equal(frame.agentId, expectedAgent);
          frames.push({ path: frame.path, body: frame.body ?? {}, at: Date.now() });
        }
      } catch { /* not a relay request; let the inject endpoint validate it */ }
    }
    const response = await app.inject({
      method: (init?.method ?? 'POST') as 'POST',
      url: target.pathname + target.search,
      headers,
      ...(body ? { payload: body } : {}),
    });
    return {
      ok: response.statusCode >= 200 && response.statusCode < 300,
      status: response.statusCode,
      text: async () => response.body,
    } as unknown as Response;
  }) as typeof fetch;
}

async function relayAgent(
  h: Awaited<ReturnType<typeof harness>>,
  id: string,
  platform: 'codex' | 'antigravity',
) {
  const created = await h.post('/api/agents', {
    id, name: `远程 ${platform}`, teamId: 'team',
    adapterType: 'external', scope: 'remote', autoProcessMode: 'assigned',
  });
  assert.equal(created.statusCode, 201, created.body);
  const key = await h.post(`/api/agents/${id}/worker-key`, { relay: true, platform });
  assert.equal(key.statusCode, 200, key.body);
  const issued = key.json();
  assert.equal(issued.platform, platform);
  assert.equal(issued.relay.platform, platform);
  return {
    relay: issued.relay as { channel: string; key: string; mcpKey: string; lan: string[]; cloud: string | null },
    bridgeFile: issued.bridgeFile as string,
    bridgeSha256: issued.bridgeSha256 as string,
  };
}

async function downloadBridge(
  h: Awaited<ReturnType<typeof harness>>,
  relay: { channel: string },
  bridgeFile: string,
  expectedSha: string,
  packet: string,
  dir: string,
) {
  const response = await h.app.inject({
    method: 'POST', url: '/api/agent-worker/relay/direct',
    payload: { channel: relay.channel, packet },
  });
  assert.equal(response.statusCode, 200, response.body.slice(0, 120));
  assert.equal(sha256(response.rawPayload), expectedSha);
  assert.equal(sha256(readFileSync(new URL('./' + bridgeFile, import.meta.url))), expectedSha);
  const target = join(dir, String(randomUUID().slice(0, 8)) + '-' + bridgeFile);
  writeFileSync(target, response.rawPayload);
  return { path: target, module: await import(pathToFileURL(target).href) };
}

function makeCodexCli(dir: string) {
  const mockPath = join(dir, 'mock-codex.mjs');
  writeFileSync(mockPath, MOCK_CODEX);
  if (process.platform === 'win32') {
    const launcher = join(dir, 'mock-codex.cmd');
    writeFileSync(launcher, `@echo off\r\n"${process.execPath}" "%~dp0mock-codex.mjs" %*\r\n`);
    return launcher;
  }
  const launcher = join(dir, 'mock-codex');
  writeFileSync(launcher, `#!/bin/sh\nexec "${process.execPath}" "${mockPath}" "$@"\n`);
  chmodSync(launcher, 0o755);
  return launcher;
}

function readInvocations(path: string) {
  return readFileSync(path, 'utf8').split(/\r?\n/).filter(Boolean).map((line) => JSON.parse(line) as {
    args: string[]; cwd: string; stdin: string; codexHome: string | null;
  });
}

function git(cwd: string, ...args: string[]) {
  return execFileSync('git', args, {
    cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 'Daxe Test', GIT_AUTHOR_EMAIL: 'daxe@example.test',
      GIT_COMMITTER_NAME: 'Daxe Test', GIT_COMMITTER_EMAIL: 'daxe@example.test',
    },
  }).trim();
}

function gitFixture(dir: string) {
  const origin = join(dir, 'origin.git');
  const seed = join(dir, 'seed');
  mkdirSync(origin); mkdirSync(seed);
  git(dir, 'init', '--bare', origin);
  git(origin, 'symbolic-ref', 'HEAD', 'refs/heads/dev');
  git(dir, 'init', '--initial-branch=dev', seed);
  git(seed, 'config', 'user.name', 'Daxe Test');
  git(seed, 'config', 'user.email', 'daxe@example.test');
  writeFileSync(join(seed, 'README.md'), 'seed\n');
  git(seed, 'add', '-A');
  git(seed, 'commit', '-m', 'seed');
  git(seed, 'remote', 'add', 'origin', origin);
  git(seed, 'push', 'origin', 'dev');
  return { origin, seed, base: git(seed, 'rev-parse', 'HEAD'), remoteUrl: origin.replaceAll('\\', '/') };
}

function assertNoSecrets(text: string, secrets: string[], label: string) {
  for (const secret of secrets) {
    assert.equal(text.includes(secret), false, `${label} leaked a credential (${secret.length} chars)`);
  }
}

test('TAN-11239 远程 Codex 全链路：签发→下载校验→设备码登录→模型同步→remoteGit 隔离交付与续接', { timeout: 60_000 }, async (t) => {
  const h = await harness(t, 'daxe-codex-e2e-');
  const id = 'codex-e2e';
  const issued = await relayAgent(h, id, 'codex');
  const downloaded = await downloadBridge(h, issued.relay, issued.bridgeFile, issued.bridgeSha256, 'bridge-codex', h.dir);
  const module = downloaded.module as typeof import('./codex-remote-bridge.mjs');

  const codexHome = join(h.dir, 'codex-home');
  const workspace = join(h.dir, 'workspace');
  const root = join(h.dir, 'codex-root');
  mkdirSync(codexHome); mkdirSync(workspace); mkdirSync(root);
  const logPath = join(h.dir, 'codex-invocations.jsonl');
  writeFileSync(logPath, '');
  const launcher = makeCodexCli(h.dir);
  const frames: RelayFrame[] = [];
  const warnings: string[] = [];
  const secrets: string[] = [issued.relay.key, issued.relay.mcpKey];
  const codexEnv: Record<string, string | undefined> = {
    MOCK_LOG: logPath, MOCK_LOGIN_DELAY_MS: '600', MOCK_LOGIN_CODE: 'ABCD-1234',
    MOCK_SLEEP_MS: '150', MOCK_GIT_COMMIT: '1', OPENAI_API_KEY: '',
    MOCK_THREAD_ID: '11111111-1111-4111-8111-111111111111',
    GIT_AUTHOR_NAME: 'Daxe Test', GIT_AUTHOR_EMAIL: 'daxe@example.test',
    GIT_COMMITTER_NAME: 'Daxe Test', GIT_COMMITTER_EMAIL: 'daxe@example.test',
  };
  const config = {
    agentId: id, channel: issued.relay.channel, key: issued.relay.key, mcpKey: issued.relay.mcpKey,
    cloud: null, lan: ['http://192.168.77.7:5181'],
    codexHome, codexBin: launcher, cwd: workspace, worktreeRoot: root, maxConcurrency: 1,
    models: [{ id: 'gpt-5-codex', label: 'GPT-5 Codex' }, { id: 'gpt-5', label: 'GPT-5' }],
    currentModel: 'gpt-5-codex',
    env: codexEnv,
  };
  const bridge = module.createCodexBridge(config, {
    fetchImpl: relayFetch(h.app, issued.relay.key, frames, id),
    env: process.env, sampleResources: simulatedHost(0),
    pollIntervalMs: 120, presenceIntervalMs: 300, probeIntervalMs: 60_000,
    heartbeatIntervalMs: 60, activityHeartbeatMinMs: 0, loginPollMs: 80,
    onWarn: (message) => warnings.push(message), writeManagedConfig: false,
  });
  t.after(async () => {
    await bridge.stop();
    await h.close();
  });
  assert.equal(CODEX_HEARTBEAT_MS, 20_000);
  assert.equal(bridge.heartbeatIntervalMs, 60);

  bridge.start();
  const loginView = () => h.get(`/api/agents/${id}/remote-login`);
  let view = await waitFor(async () => {
    const current = (await loginView()).json();
    return current.authState === 'signed-out' ? current : undefined;
  }, 'codex signed-out');
  assert.equal(view.status, 'idle');
  assert.equal(view.authUrl, null);
  assert.equal(view.userCode, null);
  assert.equal(view.reusedDesktopLogin, false);

  const login = await h.post(`/api/agents/${id}/remote-login`, { waitMs: 8_000 });
  assert.equal(login.statusCode, 200, login.body);
  const pending = login.json();
  assert.equal(pending.status, 'pending');
  assert.equal(pending.platform, 'codex');
  assert.equal(pending.authUrl, 'https://auth.openai.com/codex/device');
  assert.equal(pending.userCode, 'ABCD-1234');
  assert.ok(existsSync(join(codexHome, 'auth.json')) === false);

  view = await waitFor(async () => {
    const current = (await loginView()).json();
    return current.status === 'signed-in' && current.models.includes('gpt-5-codex') ? current : undefined;
  }, 'codex signed-in');
  assert.equal(view.authUrl, null);
  assert.equal(view.userCode, null);
  assert.equal(view.reusedDesktopLogin, false);
  assert.deepEqual(view.models, ['gpt-5-codex', 'gpt-5']);
  const auth = JSON.parse(readFileSync(join(codexHome, 'auth.json'), 'utf8')) as {
    tokens: { access_token: string; refresh_token: string };
  };
  secrets.push(auth.tokens.access_token, auth.tokens.refresh_token);
  const agentView = (await h.get(`/api/agents/${id}`)).json();
  assert.equal(agentView.adapterType, 'external');
  assert.equal(agentView.remotePlatform, 'codex');
  assert.ok(agentView.models.includes('gpt-5-codex'));
  const settings = (await h.get(`/api/chat/native/${id}/settings`)).json();
  assert.deepEqual(settings.models.map((model: { id: string }) => model.id), ['gpt-5-codex', 'gpt-5']);

  const fixture = gitFixture(h.dir);
  const branch = 'patrol/tan-11239-codex-e2e';
  const execution = new PatrolExecution(h.db, {});
  const agentRecord = execution.agent(id) as AgentRecord | undefined;
  assert.ok(agentRecord);
  const chat = new RemoteWorkerChat(h.db, agentRecord);
  let sessionId = '';
  let finalText = '';
  await chat.send({
    prompt: 'FIRST remote codex e2e', model: 'gpt-5-codex',
    remoteGit: { remoteUrl: fixture.remoteUrl, base: fixture.base, branch },
    signal: AbortSignal.timeout(30_000), timeoutMs: 30_000, waitForReply: true,
    onSession: (session) => { sessionId = session.id; },
    onAccepted: () => {}, onProgress: () => {},
    onDelta: (text) => { finalText += text; },
    onFinalText: (text) => { finalText = text; },
  });
  assert.ok(sessionId.startsWith('session-remote-'));
  assert.match(finalText, /^completed: FIRST remote codex e2e/);
  const delivered = git(fixture.origin, 'rev-parse', `refs/heads/${branch}`);
  assert.notEqual(delivered, fixture.base);
  assert.equal(git(fixture.origin, 'rev-parse', 'refs/heads/dev'), fixture.base);
  assert.match(git(fixture.origin, 'show', `${branch}:delivered.txt`), /mock codex/);
  assert.equal(existsSync(join(fixture.seed, 'delivered.txt')), false);
  assert.equal(existsSync(join(workspace, 'delivered.txt')), false);
  const link = h.db.sqlite.prepare(
    'SELECT native_id AS nativeId FROM remote_chat_links WHERE agent_id = ? AND session_id = ?',
  ).get(id, sessionId) as { nativeId: string } | undefined;
  assert.equal(link?.nativeId, '11111111-1111-4111-8111-111111111111');
  let execs = readInvocations(logPath).filter((item) => item.args[0] === 'exec');
  assert.equal(execs.length, 1);
  assert.equal(execs[0]!.stdin, 'FIRST remote codex e2e');
  assert.notEqual(resolve(execs[0]!.cwd).toLowerCase(), resolve(workspace).toLowerCase());
  assert.notEqual(resolve(execs[0]!.cwd).toLowerCase(), resolve(fixture.seed).toLowerCase());
  assert.ok(resolve(execs[0]!.cwd).toLowerCase().startsWith(resolve(root).toLowerCase()));
  assert.equal(execs[0]!.codexHome && resolve(execs[0]!.codexHome).toLowerCase(), resolve(codexHome).toLowerCase());
  assert.ok(frames.some((frame) => frame.path === 'chat/heartbeat'), 'long Codex turn must renew its lease');
  assert.ok(frames.some((frame) => frame.path === 'chat/accept'));
  assert.ok(frames.some((frame) => frame.path === 'chat/bind'));

  finalText = '';
  await chat.send({
    sessionId, prompt: 'SECOND resume codex e2e', model: 'gpt-5-codex',
    signal: AbortSignal.timeout(30_000), timeoutMs: 30_000, waitForReply: true,
    onSession: () => {}, onAccepted: () => {}, onDelta: (text) => { finalText += text; },
    onFinalText: (text) => { finalText = text; },
  });
  assert.match(finalText, /^completed: SECOND resume codex e2e/);
  execs = readInvocations(logPath).filter((item) => item.args[0] === 'exec');
  assert.equal(execs.length, 2);
  assert.deepEqual(execs[1]!.args.slice(0, 2), ['exec', 'resume']);
  assert.equal(execs[1]!.args.at(-2), '11111111-1111-4111-8111-111111111111');
  assert.equal(execs[1]!.stdin, 'SECOND resume codex e2e');

  // 错误摘要与响应不得回显中继 key/mcpKey 或 auth.json 中的凭据。
  config.env.MOCK_LEAK = JSON.stringify({ key: issued.relay.key, mcpKey: issued.relay.mcpKey, tokens: { access_token: auth.tokens.access_token, refresh_token: auth.tokens.refresh_token } }) as never;
  await assert.rejects(
    () => chat.send({
      sessionId, prompt: 'LEAK_ERROR codex e2e',
      signal: AbortSignal.timeout(30_000), timeoutMs: 30_000, waitForReply: true,
      onSession: () => {}, onAccepted: () => {}, onDelta: () => {}, onFinalText: () => {},
    }),
    (error: unknown) => {
      assert.ok(error instanceof Error);
      assertNoSecrets(error.message, secrets, 'codex error summary');
      assert.match(error.message, /fatal/i);
      return true;
    },
  );
  const stored = h.db.sqlite.prepare('SELECT error, reply FROM remote_chat_outbox').all();
  const messages = h.db.sqlite.prepare('SELECT content FROM remote_chat_messages').all();
  const matrix = (await h.get(`/api/agents/${id}/health-matrix`)).body;
  const bodies = [
    JSON.stringify(view), JSON.stringify(agentView), JSON.stringify(settings),
    JSON.stringify(pending), JSON.stringify(stored), JSON.stringify(messages), matrix,
    warnings.join('\n'), frames.map((frame) => JSON.stringify(frame.body)).join('\n'),
  ].join('\n');
  assertNoSecrets(bodies, secrets, 'codex responses/logs/frames');
});

test('TAN-11239 远程 Antigravity 全链路：签发→下载校验→登录引导复用→软拒绝→conversation_id 续接与 remoteGit', { timeout: 60_000 }, async (t) => {
  const h = await harness(t, 'daxe-agy-e2e-');
  const id = 'agy-e2e';
  const issued = await relayAgent(h, id, 'antigravity');
  const downloaded = await downloadBridge(h, issued.relay, issued.bridgeFile, issued.bridgeSha256, 'bridge-antigravity', h.dir);
  const module = downloaded.module as typeof import('./antigravity-remote-bridge.mjs');

  const home = join(h.dir, 'agy-home');
  const workspace = join(h.dir, 'workspace');
  const root = join(h.dir, 'agy-root');
  mkdirSync(home); mkdirSync(workspace); mkdirSync(root);
  const script = join(h.dir, 'mock-agy.mjs');
  writeFileSync(script, MOCK_AGY);
  const logFile = join(h.dir, 'agy-log.jsonl');
  const authMarker = join(h.dir, 'agy-signed-in.marker');
  const frames: RelayFrame[] = [];
  const warnings: string[] = [];
  const secrets: string[] = [issued.relay.key, issued.relay.mcpKey];
  const agyEnv: Record<string, string | undefined> = {
    MOCK_AGY_LOG: logFile, MOCK_AGY_AUTH_FILE: authMarker, MOCK_AGY_LOGIN_MODE: 'good',
    MOCK_AGY_SLEEP_MS: '150',
    GIT_AUTHOR_NAME: 'Daxe Test', GIT_AUTHOR_EMAIL: 'daxe@example.test',
    GIT_COMMITTER_NAME: 'Daxe Test', GIT_COMMITTER_EMAIL: 'daxe@example.test',
  };
  const config = {
    agentId: id, channel: issued.relay.channel, key: issued.relay.key, mcpKey: issued.relay.mcpKey,
    cloud: null, lan: ['http://192.168.77.8:5181'],
    homeDir: home, cwd: workspace, workRoot: root, binary: process.execPath, binaryArgs: [script],
    maxConcurrency: 1, autoConfigureMcp: false, mcpPort: 0, model: 'model-a', permission: 'workspace-write',
    pollIntervalMs: 120, activityHeartbeatMs: 60, presenceHeartbeatMs: 300, probeIntervalMs: 200,
    loginProbeMs: 500,
    env: agyEnv,
  };
  const bridge = module.createAntigravityBridge(config, {
    fetchImpl: relayFetch(h.app, issued.relay.key, frames, id),
    sampleResources: simulatedHost(0),
    logger: { warn: (...args: unknown[]) => warnings.push(args.map(String).join(' ')), log: () => {} },
  });
  t.after(async () => {
    await bridge.stop();
    await h.close();
  });
  assert.equal(AGY_HEARTBEAT_MS, 20_000);

  await bridge.start();
  const loginView = () => h.get(`/api/agents/${id}/remote-login`);
  let view = await waitFor(async () => {
    const current = (await loginView()).json();
    return current.authState === 'signed-out' ? current : undefined;
  }, 'agy signed-out');
  assert.equal(view.status, 'idle');
  assert.equal(view.loginCommand, 'agy login');
  assert.equal(view.reusedDesktopLogin, false);

  const login = await h.post(`/api/agents/${id}/remote-login`, { waitMs: 8_000 });
  assert.equal(login.statusCode, 200, login.body);
  const pending = login.json();
  const googleUrl = 'https://accounts.google.com/o/oauth2/auth?client_id=daxe&state=e2e';
  assert.equal(pending.status, 'pending');
  assert.equal(pending.platform, 'antigravity');
  assert.equal(pending.authUrl, googleUrl);
  assert.equal(pending.reusedDesktopLogin, false);
  assert.match(pending.guidance, /agy login/);
  assert.ok(pending.guidance.includes(googleUrl));

  writeFileSync(authMarker, 'desktop-login-reused\n');
  view = await waitFor(async () => {
    const current = (await loginView()).json();
    return current.status === 'signed-in' && current.models.includes('model-a') ? current : undefined;
  }, 'agy signed-in');
  assert.equal(view.reusedDesktopLogin, true);
  assert.equal(view.authState, 'signed-in');
  assert.equal(view.authUrl, null);
  assert.deepEqual(view.models, ['model-a', 'model-b']);
  const agentView = (await h.get(`/api/agents/${id}`)).json();
  assert.equal(agentView.remotePlatform, 'antigravity');
  assert.ok(agentView.models.includes('model-a'));

  const execution = new PatrolExecution(h.db, {});
  const agentRecord = execution.agent(id) as AgentRecord | undefined;
  assert.ok(agentRecord);
  const chat = new RemoteWorkerChat(h.db, agentRecord);
  await assert.rejects(
    () => chat.send({
      prompt: 'SOFT_REFUSE approval required', signal: AbortSignal.timeout(20_000), timeoutMs: 20_000,
      waitForReply: true, onSession: () => {}, onAccepted: () => {}, onDelta: () => {}, onFinalText: () => {},
    }),
    /SANDBOX|approval required/,
    'exit code 0 with result.status=ERROR must be treated as a failure',
  );
  const rejected = h.db.sqlite.prepare(
    "SELECT status, error FROM remote_chat_outbox WHERE prompt LIKE 'SOFT_REFUSE%' ORDER BY created_at DESC LIMIT 1",
  ).get() as { status: string; error: string | null } | undefined;
  assert.equal(rejected?.status, 'failed');
  assert.match(rejected?.error ?? '', /approval required/);
  const refusedLog = readFileSync(logFile, 'utf8').split(/\r?\n/).filter(Boolean)
    .map((line) => JSON.parse(line) as { stdin: string; resultStatus: string; exitCode: number })
    .find((entry) => entry.stdin.includes('SOFT_REFUSE'));
  assert.equal(refusedLog?.resultStatus, 'ERROR');
  assert.equal(refusedLog?.exitCode, 0, 'mock agy exits 0 even on a soft refusal');

  const fixture = gitFixture(h.dir);
  const branch = 'patrol/tan-11239-agy-e2e';
  let sessionId = '';
  let finalText = '';
  await chat.send({
    prompt: 'FIRST remote agy e2e', model: 'model-a', effort: 'medium',
    signal: AbortSignal.timeout(30_000), timeoutMs: 30_000, waitForReply: true,
    onSession: (session) => { sessionId = session.id; }, onAccepted: () => {},
    onDelta: (text) => { finalText += text; }, onFinalText: (text) => { finalText = text; },
  });
  assert.match(finalText, /OK done/);
  assert.ok(sessionId.startsWith('session-remote-'));
  const link = h.db.sqlite.prepare(
    'SELECT native_id AS nativeId FROM remote_chat_links WHERE agent_id = ? AND session_id = ?',
  ).get(id, sessionId) as { nativeId: string } | undefined;
  assert.equal(link?.nativeId, '11111111-1111-4111-8111-111111111111');

  finalText = '';
  await chat.send({
    sessionId, prompt: 'GIT_DELIVERY remote agy e2e', model: 'model-a', effort: 'medium',
    remoteGit: { remoteUrl: fixture.remoteUrl, base: fixture.base, branch },
    signal: AbortSignal.timeout(30_000), timeoutMs: 30_000, waitForReply: true,
    onSession: () => {}, onAccepted: () => {},
    onDelta: (text) => { finalText += text; }, onFinalText: (text) => { finalText = text; },
  });
  assert.match(finalText, /OK done/);
  const delivered = git(fixture.origin, 'rev-parse', `refs/heads/${branch}`);
  assert.notEqual(delivered, fixture.base);
  assert.equal(git(fixture.origin, 'rev-parse', 'refs/heads/dev'), fixture.base);
  assert.match(git(fixture.origin, 'show', `${branch}:delivered.txt`), /mock agy/);
  assert.equal(existsSync(join(fixture.seed, 'delivered.txt')), false);
  assert.equal(existsSync(join(workspace, 'delivered.txt')), false);

  const turns = readFileSync(logFile, 'utf8').split(/\r?\n/).filter(Boolean)
    .map((line) => JSON.parse(line) as { argv: string[]; stdin: string; cwd: string; resultStatus: string })
    .filter((entry) => entry.stdin.includes('remote agy e2e'));
  const first = turns.find((entry) => entry.stdin.includes('FIRST remote agy e2e'));
  const second = turns.find((entry) => entry.stdin.includes('GIT_DELIVERY remote agy e2e'));
  assert.ok(first && second);
  assert.equal(first.argv.includes('--conversation'), false);
  assert.equal(second.argv[second.argv.indexOf('--conversation') + 1], '11111111-1111-4111-8111-111111111111');
  assert.equal(second.resultStatus, 'SUCCESS');
  assert.ok(resolve(second.cwd).toLowerCase().startsWith(resolve(root).toLowerCase()));
  assert.notEqual(resolve(second.cwd).toLowerCase(), resolve(workspace).toLowerCase());
  assert.ok(frames.some((frame) => frame.path === 'chat/heartbeat'), 'long Antigravity turn must renew its lease');
  assert.ok(frames.some((frame) => frame.path === 'chat/bind'));

  config.env.MOCK_AGY_LEAK = JSON.stringify({
    key: issued.relay.key, mcpKey: issued.relay.mcpKey,
    tokens: { access_token: 'mock-agy-access-token-secret-1234567890', refresh_token: 'mock-agy-refresh-token-secret-0987654321' },
  }) as never;
  secrets.push('mock-agy-access-token-secret-1234567890', 'mock-agy-refresh-token-secret-0987654321');
  await assert.rejects(
    () => chat.send({
      prompt: 'LEAK_ERROR agy e2e', signal: AbortSignal.timeout(20_000), timeoutMs: 20_000,
      waitForReply: true, onSession: () => {}, onAccepted: () => {}, onDelta: () => {}, onFinalText: () => {},
    }),
    (error: unknown) => {
      assert.ok(error instanceof Error);
      assertNoSecrets(error.message, secrets, 'agy error summary');
      assert.match(error.message, /fatal/i);
      return true;
    },
  );
  const stored = h.db.sqlite.prepare('SELECT error, reply FROM remote_chat_outbox').all();
  const messages = h.db.sqlite.prepare('SELECT content FROM remote_chat_messages').all();
  const matrix = (await h.get(`/api/agents/${id}/health-matrix`)).body;
  const bodies = [
    JSON.stringify(view), JSON.stringify(agentView), JSON.stringify(pending), JSON.stringify(stored),
    JSON.stringify(messages), matrix, warnings.join('\n'),
    frames.map((frame) => JSON.stringify(frame.body)).join('\n'),
  ].join('\n');
  assertNoSecrets(bodies, secrets, 'agy responses/logs/frames');
});

test('TAN-11239 Codex / Antigravity 白名单桥接与服务端双层拒绝，且不回显凭据', { timeout: 60_000 }, async (t) => {
  const h = await harness(t, 'daxe-whitelist-e2e-');

  // ---- Codex：桥接端解析 CLI 输出时先拒绝钓鱼地址 ----
  const codexId = 'codex-phish';
  const codexIssued = await relayAgent(h, codexId, 'codex');
  const codexDownload = await downloadBridge(h, codexIssued.relay, codexIssued.bridgeFile, codexIssued.bridgeSha256, 'bridge-codex', h.dir);
  const codexModule = codexDownload.module as typeof import('./codex-remote-bridge.mjs');
  const codexHome = join(h.dir, 'codex-phish-home');
  const workspace = join(h.dir, 'codex-phish-workspace');
  mkdirSync(codexHome); mkdirSync(workspace);
  const codexLog = join(h.dir, 'codex-phish-log.jsonl');
  writeFileSync(codexLog, '');
  const launcher = makeCodexCli(h.dir);
  const codexFrames: RelayFrame[] = [];
  const codexWarnings: string[] = [];
  const phish = 'https://auth.openai.com.evil.example/codex/device?token=leak-me';
  const codex = codexModule.createCodexBridge({
    agentId: codexId, channel: codexIssued.relay.channel, key: codexIssued.relay.key, mcpKey: codexIssued.relay.mcpKey,
    cloud: null, lan: ['http://192.168.77.9:5181'], codexHome, codexBin: launcher, cwd: workspace,
    worktreeRoot: join(h.dir, 'codex-phish-root'), maxConcurrency: 1,
    env: {
      MOCK_LOG: codexLog, MOCK_LOGIN_DELAY_MS: '10', MOCK_LOGIN_WRITES_AUTH: '0',
      MOCK_LOGIN_URL: phish, MOCK_LOGIN_CODE: 'EVIL-0000', OPENAI_API_KEY: '',
    },
  }, {
    fetchImpl: relayFetch(h.app, codexIssued.relay.key, codexFrames, codexId),
    env: process.env, sampleResources: simulatedHost(0), pollIntervalMs: 25, presenceIntervalMs: 60,
    probeIntervalMs: 60_000, loginPollMs: 20, heartbeatIntervalMs: 25, activityHeartbeatMinMs: 0,
    onWarn: (message) => codexWarnings.push(message), writeManagedConfig: false,
  });
  // ---- Antigravity：桥接端只从 agy login 输出中提取官方 accounts.google.com 地址 ----
  const agyId = 'agy-phish';
  const agyIssued = await relayAgent(h, agyId, 'antigravity');
  const agyDownload = await downloadBridge(h, agyIssued.relay, agyIssued.bridgeFile, agyIssued.bridgeSha256, 'bridge-antigravity', h.dir);
  const agyModule = agyDownload.module as typeof import('./antigravity-remote-bridge.mjs');
  const agyHello = join(h.dir, 'agy-phish-home');
  const agyWorkspace = join(h.dir, 'agy-phish-workspace');
  mkdirSync(agyHello); mkdirSync(agyWorkspace);
  const agyScript = join(h.dir, 'mock-agy-evil.mjs');
  writeFileSync(agyScript, MOCK_AGY);
  const agyMarker = join(h.dir, 'agy-phish-marker');
  const agyFrames: RelayFrame[] = [];
  const agyWarnings: string[] = [];
  const evilGoogle = 'https://accounts.google.com.evil.example/o/oauth2/auth?token=leak-me';
  const agy = agyModule.createAntigravityBridge({
    agentId: agyId, channel: agyIssued.relay.channel, key: agyIssued.relay.key, mcpKey: agyIssued.relay.mcpKey,
    cloud: null, lan: ['http://192.168.77.10:5181'], homeDir: agyHello, cwd: agyWorkspace,
    workRoot: join(h.dir, 'agy-phish-root'), binary: process.execPath, binaryArgs: [agyScript],
    maxConcurrency: 1, autoConfigureMcp: false, mcpPort: 0, permission: 'workspace-write',
    pollIntervalMs: 25, activityHeartbeatMs: 25, presenceHeartbeatMs: 80, probeIntervalMs: 60_000,
    env: {
      MOCK_AGY_LOG: join(h.dir, 'agy-phish-log.jsonl'), MOCK_AGY_AUTH_FILE: agyMarker,
      MOCK_AGY_LOGIN_MODE: 'evil',
    },
  }, {
    fetchImpl: relayFetch(h.app, agyIssued.relay.key, agyFrames, agyId),
    sampleResources: simulatedHost(0),
    logger: { warn: (...args: unknown[]) => agyWarnings.push(args.map(String).join(' ')), log: () => {} },
  });
  t.after(async () => {
    await codex.stop(); await agy.stop(); await h.close();
  });
  codex.start();
  await agy.start();
  await waitFor(async () => {
    const codexView = (await h.get(`/api/agents/${codexId}/remote-login`)).json();
    const agyView = (await h.get(`/api/agents/${agyId}/remote-login`)).json();
    return codexView.authState === 'signed-out' && agyView.authState === 'signed-out';
  }, 'both phishing bridges signed-out');

  const codexLogin = h.post(`/api/agents/${codexId}/remote-login`, { waitMs: 5_000 });
  const agyLogin = h.post(`/api/agents/${agyId}/remote-login`, { waitMs: 5_000 });
  const [codexResponse, agyResponse] = await Promise.all([codexLogin, agyLogin]);
  assert.equal(codexResponse.statusCode, 400, 'bridge-rejected Codex URL must surface as failed login');
  assert.equal(codexResponse.json().error.code, 'VALIDATION_ERROR');
  assert.equal(codexResponse.body.includes('evil.example'), false);
  assert.equal(codexResponse.body.includes('leak-me'), false);
  assert.equal(codexResponse.body.includes('EVIL-0000'), false);
  const codexView = (await h.get(`/api/agents/${codexId}/remote-login`)).json();
  assert.equal(codexView.status, 'failed');
  assert.equal(codexView.authUrl, null);
  assert.equal(codexView.userCode, null);
  assert.match(codexView.authError ?? '', /白名单/);
  const codexReported = codexFrames.filter((frame) => frame.path === 'auth/status' || frame.path === 'heartbeat');
  assert.equal(codexReported.some((frame) => JSON.stringify(frame.body).includes('evil.example')), false);
  assert.equal(codexReported.some((frame) => frame.body.state === 'pending'), false);

  // Antigravity 的桥接端丢弃钓鱼链接，只保留无 URL 的安全引导；不会把恶意地址上报。
  assert.equal(agyResponse.statusCode, 200, agyResponse.body);
  const agyPending = agyResponse.json();
  assert.equal(agyPending.status, 'pending');
  assert.equal(agyPending.authUrl, null);
  assert.match(agyPending.guidance ?? '', /agy login/);
  assert.equal(agyResponse.body.includes('evil.example'), false);
  assert.equal(agyResponse.body.includes('leak-me'), false);
  assert.equal(agyFrames.some((frame) => JSON.stringify(frame.body).includes('evil.example')), false);

  // ---- 服务端第二层：即使绕过桥接直接上报恶意地址，也必须拒绝且不回显 ----
  const serverCodex = 'codex-server-phish';
  const created = await h.post('/api/agents', {
    id: serverCodex, name: 'server codex', teamId: 'team', adapterType: 'external', scope: 'remote', autoProcessMode: 'assigned',
  });
  assert.equal(created.statusCode, 201, created.body);
  const key = await h.post(`/api/agents/${serverCodex}/worker-key`, { platform: 'codex' });
  assert.equal(key.statusCode, 200, key.body);
  const token = key.json().token as string;
  const workerHeaders = { authorization: `Bearer ${token}` };
  const beat = (payload: object) => h.post('/api/agent-worker/heartbeat', payload, workerHeaders);
  assert.equal((await beat({ bridge: 'codex', bridgeVersion: 1, authState: 'signed-out' })).statusCode, 200);
  const serverPending = h.post(`/api/agents/${serverCodex}/remote-login`, { waitMs: 5_000 });
  await delay(40);
  assert.equal((await beat({ bridge: 'codex', bridgeVersion: 1, authState: 'signed-out' })).json().authStart, true);
  const badStatus = await h.post('/api/agent-worker/auth/status', {
    state: 'pending', authUrl: phish, userCode: 'EVIL-0000',
  }, workerHeaders);
  assert.equal(badStatus.statusCode, 200, badStatus.body);
  const rejected = await serverPending;
  assert.equal(rejected.statusCode, 400);
  assert.equal(rejected.json().error.code, 'VALIDATION_ERROR');
  assert.equal(rejected.body.includes('evil.example'), false);
  assert.equal(rejected.body.includes('leak-me'), false);
  assert.equal(rejected.body.includes('EVIL-0000'), false);
  const serverView = (await h.get(`/api/agents/${serverCodex}/remote-login`)).json();
  assert.equal(serverView.status, 'failed');
  assert.equal(serverView.authUrl, null);
  assert.equal(serverView.userCode, null);
  assert.match(serverView.authError ?? '', /白名单/);

  const serverAgy = 'agy-server-phish';
  assert.equal((await h.post('/api/agents', {
    id: serverAgy, name: 'server agy', teamId: 'team', adapterType: 'external', scope: 'remote', autoProcessMode: 'assigned',
  })).statusCode, 201);
  const agyKey = await h.post(`/api/agents/${serverAgy}/worker-key`, { platform: 'antigravity' });
  assert.equal(agyKey.statusCode, 200, agyKey.body);
  const agyWorker = { authorization: `Bearer ${agyKey.json().token as string}` };
  const agyBeat = (payload: object) => h.post('/api/agent-worker/heartbeat', payload, agyWorker);
  assert.equal((await agyBeat({ platform: 'antigravity', bridgeVersion: 2, authState: 'signed-out' })).statusCode, 200);
  const agyServerPending = h.post(`/api/agents/${serverAgy}/remote-login`, { waitMs: 5_000 });
  await delay(40);
  assert.equal((await agyBeat({ platform: 'antigravity', bridgeVersion: 2, authState: 'signed-out' })).json().authStart, true);
  const badGuidance = await agyBeat({
    platform: 'antigravity', bridgeVersion: 2, authState: 'signed-out',
    authGuidance: `请打开 ${evilGoogle} 完成登录`,
  });
  assert.equal(badGuidance.statusCode, 200, badGuidance.body);
  const agyServerRejected = await agyServerPending;
  assert.equal(agyServerRejected.statusCode, 400);
  assert.equal(agyServerRejected.json().error.code, 'VALIDATION_ERROR');
  assert.equal(agyServerRejected.body.includes('evil.example'), false);
  assert.equal(agyServerRejected.body.includes('leak-me'), false);
  const agyServerView = (await h.get(`/api/agents/${serverAgy}/remote-login`)).json();
  assert.equal(agyServerView.status, 'failed');
  assert.equal(agyServerView.authUrl, null);
  assert.match(agyServerView.authError ?? '', /白名单/);

  // 服务端错误摘要还必须脱敏 auth.json 中的 access_token/refresh_token（而不仅是 key/mcpKey）。
  const bareSecret = 'z'.repeat(43);
  const leakError = await agyBeat({
    platform: 'antigravity', bridgeVersion: 2, authState: 'signed-out',
    authError: JSON.stringify({
      key: codexIssued.relay.key, mcpKey: codexIssued.relay.mcpKey,
      tokens: { access_token: 'mock-access-token-secret-1234567890', refresh_token: 'mock-refresh-token-secret-0987654321' },
      OPENAI_API_KEY: 'sk-e2e-credential-1234567890',
    }) + '\n' + bareSecret,
  });
  assert.equal(leakError.statusCode, 200);
  const leakedView = (await h.get(`/api/agents/${serverAgy}/remote-login`)).json();
  const text = JSON.stringify(leakedView) + codexWarnings.join('\n') + agyWarnings.join('\n') +
    JSON.stringify(codexFrames.map((frame) => frame.body)) + JSON.stringify(agyFrames.map((frame) => frame.body));
  assertNoSecrets(text, [
    codexIssued.relay.key, codexIssued.relay.mcpKey,
    'mock-access-token-secret-1234567890', 'mock-refresh-token-secret-0987654321', 'sk-e2e-credential-1234567890',
    bareSecret,
  ], 'whitelist/error responses');
});

function installLocalSsh(t: test.TestContext, root: string, bare: string) {
  const helper = join(root, 'daxe-test-ssh.mjs');
  writeFileSync(helper, [
    "import { spawn } from 'node:child_process';",
    "const joined = process.argv.slice(2).join(' ');",
    "const kind = joined.includes('git-receive-pack') ? 'receive-pack' : 'upload-pack';",
    "const child = spawn('git', [kind, process.env.DAXE_TEST_BARE], { stdio: 'inherit' });",
    "child.on('error', error => { console.error(error.message); process.exit(1); });",
    "child.on('exit', code => process.exit(code ?? 1));",
  ].join('\n') + '\n');
  const previousCommand = process.env.GIT_SSH_COMMAND;
  const previousBare = process.env.DAXE_TEST_BARE;
  const quote = (value: string) => '"' + value.replaceAll('\\', '/') + '"';
  process.env.GIT_SSH_COMMAND = quote(process.execPath) + ' ' + quote(helper);
  process.env.DAXE_TEST_BARE = bare;
  t.after(() => {
    if (previousCommand === undefined) delete process.env.GIT_SSH_COMMAND;
    else process.env.GIT_SSH_COMMAND = previousCommand;
    if (previousBare === undefined) delete process.env.DAXE_TEST_BARE;
    else process.env.DAXE_TEST_BARE = previousBare;
  });
}

async function runRemotePatrol(t: test.TestContext, platform: 'codex' | 'antigravity') {
  const h = await harness(t, `daxe-${platform}-patrol-e2e-`);
  const cleanups: Array<() => Promise<void> | void> = [() => h.close()];
  t.after(async () => {
    for (const cleanup of cleanups.reverse()) await cleanup();
  });
  const root = h.dir;
  const repo = join(root, 'repo');
  const bare = join(root, 'remote.git');
  mkdirSync(repo); mkdirSync(bare);
  git(root, 'init', '--bare', bare);
  git(bare, 'symbolic-ref', 'HEAD', 'refs/heads/dev');
  git(root, 'init', '--initial-branch=dev', repo);
  git(repo, 'config', 'user.name', 'Daxe Test');
  git(repo, 'config', 'user.email', 'daxe@example.test');
  writeFileSync(join(repo, 'README.md'), 'remote patrol e2e\n');
  git(repo, 'add', '-A');
  git(repo, 'commit', '-m', 'patrol baseline');
  git(repo, 'remote', 'add', 'origin', 'ssh://daxe.test/team/repo.git');
  installLocalSsh(t, root, bare);
  git(repo, 'push', 'origin', 'dev');
  const base = git(repo, 'rev-parse', 'HEAD');

  h.db.sqlite.prepare(
    "INSERT INTO projects (id, name, slug, team_id) VALUES ('project', '远程轮巡', 'remote-patrol', 'team')",
  ).run();
  const issues = new IssueService(h.db);
  const issue = issues.create({
    teamId: 'team', title: `远程 ${platform} 自动轮巡全链路`, projectId: 'project', state: 'todo',
  });
  const id = platform + '-patrol';
  const issued = await relayAgent(h, id, platform);
  const downloaded = await downloadBridge(
    h, issued.relay, issued.bridgeFile, issued.bridgeSha256,
    platform === 'codex' ? 'bridge-codex' : 'bridge-antigravity', root,
  );
  const workspace = join(root, 'workspace');
  const bridgeRoot = join(root, 'bridge-root');
  mkdirSync(workspace); mkdirSync(bridgeRoot);
  const frames: RelayFrame[] = [];
  const warnings: string[] = [];
  let stopBridge: () => Promise<void>;
  let logPath = '';
  if (platform === 'codex') {
    const module = downloaded.module as typeof import('./codex-remote-bridge.mjs');
    const codexHome = join(root, 'codex-home');
    mkdirSync(codexHome);
    writeFileSync(join(codexHome, 'auth.json'), JSON.stringify({
      auth_mode: 'chatgpt',
      tokens: {
        access_token: 'mock-patrol-access-token-1234567890',
        refresh_token: 'mock-patrol-refresh-token-1234567890',
      },
    }));
    logPath = join(root, 'codex-log.jsonl');
    writeFileSync(logPath, '');
    const bridge = module.createCodexBridge({
      agentId: id, channel: issued.relay.channel, key: issued.relay.key, mcpKey: issued.relay.mcpKey,
      cloud: null, lan: ['http://192.168.77.11:5181'],
      codexHome, codexBin: makeCodexCli(root), cwd: workspace, worktreeRoot: bridgeRoot,
      maxConcurrency: 1, models: [{ id: 'gpt-5-codex', label: 'GPT-5 Codex' }], currentModel: 'gpt-5-codex',
      env: {
        MOCK_LOG: logPath, MOCK_SLEEP_MS: '250', MOCK_GIT_COMMIT: '1', OPENAI_API_KEY: '',
        GIT_AUTHOR_NAME: 'Daxe Test', GIT_AUTHOR_EMAIL: 'daxe@example.test',
        GIT_COMMITTER_NAME: 'Daxe Test', GIT_COMMITTER_EMAIL: 'daxe@example.test',
      },
    }, {
      fetchImpl: relayFetch(h.app, issued.relay.key, frames, id),
      env: process.env, sampleResources: simulatedHost(0),
      pollIntervalMs: 100, presenceIntervalMs: 300, probeIntervalMs: 60_000,
      heartbeatIntervalMs: 50, activityHeartbeatMinMs: 0, loginPollMs: 60_000,
      onWarn: (message) => warnings.push(message), writeManagedConfig: false,
    });
    bridge.start();
    stopBridge = () => bridge.stop();
    assert.equal(CODEX_HEARTBEAT_MS, 20_000);
  } else {
    const module = downloaded.module as typeof import('./antigravity-remote-bridge.mjs');
    const home = join(root, 'agy-home');
    mkdirSync(home);
    const script = join(root, 'mock-agy.mjs');
    writeFileSync(script, MOCK_AGY);
    logPath = join(root, 'agy-log.jsonl');
    const marker = join(root, 'agy-auth.marker');
    writeFileSync(marker, 'signed-in\n');
    const bridge = module.createAntigravityBridge({
      agentId: id, channel: issued.relay.channel, key: issued.relay.key, mcpKey: issued.relay.mcpKey,
      cloud: null, lan: ['http://192.168.77.12:5181'],
      homeDir: home, cwd: workspace, workRoot: bridgeRoot, binary: process.execPath, binaryArgs: [script],
      maxConcurrency: 1, autoConfigureMcp: false, mcpPort: 0, model: 'model-a', permission: 'workspace-write',
      pollIntervalMs: 100, activityHeartbeatMs: 50, presenceHeartbeatMs: 300, probeIntervalMs: 60_000,
      env: {
        MOCK_AGY_LOG: logPath, MOCK_AGY_AUTH_FILE: marker, MOCK_AGY_ALWAYS_COMMIT: '1', MOCK_AGY_SLEEP_MS: '200',
        GIT_AUTHOR_NAME: 'Daxe Test', GIT_AUTHOR_EMAIL: 'daxe@example.test',
        GIT_COMMITTER_NAME: 'Daxe Test', GIT_COMMITTER_EMAIL: 'daxe@example.test',
      },
    }, {
      fetchImpl: relayFetch(h.app, issued.relay.key, frames, id),
      sampleResources: simulatedHost(0),
      logger: { warn: (...args: unknown[]) => warnings.push(args.map(String).join(' ')), log: () => {} },
    });
    await bridge.start();
    stopBridge = () => bridge.stop();
    assert.equal(AGY_HEARTBEAT_MS, 20_000);
  }
  cleanups.push(stopBridge);

  const login = await waitFor(async () => {
    const view = (await h.get(`/api/agents/${id}/remote-login`)).json();
    return view.authState === 'signed-in' && view.models.length > 0 ? view : undefined;
  }, platform + ' patrol bridge signed-in');
  if (platform === 'codex') assert.ok(login.models.includes('gpt-5-codex'));
  else assert.ok(login.models.includes('model-a'));

  const service = new PatrolService({
    metrics: fixtureMetrics, db: h.db, env: {}, issues: () => issues, eligible: () => true,
    authorizeOwner: () => undefined, workspace: () => root,
  });
  cleanups.push(() => service.close());
  const settings = Settings.parse({
    enabled: true,
    dispatch: { agentId: id, permission: 'danger-full-access' },
    executor: platform === 'codex'
      ? { agentId: id, model: 'gpt-5-codex' }
      : { agentId: id, model: 'model-a', effort: 'medium' },
    reviewer: null,
    projects: ['project'],
    repositories: [{ projectId: 'project', address: repo }],
    syncLinear: false,
  });
  service.save('team', 'local-user', settings);
  await service.tick('team', true);
  const task = await waitFor(() => {
    const current = service.task('team', issue.id);
    if (current?.phase === 'blocked') {
      throw new Error(platform + ' patrol blocked: ' + JSON.stringify(current.blocker));
    }
    return current?.phase === 'done' ? current : undefined;
  }, platform + ' patrol done', 90_000);
  assert.ok(task.head);
  assert.equal(task.mergedSha, git(bare, 'rev-parse', 'refs/heads/dev'));
  git(bare, 'merge-base', '--is-ancestor', task.head!, 'refs/heads/dev');
  assert.match(git(bare, 'show', `${task.mergedSha}:delivered.txt`), /mock/);
  assert.equal(git(bare, 'rev-parse', 'refs/heads/dev') === base, false);
  const logs = service.logs('team');
  assert.ok(logs.some((entry) => entry.action === '已从远端分支拉取交付提交'));
  assert.ok(logs.some((entry) => entry.action === '已合并到 dev'));
  assert.ok(logs.some((entry) => entry.action === '收到交付'));
  assert.equal(issues.get(issue.id).state, 'done');
  const expectedBranch = `patrol/${issue.identifier.toLowerCase().replace(/[^a-z0-9.-]+/g, '-')}-${issue.id.slice(0, 8)}`;
  if (platform === 'codex') {
    const execs = readInvocations(logPath).filter((entry) => entry.args[0] === 'exec');
    assert.equal(execs.length, 1);
    assert.ok(execs[0]!.stdin.includes(`交付分支：${expectedBranch}`));
    assert.ok(execs[0]!.stdin.includes('ssh://daxe.test/team/repo.git'));
    assert.ok(resolve(execs[0]!.cwd).toLowerCase().startsWith(resolve(bridgeRoot).toLowerCase()));
    assert.notEqual(resolve(execs[0]!.cwd).toLowerCase(), resolve(repo).toLowerCase());
    assert.notEqual(resolve(execs[0]!.cwd).toLowerCase(), resolve(workspace).toLowerCase());
  } else {
    const turns = readFileSync(logPath, 'utf8').split(/\r?\n/).filter(Boolean)
      .map((line) => JSON.parse(line) as { stdin: string; cwd: string; resultStatus: string });
    const work = turns.find((entry) => entry.stdin.includes('自动轮巡全链路'));
    assert.ok(work);
    assert.ok(work.stdin.includes(`交付分支：${expectedBranch}`));
    assert.ok(work.stdin.includes('ssh://daxe.test/team/repo.git'));
    assert.equal(work.resultStatus, 'SUCCESS');
    assert.ok(resolve(work.cwd).toLowerCase().startsWith(resolve(bridgeRoot).toLowerCase()));
    assert.notEqual(resolve(work.cwd).toLowerCase(), resolve(repo).toLowerCase());
    assert.notEqual(resolve(work.cwd).toLowerCase(), resolve(workspace).toLowerCase());
  }
  assert.ok(frames.some((frame) => frame.path === 'chat/heartbeat'), platform + ' patrol turn must renew its lease');
  assert.equal(warnings.some((message) => message.includes('429')), false);
}

for (const platform of ['codex', 'antigravity'] as const) {
  test(`TAN-11239 远程 ${platform} 轮巡：20s 心跳、remoteGit 隔离交付与自动合并`, { timeout: 120_000 }, async (t) => {
    await runRemotePatrol(t, platform);
  });
}

async function runRepairMerge(t: test.TestContext, platform: 'codex' | 'antigravity') {
  const root = mkdtempSync(join(tmpdir(), `daxe-${platform}-repair-e2e-`));
  const db = openDatabase(join(root, 'test.db'));
  migrateDatabase(db);
  const cleanups: Array<() => Promise<void> | void> = [() => {
    closeDatabase(db);
    rmSync(root, { recursive: true, force: true, maxRetries: 30, retryDelay: 100 });
  }];
  t.after(async () => {
    for (const cleanup of cleanups.reverse()) await cleanup();
  });
  const bare = join(root, 'remote.git');
  const repo = join(root, 'source');
  const sessionDir = join(root, 'session');
  mkdirSync(bare); mkdirSync(repo);
  git(root, 'init', '--bare', bare);
  git(bare, 'symbolic-ref', 'HEAD', 'refs/heads/dev');
  git(root, 'init', '--initial-branch=dev', repo);
  git(repo, 'config', 'user.name', 'Daxe Test');
  git(repo, 'config', 'user.email', 'daxe@example.test');
  writeFileSync(join(repo, 'feature.txt'), 'base\n');
  git(repo, 'add', '-A');
  git(repo, 'commit', '-m', 'base');
  git(repo, 'remote', 'add', 'origin', 'ssh://daxe.test/team/repo.git');
  installLocalSsh(t, root, bare);
  git(repo, 'push', 'origin', 'dev');
  const base1 = git(repo, 'rev-parse', 'HEAD');
  git(repo, 'worktree', 'add', '--detach', sessionDir, base1);
  writeFileSync(join(sessionDir, 'feature.txt'), 'delivery\n');
  git(sessionDir, 'add', '-A');
  git(sessionDir, 'commit', '-m', 'delivery');
  const delivery = git(sessionDir, 'rev-parse', 'HEAD');
  writeFileSync(join(repo, 'feature.txt'), 'upstream\n');
  git(repo, 'add', '-A');
  git(repo, 'commit', '-m', 'upstream conflict');
  const base = git(repo, 'rev-parse', 'HEAD');
  git(repo, 'push', 'origin', 'dev');

  db.sqlite.prepare("INSERT INTO teams (id, name, key) VALUES ('team', '返修', 'RPR')").run();
  db.sqlite.prepare("INSERT INTO projects (id, name, slug, team_id) VALUES ('project', '远程返修', 'remote-repair', 'team')").run();
  const agentId = platform + '-worker';
  db.sqlite.prepare(
    "INSERT INTO agents (id, name, adapter_type, team_id, enabled, adapter_config) VALUES (?, ?, 'external', 'team', 1, ?)",
  ).run(agentId, 'remote ' + platform, JSON.stringify({ remotePlatform: platform }));
  const issues = new IssueService(db);
  const issue = issues.create({ teamId: 'team', title: `远程 ${platform} 合并冲突返修`, projectId: 'project', state: 'todo' });
  const turns: Array<{ sessionId: string | undefined; branch: string; prompt: string }> = [];
  const resolvedContent = 'delivery + upstream resolved\n';
  const execution: Pick<PatrolExecution, 'agent' | 'models' | 'list' | 'turn' | 'archive' | 'sessionBusy'> = {
    agent: (id) => id === agentId ? {
      id, name: 'remote ' + platform, adapterType: 'external',
      adapterConfig: JSON.stringify({ remotePlatform: platform }),
      command: null, args: '[]', cwd: null, deviceId: null, teamId: 'team', env: '{}', enabled: 1, modelRef: null,
    } : undefined,
    models: async () => ({ models: [{ id: platform === 'codex' ? 'gpt-5-codex' : 'model-a', label: 'Model', efforts: [] }] }),
    list: async () => [],
    sessionBusy: async () => false,
    archive: async () => undefined,
    turn: async (turn) => {
      assert.equal(turn.session?.id, 'original-session');
      assert.equal(turn.mode, 'work');
      assert.ok(turn.remoteGit, 'remote external repair must carry remoteGit');
      assert.match(turn.prompt, /合并|冲突|返修/);
      assert.ok(turn.prompt.includes(turn.remoteGit.branch));
      turns.push({ sessionId: turn.session?.id, branch: turn.remoteGit.branch, prompt: turn.prompt });
      const session = turn.session ?? { id: 'original-session', agentId: agentId, directory: turn.directory };
      turn.onSession(session, turn.runner);
      turn.onStarted(turn.runner);
      try {
        git(turn.directory, 'merge', '--no-ff', '--no-commit', base);
      } catch { /* expected conflict in feature.txt */ }
      writeFileSync(join(turn.directory, 'feature.txt'), resolvedContent);
      git(turn.directory, 'add', '-A');
      git(turn.directory, 'commit', '-m', 'resolve merge conflict');
      const merged = git(turn.directory, 'rev-parse', 'HEAD');
      git(turn.directory, 'push', 'origin', `HEAD:refs/heads/${turn.remoteGit.branch}`);
      assert.equal(git(bare, 'rev-parse', `refs/heads/${turn.remoteGit.branch}`), merged);
      assert.equal(git(bare, 'merge-base', '--is-ancestor', delivery, merged) === '', true);
      assert.equal(git(bare, 'merge-base', '--is-ancestor', base, merged) === '', true);
      return { session, runner: turn.runner, output: '已解决冲突并推送远程返修分支 ' + merged };
    },
  };
  const service = new PatrolService({
    metrics: fixtureMetrics, db, env: {}, issues: () => issues, eligible: () => true,
    authorizeOwner: () => undefined, workspace: () => root,
    now: () => new Date(), random: () => 0, execution,
  });
  cleanups.push(() => service.close());
  const task = {
    issueId: issue.id, identifier: issue.identifier, title: issue.title,
    projectId: 'project', projectName: '远程返修', phase: 'approved', repairs: 0,
    repository: repo, worktree: sessionDir, base, head: delivery,
    session: { agentId, id: 'original-session', directory: sessionDir },
    runner: {
      agentId, model: platform === 'codex' ? 'gpt-5-codex' : 'model-a',
      ...(platform === 'antigravity' ? { effort: 'medium' } : {}),
      permission: 'danger-full-access',
    },
    mergeRepair: {
      head: delivery, base, files: ['feature.txt'], reason: '合并冲突：feature.txt', attempts: 0, pending: true,
    },
    reviewed: { base, head: delivery, verdict: 'pass', summary: '已有审核回执' },
  };
  db.sqlite.prepare('INSERT INTO automation_patrol_tasks(issue_id, team_id, project_id, phase, data) VALUES (?,?,?,?,?)')
    .run(issue.id, 'team', 'project', 'approved', JSON.stringify(task));
  service.save('team', 'local-user', Settings.parse({
    enabled: true,
    dispatch: { agentId, permission: 'danger-full-access' },
    executor: platform === 'codex'
      ? { agentId, model: 'gpt-5-codex' }
      : { agentId, model: 'model-a', effort: 'medium' },
    reviewer: null,
    projects: ['project'],
    repositories: [{ projectId: 'project', address: repo }],
    syncLinear: false,
  }));
  await service.tick('team', true);
  const finished = await waitFor(() => {
    const current = service.task('team', issue.id);
    if (current?.phase === 'blocked') {
      throw new Error(platform + ' repair blocked: ' + JSON.stringify(current.blocker));
    }
    return current?.phase === 'done' ? current : undefined;
  }, platform + ' repair done', 60_000);
  assert.equal(turns.length, 1);
  assert.equal(turns[0]!.sessionId, 'original-session');
  assert.equal(turns[0]!.branch, `patrol/${issue.identifier.toLowerCase().replace(/[^a-z0-9.-]+/g, '-')}-${issue.id.slice(0, 8)}`);
  assert.ok(finished.head);
  assert.equal(finished.mergedSha, git(bare, 'rev-parse', 'refs/heads/dev'));
  git(bare, 'merge-base', '--is-ancestor', delivery, finished.head!);
  git(bare, 'merge-base', '--is-ancestor', base, finished.head!);
  assert.equal(git(bare, 'show', `${finished.head}:feature.txt`), resolvedContent.trim());
  assert.equal(finished.mergeRepair?.pending, undefined);
  const actions = service.logs('team').map((entry) => entry.action);
  for (const action of ['合并冲突返修', '原会话已接收合并返修', '收到合并返修交付', '已从远端分支拉取返修提交', '已合并到 dev']) {
    assert.ok(actions.includes(action), `missing patrol log: ${action}`);
  }
  assert.equal(issues.get(issue.id).state, 'done');
  git(bare, 'merge-base', '--is-ancestor', base1, base);
}

for (const platform of ['codex', 'antigravity'] as const) {
  test(`TAN-11239 远程 ${platform} repairMerge 冲突返修复用原会话并推送 remoteGit 交付`, { timeout: 90_000 }, async (t) => {
    await runRepairMerge(t, platform);
  });
}
