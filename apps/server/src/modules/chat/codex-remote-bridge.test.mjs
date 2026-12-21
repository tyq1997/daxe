import { simulatedHost } from './bridge-load-fixture.mjs';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer as createNetServer } from 'node:net';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import {
  HEARTBEAT_INTERVAL_MS,
  buildCodexExecArgs,
  classifyCodexFailure,
  closeServer,
  createCodexBridge,
  ensureRemoteGitCredential,
  ensureCodexManagedConfig,
  forward,
  isAllowedAuthUrl,
  openPacket,
  parseCodexJsonl,
  parseDeviceAuthOutput,
  prepareRemoteWorktree,
  probeCodex,
  runCodexTurn,
  seal,
  startMcpProxy,
  upsertManagedBlock,
} from './codex-remote-bridge.mjs';

const MOCK_SOURCE = `
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

const args = process.argv.slice(2);
const logPath = process.env.MOCK_LOG;
let stdin = '';

function log() {
  if (!logPath) return;
  fs.appendFileSync(logPath, JSON.stringify({
    args,
    cwd: process.cwd(),
    codexHome: process.env.CODEX_HOME || null,
    stdin,
  }) + '\\n');
}

function signedIn() {
  try {
    const auth = JSON.parse(fs.readFileSync(path.join(process.env.CODEX_HOME || '', 'auth.json'), 'utf8'));
    return Boolean(auth?.tokens?.access_token || auth?.OPENAI_API_KEY);
  } catch { return false; }
}

function sleep(ms) { return new Promise(resolve => setTimeout(resolve, ms)); }

async function main() {
  if (args[0] === '--version') {
    log();
    console.log(process.env.MOCK_VERSION || 'codex-cli 0.173.0');
    process.exit(0);
  }
  if (args[0] === 'login' && args[1] === 'status') {
    log();
    if (signedIn()) {
      console.log('Logged in using ChatGPT');
      process.exit(0);
    }
    console.log('Not logged in');
    process.exit(1);
  }
  if (args[0] === 'login' && args[1] === '--device-auth') {
    log();
    const url = process.env.MOCK_LOGIN_URL || 'https://auth.openai.com/codex/device';
    const code = process.env.MOCK_LOGIN_CODE || 'ABCD-1234';
    console.log('Follow these steps to sign in with ChatGPT using device code authorization:\\n');
    console.log('1. Open this link in your browser and sign in to your account\\n   ' + url + '\\n');
    console.log('2. Enter this one-time code (expires in 15 minutes)\\n   ' + code + '\\n');
    await sleep(Number(process.env.MOCK_LOGIN_DELAY_MS || '30'));
    if (process.env.MOCK_LOGIN_WRITES_AUTH !== '0') {
      fs.mkdirSync(process.env.CODEX_HOME, { recursive: true });
      fs.writeFileSync(path.join(process.env.CODEX_HOME, 'auth.json'), JSON.stringify({
        auth_mode: 'chatgpt',
        tokens: { access_token: 'mock-access-token-1234567890', refresh_token: 'mock-refresh-token-1234567890' },
      }));
      console.log('Successfully logged in');
      process.exit(0);
    }
    process.exit(1);
  }
  if (args[0] === 'exec') {
    stdin = fs.readFileSync(0, 'utf8');
    log();
    const fail = process.env.MOCK_FAIL_MODE || '';
    if (fail === 'auth') {
      console.log(JSON.stringify({ type: 'turn.failed', message: '401 Unauthorized: not logged in' }));
      process.exit(0);
    }
    if (fail === 'quota') { console.error('Error: 429 Too Many Requests (quota exceeded)'); process.exit(1); }
    if (fail === 'network') { console.error('connect ECONNREFUSED 127.0.0.1:443'); process.exit(1); }
    if (fail === 'sandbox') { console.error('sandbox: operation not permitted'); process.exit(1); }
    if (fail === 'args') { console.error("error: unexpected argument '--ask-for-approval' found"); process.exit(2); }

    const resumeAt = args.indexOf('resume');
    const resumed = resumeAt >= 0;
    const threadId = resumed ? args.at(-2) : (process.env.MOCK_THREAD_ID || '11111111-1111-4111-8111-111111111111');
    const emit = value => console.log(JSON.stringify(value));
    emit({ type: 'thread.started', thread_id: threadId });
    emit({ type: 'turn.started' });
    emit({ type: 'item.started', item: { id: 'cmd-1', type: 'command_execution', command: 'echo hi' } });
    emit({ type: 'item.completed', item: {
      id: 'cmd-1', type: 'command_execution', command: 'echo hi', aggregated_output: 'hi', exit_code: 0,
    } });
    await sleep(Number(process.env.MOCK_SLEEP_MS || '0'));
    if (process.env.MOCK_GIT_COMMIT === '1' && !resumed) {
      fs.writeFileSync(path.join(process.cwd(), 'delivered.txt'), 'delivered by mock codex\\n');
      execFileSync('git', ['add', '-A'], { cwd: process.cwd(), stdio: 'ignore' });
      execFileSync('git', ['commit', '-m', 'mock delivery', '--no-gpg-sign'], { cwd: process.cwd(), stdio: 'ignore' });
    }
    const firstLine = stdin.trim().split(/\\r?\\n/)[0].slice(0, 80);
    emit({ type: 'item.completed', item: { id: 'msg-1', type: 'agent_message', text: 'completed: ' + firstLine } });
    emit({ type: 'turn.completed', usage: { input_tokens: 12, output_tokens: 34 } });
    process.exit(0);
  }
  log();
  console.error('unexpected mock args: ' + args.join(' '));
  process.exit(2);
}
void main();
`;

const samePath = (a, b) => {
  const left = resolve(a);
  const right = resolve(b);
  return process.platform === 'win32' ? left.toLowerCase() === right.toLowerCase() : left === right;
};

function makeMockCli(dir) {
  const mockPath = join(dir, 'mock-codex.mjs');
  writeFileSync(mockPath, MOCK_SOURCE);
  if (process.platform === 'win32') {
    const launcher = join(dir, 'mock-codex.cmd');
    // cmd reads batch files in the active code page. Resolve non-ASCII temp paths at runtime.
    writeFileSync(launcher, `@echo off\r\n"${process.execPath}" "%~dp0mock-codex.mjs" %*\r\n`);
    return launcher;
  }
  const launcher = join(dir, 'mock-codex');
  writeFileSync(launcher, `#!/bin/sh\nexec "${process.execPath}" "${mockPath}" "$@"\n`);
  chmodSync(launcher, 0o755);
  return launcher;
}

function readInvocations(logPath) {
  const text = readFileSync(logPath, 'utf8');
  return text.split(/\r?\n/).filter(Boolean).map(line => JSON.parse(line));
}

function git(args, cwd) {
  const result = spawnSync('git', args, {
    cwd,
    encoding: 'utf8',
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 'Daxe Test', GIT_AUTHOR_EMAIL: 'daxe@example.test',
      GIT_COMMITTER_NAME: 'Daxe Test', GIT_COMMITTER_EMAIL: 'daxe@example.test',
    },
  });
  assert.equal(result.status, 0, `git ${args.join(' ')} failed: ${result.stderr}`);
  return result.stdout.trim();
}

async function waitFor(predicate, label, timeoutMs = 8000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const value = predicate();
    if (value) return value;
    await new Promise(resolve => setTimeout(resolve, 20));
  }
  throw Error('timeout waiting for ' + label);
}

async function waitForReply(state, id, timeoutMs = 10000) {
  const existing = state.chatReplies.find(reply => reply.id === id);
  if (existing) return existing;
  return await new Promise((resolveReply, rejectReply) => {
    const timer = setTimeout(() => {
      state.replyWaiters.delete(id);
      rejectReply(Error('timeout waiting for reply ' + id));
    }, timeoutMs);
    state.replyWaiters.set(id, {
      resolve: value => { clearTimeout(timer); resolveReply(value); },
    });
  });
}

async function freePort() {
  const server = createNetServer();
  await new Promise(resolveListen => server.listen(0, '127.0.0.1', resolveListen));
  const { port } = server.address();
  await new Promise(resolveClose => server.close(resolveClose));
  return port;
}

async function startRelayStub({ key, channel, agentId }) {
  const state = {
    requests: [],
    heartbeats: [],
    polls: [], claims: 0,
    authPolls: [],
    authStatuses: [],
    chatAccepts: [],
    chatHeartbeats: [],
    chatBinds: [],
    chatReplies: [],
    gitCredentials: [],
    reports: [],
    queued: [],
    tasks: [],
    authPending: false,
    replyWaiters: new Map(),
    chatRepliesById: new Map(),
  };
  const server = createServer(async (req, res) => {
    let raw = '';
    for await (const chunk of req) raw += chunk;
    if (req.method !== 'POST' || !/\/api\/agent-worker\/relay\/(?:exchange|direct)$/.test(req.url || '')) {
      res.writeHead(404).end();
      return;
    }
    let payload;
    try { payload = JSON.parse(raw); } catch { res.writeHead(400).end(); return; }
    if (payload.channel !== channel) { res.writeHead(403).end(); return; }
    let frame;
    try { frame = openPacket(key, 'request', payload.packet); } catch { res.writeHead(403).end(); return; }
    state.requests.push({ path: frame.path, body: frame.body });
    let status = 200;
    let data = '{}';
    try {
      const out = await handle(frame.path, frame.body ?? {});
      if (out && typeof out === 'object' && 'status' in out && 'data' in out) {
        status = out.status;
        data = typeof out.data === 'string' ? out.data : JSON.stringify(out.data);
      } else {
        data = JSON.stringify(out ?? {});
      }
    } catch (error) {
      status = error.status || 400;
      data = JSON.stringify({ error: error.message });
    }
    const packet = seal(key, 'response', { id: frame.id, agentId, status, type: 'application/json', data });
    res.writeHead(200, { 'content-type': 'text/plain' });
    res.end(packet);
  });
  function handle(path, body) {
    switch (path) {
      case 'heartbeat':
        state.heartbeats.push(body);
        return { ok: true, agentId, mode: 'presence' };
      case 'auth/poll':
        state.authPolls.push(body);
        return { ok: true };
      case 'auth/status':
        state.authStatuses.push(body);
        return { ok: true };
      case 'chat/poll': {
        state.polls.push(body);
        if (state.authPending) {
          state.authPending = false;
          return { ok: true, message: null, messages: [], authStart: true };
        }
        const messages = state.queued.splice(0);
        return { ok: true, message: messages[0] ?? null, messages };
      }
      case 'chat/accept':
        state.chatAccepts.push(body);
        return { ok: true };
      case 'chat/heartbeat':
        state.chatHeartbeats.push(body);
        return { ok: true };
      case 'chat/bind':
        state.chatBinds.push(body);
        return { ok: true };
      case 'chat/reply': {
        state.chatReplies.push(body);
        state.chatRepliesById.set(body.id, body);
        const waiter = state.replyWaiters.get(body.id);
        if (waiter) {
          state.replyWaiters.delete(body.id);
          waiter.resolve(body);
        }
        return { ok: true };
      }
      case 'claim':
        state.claims++;
        return { task: state.tasks.shift() ?? null };
      case 'git/credential':
        state.gitCredentials.push(body);
        if (state.credential) return { ok: true, ...state.credential };
        return { ok: true, available: false, userName: 'Daxe Test', userEmail: 'daxe@example.test' };
      case 'report':
        state.reports.push(body);
        return { ok: true };
      default:
        return { status: 404, data: '' };
    }
  }
  await new Promise(resolveListen => server.listen(0, '127.0.0.1', resolveListen));
  const { port } = server.address();
  const fetchImpl = (url, init) => {
    const parsed = new URL(String(url));
    if (parsed.hostname === 'relay.test') {
      return fetch(`http://127.0.0.1:${port}${parsed.pathname}${parsed.search}`, init);
    }
    return fetch(url, init);
  };
  return { server, port, state, fetchImpl };
}

function relayFixture() {
  const key = randomBytes(32).toString('base64url');
  const channel = createHash('sha256').update('codex-bridge-test:' + randomBytes(12).toString('hex')).digest('hex');
  const agentId = 'codex-remote-test';
  return { key, channel, agentId };
}

test('Codex CLI args use stdin, resume the thread and only set approval_policy through -c', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'daxe-codex-args-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const logPath = join(dir, 'invocations.jsonl');
  writeFileSync(logPath, '');
  const workspace = join(dir, 'workspace');
  const codexHome = join(dir, 'codex-home');
  mkdirSync(workspace);
  mkdirSync(codexHome);
  const launcher = makeMockCli(dir);
  const config = {
    codexHome, codexBin: launcher, cwd: workspace,
    env: { MOCK_LOG: logPath, OPENAI_API_KEY: '' },
  };

  const fresh = buildCodexExecArgs({
    cwd: workspace, sandbox: 'workspace-write', approvalPolicy: 'on-request', model: 'gpt-5-codex', effort: 'high',
  });
  assert.deepEqual(fresh.slice(0, 2), ['exec', '--json']);
  assert.equal(fresh.at(-1), '-');
  assert.ok(fresh.includes('--sandbox'));
  assert.ok(fresh.includes('workspace-write'));
  assert.ok(fresh.includes('approval_policy=on-request'));
  assert.ok(fresh.includes('model_reasoning_effort=high'));
  assert.equal(fresh.includes('--ask-for-approval'), false);

  const automatic = buildCodexExecArgs({ auto: true, cwd: workspace });
  assert.ok(automatic.includes('danger-full-access'));
  assert.ok(automatic.includes('approval_policy=never'));
  assert.equal(automatic.includes('--ask-for-approval'), false);

  const threadId = '11111111-1111-4111-8111-111111111111';
  const resumed = buildCodexExecArgs({ threadId, cwd: workspace, sandbox: 'read-only', approvalPolicy: 'untrusted' });
  assert.deepEqual(resumed.slice(0, 3), ['exec', 'resume', '--json']);
  assert.deepEqual(resumed.slice(-2), [threadId, '-']);
  assert.ok(resumed.includes('sandbox_mode=read-only'));
  assert.ok(!resumed.includes('--sandbox') && !resumed.includes('-C'));
  assert.equal(resumed.at(-1), '-');
  assert.ok(resumed.includes('approval_policy=untrusted'));
  assert.equal(resumed.includes('--ask-for-approval'), false);
  assert.throws(() => buildCodexExecArgs({ approvalPolicy: 'invalid' }), /approval_policy/);
  assert.deepEqual(parseCodexJsonl('{"type":"ok"}\nnot-json\n'), { events: [{ type: 'ok' }], invalid: 1 });

  const toolEvents = [];
  const threads = [];
  const prompt = '修复这个问题\n第二行内容';
  const result = await runCodexTurn({
    config,
    prompt,
    cwd: workspace,
    sandbox: 'workspace-write',
    approvalPolicy: 'on-request',
    model: 'gpt-5-codex',
    effort: 'high',
    timeoutMs: 15000,
    onThread: id => threads.push(id),
    onTool: event => toolEvents.push(event),
  });
  assert.equal(result.reply, 'completed: 修复这个问题');
  assert.equal(result.threadId, threadId);
  assert.equal(result.replyId, 'msg-1');
  assert.deepEqual(threads, [threadId]);
  assert.ok(result.events.some(event => event.type === 'tool_call'));
  assert.ok(toolEvents.some(event => event.type === 'tool_result'));
  assert.equal(result.usage?.input_tokens, 12);

  let execs = readInvocations(logPath).filter(item => item.args[0] === 'exec');
  assert.equal(execs.length, 1);
  assert.deepEqual(execs[0].args, fresh);
  assert.equal(execs[0].stdin, prompt);
  assert.ok(samePath(execs[0].cwd, workspace));
  assert.ok(samePath(execs[0].codexHome, codexHome));

  const resumedResult = await runCodexTurn({
    config, prompt: '继续完成', cwd: workspace, threadId,
    sandbox: 'read-only', approvalPolicy: 'untrusted', timeoutMs: 15000,
  });
  assert.equal(resumedResult.reply, 'completed: 继续完成');
  assert.equal(resumedResult.threadId, threadId);
  execs = readInvocations(logPath).filter(item => item.args[0] === 'exec');
  assert.equal(execs.length, 2);
  assert.deepEqual(execs[1].args.slice(0, 2), ['exec', 'resume']);
  assert.deepEqual(execs[1].args.slice(-2), [threadId, '-']);
  assert.ok(execs[1].args.includes('approval_policy=untrusted'));
  assert.equal(execs[1].stdin, '继续完成');

  // Failure classification: pure text patterns plus real JSONL/stderr paths.
  const cases = [
    [{ stderr: '401 Unauthorized' }, 'AUTH'],
    [{ stderr: 'Error: 429 Too Many Requests\nquota exceeded' }, 'QUOTA'],
    [{ stderr: 'connect ECONNREFUSED 127.0.0.1:443' }, 'NETWORK'],
    [{ stderr: 'sandbox: operation not permitted' }, 'SANDBOX'],
    [{ stderr: "error: unexpected argument '--ask-for-approval' found" }, 'ARGS'],
  ];
  for (const [input, expected] of cases) assert.equal(classifyCodexFailure(input).code, expected);

  const authFailure = await runCodexTurn({
    config: { ...config, env: { ...config.env, MOCK_FAIL_MODE: 'auth' } },
    prompt: 'fail auth', cwd: workspace, timeoutMs: 15000,
  }).then(() => assert.fail('turn should fail'), error => error);
  assert.equal(authFailure.code, 'AUTH');
  assert.match(authFailure.message, /^AUTH:/);

  for (const [mode, expected] of [['quota', 'QUOTA'], ['network', 'NETWORK'], ['sandbox', 'SANDBOX'], ['args', 'ARGS']]) {
    const failure = await runCodexTurn({
      config: { ...config, env: { ...config.env, MOCK_FAIL_MODE: mode } },
      prompt: 'fail ' + mode, cwd: workspace, timeoutMs: 15000,
    }).then(() => assert.fail('turn should fail'), error => error);
    assert.equal(failure.code, expected, mode + ': ' + failure.message);
    assert.match(failure.message, new RegExp('^' + expected + ':'));
  }
});

test('Device Auth URL whitelist and device-code extraction reject lookalike hosts', () => {
  assert.equal(isAllowedAuthUrl('https://auth.openai.com/codex/device'), true);
  assert.equal(isAllowedAuthUrl('https://chatgpt.com/auth/device'), true);
  for (const bad of [
    'http://auth.openai.com/codex/device',
    'https://auth.openai.com.evil.test/codex/device',
    'https://evil-auth.openai.com/codex/device',
    'https://auth.openai.com@evil.test/codex/device',
    'https://chatgpt.com.evil.test/device',
    'https://evil.test/?next=https://auth.openai.com/codex/device',
    'javascript:alert(1)',
    'https://auth.openai.com:8443/codex/device',
  ]) assert.equal(isAllowedAuthUrl(bad), false, bad);

  const official = [
    'Follow these steps to sign in with ChatGPT using device code authorization:',
    '1. Open this link in your browser and sign in to your account',
    '   https://auth.openai.com/codex/device',
    '2. Enter this one-time code (expires in 15 minutes)',
    '   ABCD-1234',
  ].join('\n');
  assert.deepEqual(parseDeviceAuthOutput(official), {
    authUrl: 'https://auth.openai.com/codex/device',
    userCode: 'ABCD-1234',
    rejectedUrls: [],
  });
  const withEvilDecoy = 'open https://auth.openai.com.evil.test/codex/device\ncode: WXYZ-9876';
  assert.equal(parseDeviceAuthOutput(withEvilDecoy).authUrl, null);
  assert.equal(parseDeviceAuthOutput(withEvilDecoy).userCode, 'WXYZ-9876');
  const mixed = 'ignore https://evil.test/x then https://chatgpt.com/auth/device\nEnter this one-time code: QWER-5678';
  assert.equal(parseDeviceAuthOutput(mixed).authUrl, 'https://chatgpt.com/auth/device');
  assert.equal(parseDeviceAuthOutput(mixed).userCode, 'QWER-5678');
  assert.ok(parseDeviceAuthOutput(mixed).rejectedUrls.includes('https://evil.test/x'));
  const ansi = '\u001b[32mhttps://auth.openai.com/codex/device\u001b[0m\n\u001b[1mcode\u001b[0m ABCD-1234';
  assert.equal(parseDeviceAuthOutput(ansi).authUrl, 'https://auth.openai.com/codex/device');
  assert.equal(parseDeviceAuthOutput(ansi).userCode, 'ABCD-1234');
});

test('probeCodex reports missing/signed-out/signed-in auth states and available models', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'daxe-codex-probe-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const logPath = join(dir, 'invocations.jsonl');
  writeFileSync(logPath, '');
  const codexHome = join(dir, 'codex-home');
  mkdirSync(codexHome);
  const launcher = makeMockCli(dir);
  const base = { codexHome, codexBin: launcher, env: { MOCK_LOG: logPath, OPENAI_API_KEY: '' } };

  const missing = await probeCodex({ ...base, codexBin: join(dir, 'missing-codex') });
  assert.equal(missing.authState, 'missing');
  assert.equal(missing.cliAvailable, false);

  const signedOut = await probeCodex({ ...base, models: ['custom-codex-model'] });
  assert.equal(signedOut.cliAvailable, true);
  assert.equal(signedOut.version, 'codex-cli 0.173.0');
  assert.equal(signedOut.authState, 'signed-out');
  assert.ok(signedOut.models.some(model => model.id === 'custom-codex-model'));

  writeFileSync(join(codexHome, 'auth.json'), JSON.stringify({
    auth_mode: 'chatgpt',
    tokens: { access_token: 'probe-access-token-1234567890', refresh_token: 'probe-refresh-token-1234567890' },
  }));
  const signedIn = await probeCodex(base);
  assert.equal(signedIn.authState, 'signed-in');
  assert.ok(signedIn.models.length > 0);

  const keyHome = join(dir, 'key-home');
  mkdirSync(keyHome);
  const keyIn = await probeCodex({
    codexHome: keyHome, codexBin: launcher,
    env: { MOCK_LOG: logPath, OPENAI_API_KEY: 'sk-test-key' },
  });
  assert.equal(keyIn.authState, 'signed-in');
});

test('Device Auth daemon flow reports pending URL/code then signed-in through the encrypted relay', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'daxe-codex-auth-'));
  const logPath = join(dir, 'invocations.jsonl');
  writeFileSync(logPath, '');
  const codexHome = join(dir, 'codex-home');
  const workspace = join(dir, 'workspace');
  mkdirSync(codexHome);
  mkdirSync(workspace);
  const launcher = makeMockCli(dir);
  const { key, channel, agentId } = relayFixture();
  const { server, state, fetchImpl } = await startRelayStub({ key, channel, agentId });
  const warnings = [];
  const config = {
    channel, key, agentId, cloud: 'https://relay.test', lan: [],
    codexHome, codexBin: launcher, cwd: workspace,
    env: { MOCK_LOG: logPath, MOCK_LOGIN_DELAY_MS: '80', MOCK_LOGIN_CODE: 'ABCD-1234', OPENAI_API_KEY: '' },
  };
  const bridge = createCodexBridge(config, {
    usageFetch: async () => ({ ok: false }),
    sampleResources: simulatedHost(2),
    fetchImpl, env: process.env, pollIntervalMs: 60000, presenceIntervalMs: 60000,
    probeIntervalMs: 60000, heartbeatIntervalMs: 20, activityHeartbeatMinMs: 0,
    loginPollMs: 30, onWarn: message => warnings.push(message),
  });
  t.after(async () => {
    await new Promise(resolveDelay => setTimeout(resolveDelay, 250));
    await bridge.stop();
    await new Promise(resolveClose => server.close(resolveClose));
    rmSync(dir, { recursive: true, force: true, maxRetries: 30, retryDelay: 100 });
  });

  assert.equal(bridge.authInfo.authState, 'missing');
  await bridge.tick();
  assert.equal(bridge.authInfo.authState, 'signed-out');
  assert.ok(state.heartbeats.some(body => body.authState === 'signed-out'));

  state.authPending = true;
  await bridge.tick();
  assert.equal(state.polls.at(-1).resources.pressure, 'memory');
  assert.equal(state.polls.at(-1).busy, true);
  assert.equal(state.claims, 0);
  const pending = await waitFor(
    () => state.authStatuses.find(item => item.state === 'pending'),
    'pending auth status',
  );
  assert.equal(pending.authUrl, 'https://auth.openai.com/codex/device');
  assert.equal(pending.userCode, 'ABCD-1234');
  assert.equal(pending.authState, undefined);

  const signedIn = await waitFor(
    () => state.authStatuses.find(item => item.state === 'signed-in'),
    'signed-in auth status',
  );
  assert.equal(signedIn.authState, 'signed-in');
  await waitFor(() => state.heartbeats.some(body => body.authState === 'signed-in'), 'signed-in heartbeat');
  assert.equal(state.heartbeats.some(body => body.authUrl && body.userCode), true);
  assert.equal(bridge.pendingAuth, null);
  assert.ok(existsSync(join(codexHome, 'auth.json')));
  assert.equal(state.authStatuses.some(item => item.state === 'failed'), false);
  assert.equal(warnings.some(message => message.includes('mock-access-token')), false);
  const login = readInvocations(logPath).find(item => item.args[0] === 'login' && item.args[1] === '--device-auth');
  assert.ok(login);
  assert.ok(samePath(login.codexHome, codexHome));
});

test('Device Auth rejects a non-whitelisted URL and never reports it upstream', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'daxe-codex-auth-bad-'));
  const logPath = join(dir, 'invocations.jsonl');
  writeFileSync(logPath, '');
  const codexHome = join(dir, 'codex-home');
  const workspace = join(dir, 'workspace');
  mkdirSync(codexHome);
  mkdirSync(workspace);
  const launcher = makeMockCli(dir);
  const { key, channel, agentId } = relayFixture();
  const { server, state, fetchImpl } = await startRelayStub({ key, channel, agentId });
  const config = {
    channel, key, agentId, cloud: 'https://relay.test', lan: [],
    codexHome, codexBin: launcher, cwd: workspace,
    env: {
      MOCK_LOG: logPath, MOCK_LOGIN_DELAY_MS: '10', MOCK_LOGIN_WRITES_AUTH: '0',
      MOCK_LOGIN_URL: 'https://evil.example/codex/device', MOCK_LOGIN_CODE: 'EVIL-0000',
      OPENAI_API_KEY: '',
    },
  };
  const bridge = createCodexBridge(config, {
    usageFetch: async () => ({ ok: false }),
    sampleResources: simulatedHost(),
    fetchImpl, env: process.env, pollIntervalMs: 60000, presenceIntervalMs: 60000,
    probeIntervalMs: 60000, loginPollMs: 20, onWarn: () => {},
  });
  t.after(async () => {
    await bridge.stop();
    await new Promise(resolveClose => server.close(resolveClose));
    rmSync(dir, { recursive: true, force: true, maxRetries: 30, retryDelay: 100 });
  });
  await bridge.tick();
  state.authPending = true;
  await bridge.tick();
  const failed = await waitFor(
    () => state.authStatuses.find(item => item.state === 'failed'),
    'failed auth status',
  );
  assert.match(failed.error, /白名单/);
  assert.equal(state.authStatuses.some(item => item.state === 'pending'), false);
  assert.equal(state.authStatuses.some(item => item.authUrl || item.userCode), false);
  assert.equal(state.heartbeats.some(body => body.authUrl || body.userCode), false);
  assert.equal(bridge.pendingAuth, null);
  assert.equal(existsSync(join(codexHome, 'auth.json')), false);
});

test('--login terminal fallback runs codex login --device-auth with the configured CODEX_HOME', t => {
  const dir = mkdtempSync(join(tmpdir(), 'daxe-codex-login-cli-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const logPath = join(dir, 'invocations.jsonl');
  writeFileSync(logPath, '');
  const codexHome = join(dir, 'codex-home');
  mkdirSync(codexHome);
  const launcher = makeMockCli(dir);
  const configPath = join(dir, 'codex-remote.json');
  writeFileSync(configPath, JSON.stringify({
    codexHome, codexBin: launcher,
    env: { MOCK_LOG: logPath, MOCK_LOGIN_DELAY_MS: '5' },
  }));
  const bridgePath = resolve(import.meta.dirname, 'codex-remote-bridge.mjs');
  const result = spawnSync(process.execPath, [bridgePath, '--login', '--config', configPath], {
    encoding: 'utf8', timeout: 15000, env: { ...process.env },
  });
  assert.equal(result.status, 0, result.stderr || result.stdout);
  assert.ok(existsSync(join(codexHome, 'auth.json')));
  const login = readInvocations(logPath).find(item => item.args[0] === 'login');
  assert.deepEqual(login.args, ['login', '--device-auth']);
  assert.ok(samePath(login.codexHome, codexHome));
});

test('managed config.toml and AGENTS.md blocks are idempotent and preserve user content', t => {
  const dir = mkdtempSync(join(tmpdir(), 'daxe-codex-config-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const codexHome = join(dir, 'codex-home');
  mkdirSync(codexHome);
  const configPath = join(codexHome, 'config.toml');
  const agentsPath = join(codexHome, 'AGENTS.md');
  const userToml = 'model = "gpt-5-codex"\n\n# user settings\n[mcp_servers.other]\nurl = "http://127.0.0.1:9999/mcp"\n';
  const userAgents = '# 我的规则\n\n- 保留用户内容\n';
  writeFileSync(configPath, userToml);
  writeFileSync(agentsPath, userAgents);
  const mcpKey = 'm'.repeat(43);
  const config = { codexHome, mcpPort: 38291, mcpKey };

  const first = ensureCodexManagedConfig(config);
  assert.equal(first.changed.length, 2);
  const toml1 = readFileSync(configPath, 'utf8');
  const agents1 = readFileSync(agentsPath, 'utf8');
  assert.ok(toml1.startsWith(userToml.trimEnd()));
  assert.ok(toml1.includes('[mcp_servers.other]'));
  assert.ok(toml1.includes('[mcp_servers.daxe]'));
  assert.ok(toml1.includes('url = "http://127.0.0.1:38291/mcp"'));
  assert.ok(toml1.includes(`http_headers = { Authorization = "Bearer ${mcpKey}" }`));
  assert.ok(agents1.startsWith(userAgents.trimEnd()));
  assert.ok(agents1.includes('<!-- daxe-mcp-routing:start -->'));
  assert.ok(agents1.includes('<!-- daxe-mcp-routing:end -->'));
  assert.ok(agents1.includes('read_agent_session'));
  assert.ok(agents1.includes('dispatch_issue_to_agent'));

  const second = ensureCodexManagedConfig(config);
  assert.equal(second.changed.length, 0);
  assert.equal(readFileSync(configPath, 'utf8'), toml1);
  assert.equal(readFileSync(agentsPath, 'utf8'), agents1);

  const nextKey = 'n'.repeat(43);
  ensureCodexManagedConfig({ ...config, mcpPort: 39999, mcpKey: nextKey });
  const toml2 = readFileSync(configPath, 'utf8');
  assert.equal((toml2.match(/\[mcp_servers\.daxe\]/g) || []).length, 1);
  assert.equal((toml2.match(/BEGIN Daxe MCP \(managed\)/g) || []).length, 1);
  assert.ok(toml2.includes('http://127.0.0.1:39999/mcp'));
  assert.ok(toml2.includes(`Bearer ${nextKey}`));
  assert.equal(toml2.includes(`Bearer ${mcpKey}`), false);
  assert.ok(toml2.includes('[mcp_servers.other]'));
  assert.ok(toml2.startsWith(userToml.trimEnd()));
  assert.equal(readFileSync(agentsPath, 'utf8'), agents1);

  const badHome = join(dir, 'bad-home');
  mkdirSync(badHome);
  writeFileSync(join(badHome, 'config.toml'), '[mcp_servers.daxe]\nurl = "http://example.test/mcp"\n');
  assert.throws(() => ensureCodexManagedConfig({ codexHome: badHome, mcpPort: 38291, mcpKey }),
    /未受管的 \[mcp_servers\.daxe\]/);
  assert.throws(
    () => upsertManagedBlock('# BEGIN Daxe MCP (managed)\nx\n', '# BEGIN Daxe MCP (managed)', '# END Daxe MCP (managed)', 'y'),
    /标记不完整/,
  );
});

test('Relay v4 envelope is direction-bound and falls back from LAN to HTTPS exchange', async () => {
  const key = randomBytes(32).toString('base64url');
  const channel = createHash('sha256').update('relay-test').digest('hex');
  const agentId = 'agent-relay';
  const frame = { id: 'id-1', agentId, at: Date.now(), path: 'heartbeat', body: { hello: 'secret' } };
  const packet = seal(key, 'request', frame);
  assert.deepEqual(openPacket(key, 'request', packet), frame);
  assert.throws(() => openPacket(key, 'response', packet));
  const tampered = packet.slice(0, -2) + (packet.endsWith('aa') ? 'bb' : 'aa');
  assert.throws(() => openPacket(key, 'request', tampered));

  const calls = [];
  const fakeFetch = async (url, init) => {
    calls.push({ url, body: init.body });
    assert.equal(init.body.includes(key), false);
    const payload = JSON.parse(init.body);
    assert.equal(payload.channel, channel);
    const request = openPacket(key, 'request', payload.packet);
    if (url.startsWith('http://192.168.1.5')) throw Error('LAN down');
    const responsePacket = seal(key, 'response', {
      id: request.id, agentId, status: 200, data: JSON.stringify({ ok: true }),
    });
    return new Response(responsePacket, { status: 200 });
  };
  const config = {
    channel, key, agentId, cloud: 'https://relay.example',
    lan: ['http://192.168.1.5:5181'],
  };
  const response = await forward(config, 'heartbeat', {}, fakeFetch);
  assert.equal(response.status, 200);
  assert.equal(JSON.parse(response.data).ok, true);
  assert.deepEqual(calls.map(call => new URL(call.url).pathname), [
    '/api/agent-worker/relay/direct',
    '/api/agent-worker/relay/exchange',
  ]);
});

test('local MCP proxy enforces loopback Host, bearer mcpKey, POST and /mcp', async t => {
  const port = await freePort();
  const mcpKey = 'k'.repeat(43);
  const calls = [];
  const server = startMcpProxy({ mcpPort: port, mcpKey }, async (config, path, body) => {
    calls.push({ path, body });
    return { status: 200, type: 'application/json', data: '{"ok":true}' };
  });
  await new Promise((resolveListen, rejectListen) => {
    server.once('listening', resolveListen);
    server.once('error', rejectListen);
  });
  t.after(() => closeServer(server));
  const url = `http://127.0.0.1:${port}/mcp`;
  const wrong = await fetch(url, {
    method: 'POST', headers: { authorization: 'Bearer wrong', 'content-type': 'application/json' }, body: '{}',
  });
  assert.equal(wrong.status, 403);
  await wrong.text();
  const ok = await fetch(url, {
    method: 'POST',
    headers: { authorization: 'Bearer ' + mcpKey, 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
  });
  assert.equal(ok.status, 200);
  assert.equal(await ok.text(), '{"ok":true}');
  assert.equal(calls.length, 1);
  assert.equal(calls[0].path, 'mcp');
  const get = await fetch(url, { method: 'GET', headers: { authorization: 'Bearer ' + mcpKey } });
  assert.equal(get.status, 405);
  await get.text();
});

test('remote chat delivers through an isolated patrol worktree, resumes and sends 20s-style heartbeats', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'daxe-codex-git-'));
  const origin = join(dir, 'origin.git');
  const seed = join(dir, 'seed');
  const worktreeRoot = join(dir, 'patrol');
  const codexHome = join(dir, 'codex-home');
  const workspace = join(dir, 'workspace');
  mkdirSync(origin);
  mkdirSync(seed);
  mkdirSync(codexHome);
  mkdirSync(workspace);
  git(['init', '--bare', origin], dir);
  git(['init'], seed);
  writeFileSync(join(seed, 'README.md'), 'seed\n');
  git(['add', '-A'], seed);
  git(['commit', '-m', 'seed'], seed);
  git(['branch', '-M', 'dev'], seed);
  git(['remote', 'add', 'origin', origin], seed);
  git(['push', 'origin', 'dev'], seed);
  git(['--git-dir', origin, 'symbolic-ref', 'HEAD', 'refs/heads/dev'], dir);
  const base = git(['rev-parse', 'HEAD'], seed);

  const logPath = join(dir, 'invocations.jsonl');
  writeFileSync(logPath, '');
  const launcher = makeMockCli(dir);
  const { key, channel, agentId } = relayFixture();
  const { server, state, fetchImpl } = await startRelayStub({ key, channel, agentId });
  const warnings = [];
  const config = {
    channel, key, agentId, cloud: 'https://relay.test', lan: [],
    codexHome, codexBin: launcher, cwd: workspace, worktreeRoot, maxConcurrency: 2,
    env: {
      MOCK_LOG: logPath, MOCK_THREAD_ID: '11111111-1111-4111-8111-111111111111',
      MOCK_GIT_COMMIT: '1', MOCK_SLEEP_MS: '140',
      GIT_AUTHOR_NAME: 'Daxe Test', GIT_AUTHOR_EMAIL: 'daxe@example.test',
      GIT_COMMITTER_NAME: 'Daxe Test', GIT_COMMITTER_EMAIL: 'daxe@example.test',
      OPENAI_API_KEY: '',
    },
  };
  const bridge = createCodexBridge(config, {
    usageFetch: async () => ({ ok: false }),
    sampleResources: simulatedHost(),
    fetchImpl, env: process.env, heartbeatIntervalMs: 30, activityHeartbeatMinMs: 0,
    pollIntervalMs: 60000, presenceIntervalMs: 60000, probeIntervalMs: 60000,
    loginPollMs: 60000, onWarn: message => warnings.push(message),
  });
  t.after(async () => {
    await bridge.stop();
    await new Promise(resolveClose => server.close(resolveClose));
    rmSync(dir, { recursive: true, force: true, maxRetries: 30, retryDelay: 100 });
  });
  assert.equal(HEARTBEAT_INTERVAL_MS, 20000);
  assert.equal(bridge.heartbeatIntervalMs, 30);

  writeFileSync(join(codexHome, 'auth.json'), JSON.stringify({ OPENAI_API_KEY: 'mock-only' }));
  const branch = 'patrol/tan-99999-isolated';
  const remoteUrl = origin.replaceAll('\\', '/');
  state.queued.push({
    id: 'rout-git-1', sessionId: 'session-remote-git',
    prompt: '修复并提交这个变更', remoteGit: { remoteUrl, base, branch },
  });
  await bridge.tick();
  const reply = await waitForReply(state, 'rout-git-1', 60000);
  assert.equal(reply.error, undefined);
  assert.match(reply.reply, /^completed: 修复并提交这个变更/);
  assert.equal(reply.sessionId, 'session-remote-git');
  await waitFor(() => bridge.activeSessions.size === 0, 'first turn cleanup');

  const deliveredSha = git(['--git-dir', origin, 'rev-parse', `refs/heads/${branch}`], dir);
  assert.notEqual(deliveredSha, base);
  assert.match(git(['--git-dir', origin, 'ls-tree', '-r', '--name-only', branch], dir), /delivered\.txt/);
  assert.equal(git(['--git-dir', origin, 'log', '-1', '--format=%s', branch], dir), 'mock delivery');
  assert.equal(existsSync(join(seed, 'delivered.txt')), false);

  let execs = readInvocations(logPath).filter(item => item.args[0] === 'exec');
  assert.equal(execs.length, 1);
  assert.equal(execs[0].stdin, '修复并提交这个变更');
  assert.equal(samePath(execs[0].cwd, workspace), false);
  assert.match(execs[0].cwd.replaceAll('\\', '/'), /\/worktrees\//);
  assert.ok(samePath(execs[0].codexHome, codexHome));
  assert.equal(execs[0].args.includes('--sandbox'), true);
  assert.equal(execs[0].args.includes('workspace-write'), true, 'manual turn follows bridge config default');

  const heartbeats = state.chatHeartbeats.filter(item => item.id === 'rout-git-1');
  assert.ok(heartbeats.length >= 2, `expected multiple heartbeats, got ${heartbeats.length}`);
  assert.ok(heartbeats.some(item => item.activity === 'tool'), 'tool activity must be marked');
  assert.ok(state.chatAccepts.some(item => item.id === 'rout-git-1'));
  const bind = state.chatBinds.find(item => item.id === 'rout-git-1');
  assert.equal(bind?.nativeId, '11111111-1111-4111-8111-111111111111');
  // Second turn on the same Daxe session resumes the bound Codex thread.
  state.queued.push({
    id: 'rout-git-2', sessionId: 'session-remote-git', prompt: '继续补充',
    nativeId: bind.nativeId, model: 'gpt-5-codex',
  });
  await bridge.tick();
  const reply2 = await waitForReply(state, 'rout-git-2', 60000);
  assert.match(reply2.reply, /^completed: 继续补充/);
  await waitFor(() => bridge.activeSessions.size === 0, 'second turn cleanup');
  execs = readInvocations(logPath).filter(item => item.args[0] === 'exec');
  assert.equal(execs.length, 2);
  assert.deepEqual(execs[1].args.slice(0, 2), ['exec', 'resume']);
  assert.deepEqual(execs[1].args.slice(-2), [bind.nativeId, '-']);
  assert.ok(execs[1].args.includes('gpt-5-codex'));
  assert.equal(execs[1].stdin, '继续补充');
  const heartbeatCounts = state.chatHeartbeats.length;
  await new Promise(resolveDelay => setTimeout(resolveDelay, 150));
  assert.equal(state.chatHeartbeats.length, heartbeatCounts, 'heartbeat timers must stop after the turn');

  await assert.rejects(
    () => prepareRemoteWorktree({ remoteUrl, base, branch: 'main' }, { root: worktreeRoot }),
    /patrol\//,
  );
  assert.equal(warnings.some(message => message.includes('mock-access-token')), false);
});

test('git/credential is fetched over the encrypted relay and passed to git credential approve', async t => {
  const { key, channel, agentId } = relayFixture();
  const { server, state, fetchImpl } = await startRelayStub({ key, channel, agentId });
  t.after(async () => {
    await new Promise(resolveClose => server.close(resolveClose));
  });
  state.credential = {
    available: true,
    protocol: 'https',
    host: 'gitee.test',
    path: 'team/repo.git',
    username: 'oauth2',
    password: 'git-password-secret',
    userName: 'Daxe Bot',
    userEmail: 'bot@example.test',
  };
  const gitCalls = [];
  const runGitImpl = async (args, options = {}) => {
    gitCalls.push({ args, options });
    if (args[0] === 'config' && args.includes('--get')) return '';
    return '';
  };
  const config = { channel, key, agentId, cloud: 'https://relay.test', lan: [] };
  await ensureRemoteGitCredential(config, 'https://gitee.test/team/repo.git', { fetchImpl, runGitImpl });
  assert.deepEqual(state.gitCredentials, [{ remoteUrl: 'https://gitee.test/team/repo.git' }]);
  const approve = gitCalls.find(call => call.args[0] === 'credential' && call.args[1] === 'approve');
  assert.ok(approve);
  assert.match(approve.options.input, /^protocol=https$/m);
  assert.match(approve.options.input, /^host=gitee\.test$/m);
  assert.match(approve.options.input, /^password=git-password-secret$/m);
  assert.ok(gitCalls.some(call => call.args[0] === 'config' && call.args.at(-2) === 'user.name' && call.args.at(-1) === 'Daxe Bot'));
  assert.ok(gitCalls.some(call => call.args[0] === 'config' && call.args.at(-2) === 'user.email' && call.args.at(-1) === 'bot@example.test'));
});

test('Codex remote quota reports only safe identity and usage, 401 invalidates login', async (t) => {
  const { codexAccountUsage } = await import('./codex-remote-bridge.mjs');
  const dir = mkdtempSync(join(tmpdir(), 'daxe-quota-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const claims = Buffer.from(JSON.stringify({ email: 'dev@example.org' })).toString('base64url');
  writeFileSync(join(dir, 'auth.json'), JSON.stringify({ tokens: {
    access_token: 'mock-secret', id_token: 'x.' + claims + '.z', refresh_token: 'mock-refresh',
  } }));
  const usage = await codexAccountUsage(dir, async () => Response.json({
    plan_type: 'plus', rate_limit: { primary_window: { used_percent: 21 }, secondary_window: { used_percent: 50 } },
  }));
  assert.equal(usage.accountEmail, 'dev@example.org');
  assert.equal(usage.primary.remainingPercent, 79);
  assert.equal(usage.secondary.remainingPercent, 50);
  assert.doesNotMatch(JSON.stringify(usage), /mock-|_token/);
  assert.equal(await codexAccountUsage(dir, async () => new Response('', { status: 401 })), null);
});

test('Codex remote handles native token_count windows and weekly-only subscriptions', async () => {
  const { codexQuotaWindows } = await import('./codex-remote-bridge.mjs');
  const weekly = codexQuotaWindows({ primary_window: { used_percent: '5', limit_window_seconds: 604800 } });
  assert.equal(weekly.secondary.remainingPercent, 95);
  assert.equal(weekly.primary, undefined);
  const pair = codexQuotaWindows({ primary: { used_percent: 100, window_minutes: 300 },
    secondary: { usedPercent: 1, windowDurationMins: 10080 } });
  assert.equal(pair.primary.remainingPercent, 0);
  assert.equal(pair.secondary.remainingPercent, 99);
});
