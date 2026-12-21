import { simulatedHost } from './bridge-load-fixture.mjs';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';

import {
  ACTIVITY_HEARTBEAT_MS,
  GEMINI_MANAGED_END,
  GEMINI_MANAGED_START,
  buildAgyUserMessageLine,
  classifyAgyFailure,
  configureAntigravityMcp,
  createAntigravityBridge,
  extractGoogleAuthUrl,
  handleAuthStart,
  openPacket,
  parseAgyModels,
  probeAgyRuntime,
  runAgyTurn,
  seal,
} from './antigravity-remote-bridge.mjs';

function writeMockAgy(dir) {
  const script = join(dir, 'mock-agy.mjs');
  const logFile = join(dir, 'agy-log.jsonl');
  const lines = [
    "import { appendFileSync, writeFileSync } from 'node:fs';",
    "import { spawnSync } from 'node:child_process';",
    'const args = process.argv.slice(2);',
    "const log = process.env.MOCK_AGY_LOG || '';",
    "const append = value => { if (log) appendFileSync(log, JSON.stringify(value) + '\\n'); };",
    "if (args.includes('--version')) { process.stdout.write('1.5.27\\n'); process.exit(0); }",
    "if (args[0] === 'models') {",
    "  if (process.env.MOCK_AGY_AUTH === 'out') { process.stderr.write('Error: HTTP 401 Unauthorized: not logged in\\n'); process.exit(1); }",
    "  process.stdout.write('model-a\\tModel A\\nmodel-b\\tModel B\\n');",
    '  process.exit(0);',
    '}',
    "if (args[0] === 'login') {",
    "  if (process.env.MOCK_AGY_LOGIN_MODE === 'evil') {",
    "    process.stdout.write('Visit https://accounts.google.com.evil.example/o/oauth2/auth?x=1\\n');",
    '  } else {',
    "    process.stderr.write('Authentication required. Please visit the URL to log in: https://accounts.google.com/o/oauth2/auth?client_id=daxe&state=abc\\n');",
    '  }',
    '  process.exit(0);',
    '}',
    "let raw = '';",
    "process.stdin.on('data', chunk => { raw += chunk; });",
    "process.stdin.on('end', () => {",
    '  append({ argv: args, stdin: raw, cwd: process.cwd() });',
    "  const prompt = JSON.parse(raw.trim().split('\\n')[0]).message.content;",
    "  const conversationArg = args.includes('--conversation') ? args[args.indexOf('--conversation') + 1] : null;",
    "  const conversation = conversationArg || '11111111-1111-4111-8111-111111111111';",
    "  const out = value => process.stdout.write(JSON.stringify(value) + '\\n');",
    "  const finish = () => {",
    "    if (prompt.includes('SOFT_REFUSE')) {",
    "      out({ event: 'init', conversation_id: conversation });",
    "      out({ event: 'result', result: { conversation_id: conversation, status: 'ERROR', error: 'tool call rejected: approval required' } });",
    "    } else if (prompt.includes('CANCEL')) {",
    "      out({ event: 'result', result: { conversation_id: conversation, status: 'CANCELED' } });",
    "    } else if (prompt.includes('LOWERCASE')) {",
    "      out({ event: 'result', result: { conversation_id: conversation, status: 'success', response: 'ok' } });",
    "    } else if (prompt.includes('GIT_DELIVERY')) {",
    "      writeFileSync('delivery.txt', 'done\\n');",
    "      spawnSync('git', ['add', 'delivery.txt'], { cwd: process.cwd(), stdio: 'ignore' });",
    "      spawnSync('git', ['-c', 'user.name=Daxe Test', '-c', 'user.email=test@example.com', 'commit', '-m', 'mock delivery'], { cwd: process.cwd(), stdio: 'ignore' });",
    "      out({ event: 'init', conversation_id: conversation });",
    "      out({ event: 'step_update', step_update: { step_index: 1, step_type: 'agent_response', text_delta: 'delivered' } });",
    "      out({ event: 'result', result: { conversation_id: conversation, status: 'SUCCESS', response: 'delivered' } });",
    '    } else {',
    "      out({ event: 'init', conversation_id: conversation });",
    "      out({ event: 'step_update', step_update: { step_index: 1, step_type: 'agent_response', text_delta: 'OK ' } });",
    "      out({ event: 'step_update', step_update: { step_index: 2, step_type: 'agent_response', text_delta: 'done' } });",
    "      out({ event: 'result', result: { conversation_id: conversation, status: 'SUCCESS', response: 'OK done' } });",
    '    }',
    '  };',
    "  if (prompt.includes('SLOW')) setTimeout(finish, 180); else finish();",
    '});',
  ];
  writeFileSync(script, `${lines.join('\n')}\n`);
  return { script, logFile };
}

function readLog(logFile) {
  return readFileSync(logFile, 'utf8').split(/\r?\n/).filter(Boolean).map(line => JSON.parse(line));
}

async function startFakeRelay(config, handler) {
  const requests = [];
  const server = createServer(async (req, res) => {
    let raw = '';
    for await (const chunk of req) raw += chunk;
    try {
      const parsed = JSON.parse(raw);
      assert.equal(parsed.channel, config.channel);
      const packet = openPacket(config.key, 'request', parsed.packet);
      requests.push({ path: packet.path, body: packet.body });
      const responseBody = await handler(packet.path, packet.body, packet);
      const envelope = {
        id: packet.id,
        agentId: config.agentId,
        status: 200,
        type: 'application/json',
        data: JSON.stringify(responseBody ?? {}),
      };
      res.writeHead(200, { 'content-type': 'text/plain' });
      res.end(seal(config.key, 'response', envelope));
    } catch (error) {
      res.writeHead(500);
      res.end(String(error?.message ?? error));
    }
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  return {
    origin: `http://127.0.0.1:${address.port}`,
    requests,
    close: () => new Promise(resolve => {
      server.close(resolve);
      server.closeAllConnections?.();
    }),
  };
}

function fetchViaRelay(origin) {
  return (url, init) => {
    const target = new URL(String(url));
    return fetch(origin + target.pathname + target.search, init);
  };
}

function makeRelayConfig(dir, script, logFile) {
  return {
    agentId: 'agent-ag',
    channel: 'a'.repeat(64),
    key: Buffer.alloc(32, 7).toString('base64url'),
    mcpKey: Buffer.alloc(32, 9).toString('base64url'),
    mcpPort: 0,
    cloud: null,
    lan: ['http://192.168.1.9:5181'],
    homeDir: dir,
    binary: process.execPath,
    binaryArgs: [script],
    env: { MOCK_AGY_LOG: logFile },
  };
}

test('agy: stdin NDJSON only, terminal result.status is authoritative, conversation resumes by flag', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'daxe-agy-turn-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const { script, logFile } = writeMockAgy(dir);
  const base = {
    binary: process.execPath,
    binaryArgs: [script],
    env: { MOCK_AGY_LOG: logFile },
    cwd: dir,
  };

  const refused = await runAgyTurn({ ...base, prompt: 'SOFT_REFUSE please', permission: 'workspace-write' });
  assert.equal(refused.exitCode, 0, 'mock exits 0 even on soft refusal');
  assert.equal(refused.ok, false);
  assert.equal(refused.status, 'ERROR');
  assert.equal(refused.failure.code, 'SANDBOX');
  assert.ok(refused.args.includes('--mode'));
  assert.equal(refused.args[refused.args.indexOf('--mode') + 1], 'accept-edits');
  assert.ok(!refused.args.some(arg => arg.includes('SOFT_REFUSE')), 'prompt must never enter argv');

  const cancelled = await runAgyTurn({ ...base, prompt: 'CANCEL', permission: 'danger-full-access' });
  assert.equal(cancelled.exitCode, 0);
  assert.equal(cancelled.ok, false);
  assert.equal(cancelled.failure.code, 'CANCELED');
  assert.ok(cancelled.args.includes('--dangerously-skip-permissions'));

  const first = await runAgyTurn({ ...base, prompt: 'FIRST turn', permission: 'workspace-write' });
  assert.equal(first.ok, true);
  assert.equal(first.exitCode, 0);
  assert.equal(first.status, 'SUCCESS');
  assert.equal(first.reply, 'OK done');
  const conversationId = first.conversationId;
  assert.match(conversationId, /^[0-9a-f-]{36}$/i);

  const second = await runAgyTurn({ ...base, prompt: 'SECOND turn', conversationId });
  assert.equal(second.ok, true);
  assert.equal(second.conversationId, conversationId);
  assert.equal(second.args[second.args.indexOf('--conversation') + 1], conversationId);

  const lower = await runAgyTurn({ ...base, prompt: 'LOWERCASE' });
  assert.equal(lower.ok, true, 'lowercase success is accepted');
  assert.equal(lower.status, 'success');

  const log = readLog(logFile);
  const firstRecord = log.find(entry => entry.stdin.includes('FIRST turn'));
  assert.ok(firstRecord);
  assert.equal(firstRecord.stdin, buildAgyUserMessageLine('FIRST turn'));
  assert.ok(!firstRecord.argv.join(' ').includes('FIRST turn'));
  assert.deepEqual(firstRecord.argv.slice(0, 4), ['--input-format', 'stream-json', '--output-format', 'stream-json']);
  const secondRecord = log.find(entry => entry.stdin.includes('SECOND turn'));
  assert.ok(secondRecord);
  assert.equal(secondRecord.argv[secondRecord.argv.indexOf('--conversation') + 1], conversationId);

  assert.equal(classifyAgyFailure({ error: new Error('quota exhausted') }).code, 'QUOTA');
  assert.equal(classifyAgyFailure({ stderr: 'HTTP 401 Unauthorized' }).code, 'AUTH');
  assert.equal(classifyAgyFailure({ stderr: 'HTTP 403 Forbidden' }).code, 'PERMISSION');
  assert.equal(classifyAgyFailure({ stderr: 'read-only file system sandbox denied' }).code, 'SANDBOX');
});

test('mcp_config.json is merged non-destructively and GEMINI.md managed block is idempotent', t => {
  const home = mkdtempSync(join(tmpdir(), 'daxe-agy-mcp-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const configPath = join(home, '.gemini', 'antigravity', 'mcp_config.json');
  const geminiPath = join(home, '.gemini', 'GEMINI.md');
  mkdirSync(join(home, '.gemini', 'antigravity'), { recursive: true });
  writeFileSync(configPath, JSON.stringify({
    theme: 'dark',
    mcpServers: {
      other: { serverUrl: 'https://example.test/mcp', headers: { Authorization: 'Bearer keep-me' } },
      daxe: { serverUrl: 'http://127.0.0.1:1/mcp', headers: { Authorization: 'Bearer old' } },
    },
  }, null, 2));
  writeFileSync(geminiPath, '# My Notes\n\nKeep this user section.\n');
  const mcpKey = Buffer.alloc(32, 3).toString('base64url');

  const first = configureAntigravityMcp({ homeDir: home, mcpPort: 32123, mcpKey });
  assert.equal(first.changed, true);
  const merged = JSON.parse(readFileSync(configPath, 'utf8'));
  assert.equal(merged.theme, 'dark');
  assert.deepEqual(merged.mcpServers.other, { serverUrl: 'https://example.test/mcp', headers: { Authorization: 'Bearer keep-me' } });
  assert.equal(merged.mcpServers.daxe.serverUrl, 'http://127.0.0.1:32123/mcp');
  assert.equal(merged.mcpServers.daxe.headers.Authorization, `Bearer ${mcpKey}`);
  assert.equal(merged.mcpServers.daxe.disabled, false);
  const configText = readFileSync(configPath, 'utf8');
  const geminiText = readFileSync(geminiPath, 'utf8');
  assert.match(geminiText, /Keep this user section\./);
  assert.equal(geminiText.split(GEMINI_MANAGED_START).length - 1, 1);
  assert.equal(geminiText.split(GEMINI_MANAGED_END).length - 1, 1);
  assert.match(geminiText, /Daxe MCP 路由规则/);
  assert.match(geminiText, /http:\/\/127\.0\.0\.1:32123\/mcp/);

  const second = configureAntigravityMcp({ homeDir: home, mcpPort: 32123, mcpKey });
  assert.equal(second.changed, false);
  assert.equal(readFileSync(configPath, 'utf8'), configText);
  assert.equal(readFileSync(geminiPath, 'utf8'), geminiText);
});

test('auth probe reports missing/signed-out/signed-in and auth/start only exposes whitelisted Google URL', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'daxe-agy-auth-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const { script, logFile } = writeMockAgy(dir);
  const base = {
    binary: process.execPath,
    binaryArgs: [script],
    env: { MOCK_AGY_LOG: logFile },
    cwd: dir,
  };
  const signedIn = await probeAgyRuntime({ ...base, env: { ...base.env, MOCK_AGY_AUTH: 'in' } });
  assert.equal(signedIn.authState, 'signed-in');
  assert.equal(signedIn.version, '1.5.27');
  assert.deepEqual(signedIn.models.map(model => model.id), ['model-a', 'model-b']);
  assert.equal(signedIn.models[0].label, 'Model A');
  assert.equal(signedIn.models[0].efforts.length, 5);
  assert.equal(signedIn.efforts.length, 5);

  const signedOut = await probeAgyRuntime({ ...base, env: { ...base.env, MOCK_AGY_AUTH: 'out' } });
  assert.equal(signedOut.authState, 'signed-out');
  const missing = await probeAgyRuntime({ ...base, binary: join(dir, 'not-installed-agy.exe') });
  assert.equal(missing.authState, 'missing');
  assert.equal(missing.binary, null);

  assert.deepEqual(parseAgyModels('m1\tModel 1\nm2\tModel 2\n').map(model => model.id), ['m1', 'm2']);
  assert.equal(
    extractGoogleAuthUrl('Visit https://accounts.google.com/o/oauth2/auth?client_id=abc&state=1 now'),
    'https://accounts.google.com/o/oauth2/auth?client_id=abc&state=1',
  );
  assert.equal(extractGoogleAuthUrl('https://accounts.google.com.evil.example/o/oauth2/auth'), null);
  assert.equal(extractGoogleAuthUrl('http://accounts.google.com/o/oauth2/auth'), null);

  const started = await handleAuthStart({
    ...base,
    env: { ...base.env, MOCK_AGY_AUTH: 'out', MOCK_AGY_LOGIN_MODE: 'good' },
  });
  assert.equal(started.authState, 'signed-out');
  assert.equal(started.started, true);
  assert.match(started.url, /^https:\/\/accounts\.google\.com\//);
  assert.match(started.message, /accounts\.google\.com/);

  const rejected = await handleAuthStart({
    ...base,
    env: { ...base.env, MOCK_AGY_AUTH: 'out', MOCK_AGY_LOGIN_MODE: 'evil' },
  });
  assert.equal(rejected.url, null);
  assert.doesNotMatch(rejected.message, /evil/);

  const already = await handleAuthStart({ ...base, env: { ...base.env, MOCK_AGY_AUTH: 'in' } });
  assert.equal(already.authState, 'signed-in');
  assert.equal(already.started, false);
});

test('bridge integration: heartbeats, 20s activity timer, authState/models and remoteGit delivery', { timeout: 30000 }, async t => {
  assert.equal(ACTIVITY_HEARTBEAT_MS, 20_000);
  const home = mkdtempSync(join(tmpdir(), 'daxe-agy-bridge-'));
  const gitRoot = mkdtempSync(join(tmpdir(), 'daxe-agy-git-'));
  t.after(() => {
    rmSync(home, { recursive: true, force: true });
    rmSync(gitRoot, { recursive: true, force: true });
  });
  const { script, logFile } = writeMockAgy(home);
  const config = {
    ...makeRelayConfig(home, script, logFile),
    permission: 'workspace-write',
    maxConcurrency: 1,
    pollIntervalMs: 20,
    activityHeartbeatMs: 30,
    presenceHeartbeatMs: 60000,
    probeIntervalMs: 600000,
  };

  // Isolated bare origin for remoteGit branch delivery.
  const bare = join(gitRoot, 'origin.git');
  const seed = join(gitRoot, 'seed');
  const remoteUrl = pathToFileURL(bare).href;
  mkdirSync(seed, { recursive: true });
  execFileSync('git', ['init', '--bare', bare], { stdio: 'ignore' });
  execFileSync('git', ['--git-dir', bare, 'symbolic-ref', 'HEAD', 'refs/heads/dev']);
  execFileSync('git', ['init', seed], { stdio: 'ignore' });
  execFileSync('git', ['-C', seed, 'checkout', '-b', 'dev'], { stdio: 'ignore' });
  writeFileSync(join(seed, 'README.md'), 'base\n');
  execFileSync('git', ['-C', seed, 'add', '.'], { stdio: 'ignore' });
  execFileSync('git', ['-C', seed, '-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '-m', 'base'], { stdio: 'ignore' });
  const base = execFileSync('git', ['-C', seed, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
  execFileSync('git', ['-C', seed, 'remote', 'add', 'origin', remoteUrl], { stdio: 'ignore' });
  execFileSync('git', ['-C', seed, 'push', 'origin', 'dev'], { stdio: 'ignore' });
  const branch = 'patrol/tan-11236-fixture';
  const remoteGit = { remoteUrl, base, branch };

  const messages = [
    { id: 'msg-1', sessionId: 'session-remote-1', prompt: 'SLOW hello', createdAt: new Date().toISOString() },
    { id: 'msg-2', sessionId: 'session-remote-1', prompt: 'continue please', createdAt: new Date().toISOString() },
    { id: 'msg-3', sessionId: 'session-remote-2', prompt: 'GIT_DELIVERY', createdAt: new Date().toISOString(), remoteGit },
  ];
  const sent = new Set();
  const presence = [];
  const chatHeartbeats = [];
  const binds = [];
  const replies = [];
  let resolveDone;
  const done = new Promise(resolve => { resolveDone = resolve; });
  const relay = await startFakeRelay(config, async (path, body) => {
    if (path === 'heartbeat') {
      if (body.runId) return { ok: true };
      presence.push(body);
      return { ok: true, mode: 'presence', agentId: config.agentId, timestamp: new Date().toISOString() };
    }
    if (path === 'chat/heartbeat') {
      chatHeartbeats.push(body);
      return { ok: true };
    }
    if (path === 'chat/poll') {
      if (body.busy || (body.activeSessionIds?.length ?? 0) > 0) return { ok: true, message: null, messages: [] };
      const next = messages.find(message => !sent.has(message.id));
      if (!next) return { ok: true, message: null, messages: [] };
      sent.add(next.id);
      return { ok: true, message: next, messages: [next] };
    }
    if (path === 'chat/bind') {
      binds.push(body);
      return { ok: true };
    }
    if (path === 'chat/reply') {
      replies.push(body);
      if (replies.filter(reply => !reply.error).length === messages.length) resolveDone();
      return { ok: true };
    }
    if (path === 'claim') return { task: null };
    if (path === 'git/credential') return { ok: true, available: false };
    return { ok: true };
  });
  const bridge = createAntigravityBridge(config, { sampleResources: simulatedHost(), fetchImpl: fetchViaRelay(relay.origin) });
  t.after(async () => {
    await bridge.stop();
    await relay.close();
  });
  await bridge.start();
  await done;
  await bridge.stop();

  const heartbeat = presence[0];
  assert.ok(heartbeat, 'presence heartbeat sent at startup');
  assert.equal(heartbeat.authState, 'signed-in');
  assert.equal(heartbeat.version, '1.5.27');
  assert.deepEqual(heartbeat.models.map(model => model.id), ['model-a', 'model-b']);
  assert.ok(heartbeat.models.every(model => model.efforts?.length === 5));
  assert.ok(heartbeat.efforts?.length === 5);

  assert.ok(chatHeartbeats.some(body => body.id === 'msg-1'), 'slow turn renews chat/heartbeat');
  assert.equal(replies.length, messages.length, JSON.stringify(replies));
  assert.equal(replies[0].error, undefined);
  assert.equal(replies[0].reply, 'OK done');
  assert.equal(replies[1].reply, 'OK done');
  assert.equal(replies[2].reply, 'delivered');
  assert.equal(binds.length >= 1, true);
  assert.match(binds[0].nativeId, /^[0-9a-f-]{36}$/i);

  const log = readLog(logFile);
  const turns = log.filter(entry => entry.stdin?.includes('"event":"user"'));
  const first = turns.find(entry => entry.stdin.includes('SLOW hello'));
  const second = turns.find(entry => entry.stdin.includes('continue please'));
  assert.ok(first && second);
  assert.ok(!first.argv.join(' ').includes('SLOW hello'));
  assert.equal(first.argv[first.argv.indexOf('--mode') + 1], 'accept-edits');
  const conversationId = '11111111-1111-4111-8111-111111111111';
  assert.equal(second.argv[second.argv.indexOf('--conversation') + 1], conversationId,
    'bridge cached conversation_id per remote session');

  const gitTurn = turns.find(entry => entry.stdin.includes('GIT_DELIVERY'));
  assert.ok(gitTurn);
  const worktreeRoot = join(home, '.dsh', 'daxe-patrol', 'worktrees');
  assert.ok(gitTurn.cwd.startsWith(worktreeRoot), `worktree should be isolated: ${gitTurn.cwd}`);
  assert.notEqual(gitTurn.cwd, gitRoot);
  const delivered = execFileSync('git', ['--git-dir', bare, 'rev-parse', `refs/heads/${branch}`], { encoding: 'utf8' }).trim();
  assert.notEqual(delivered, base);
  const deliveredFile = execFileSync('git', ['--git-dir', bare, 'show', `${delivered}:delivery.txt`], { encoding: 'utf8' });
  assert.match(deliveredFile, /done/);
  assert.equal(execFileSync('git', ['--git-dir', bare, 'rev-parse', 'refs/heads/dev'], { encoding: 'utf8' }).trim(), base);
});

test('bridge task claim renews the lease and reports a classified soft rejection', { timeout: 15000 }, async t => {
  const home = mkdtempSync(join(tmpdir(), 'daxe-agy-task-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const { script, logFile } = writeMockAgy(home);
  const config = {
    ...makeRelayConfig(home, script, logFile),
    maxConcurrency: 1,
    pollIntervalMs: 20,
    activityHeartbeatMs: 25,
  };
  const task = {
    runId: 'external-agy-task-1',
    issue: { id: 'issue-agy-1', identifier: 'TAN-1', title: 'test', goal: 'SOFT_REFUSE please', promptText: 'SOFT_REFUSE please' },
  };
  let claimed = false;
  const pressures = [];
  let resolveReport;
  const reported = new Promise(resolve => { resolveReport = resolve; });
  const leaseHeartbeats = [];
  const relay = await startFakeRelay(config, async (path, body) => {
    if (path === 'heartbeat') {
      if (body.runId) {
        leaseHeartbeats.push(body);
        return { ok: true };
      }
      return { ok: true, mode: 'presence', agentId: config.agentId, timestamp: new Date().toISOString() };
    }
    if (path === 'chat/poll') {
      pressures.push(body.resources.pressure);
      return { ok: true, message: null, messages: [] };
    }
    if (path === 'claim') {
      if (claimed) return { task: null };
      claimed = true;
      return { task };
    }
    if (path === 'report') {
      resolveReport(body);
      return { ok: true };
    }
    return { ok: true };
  });
  const bridge = createAntigravityBridge(config, { sampleResources: simulatedHost(1), fetchImpl: fetchViaRelay(relay.origin) });
  t.after(async () => {
    await bridge.stop();
    await relay.close();
  });
  await bridge.start();
  const report = await reported;
  await bridge.stop();
  assert.deepEqual(pressures.slice(0, 3), ['memory', 'recovering', 'normal']);
  assert.equal(report.runId, task.runId);
  assert.equal(report.outcome, 'failed');
  assert.match(report.summary, /^\[SANDBOX\]/);
  assert.match(report.summary, /approval required/);
  assert.ok(leaseHeartbeats.some(body => body.runId === task.runId));
  const turn = readLog(logFile).find(entry => entry.stdin?.includes('SOFT_REFUSE'));
  assert.ok(turn);
  assert.equal(turn.argv[turn.argv.indexOf('--mode') + 1], 'accept-edits');
  assert.ok(!turn.argv.join(' ').includes('SOFT_REFUSE'));
});

test('Antigravity remote quota reads the signed-in account and Gemini windows', async () => {
  const { agyAccountUsage } = await import('./antigravity-remote-bridge.mjs');
  const usage = await agyAccountUsage('agy', {}, async (_, args) => ({
    stdout: args.includes('--status') ? 'Signed in as a@example.org (Google)' : JSON.stringify({
      command: { data: { groups: [{ name: 'Gemini', buckets: [
        { window: '5h', remaining_fraction: 0.47 }, { window: 'weekly', remaining_fraction: 0 },
      ] }] } },
    }),
  }));
  assert.equal(usage.accountEmail, 'a@example.org');
  assert.equal(usage.primary.remainingPercent, 47);
  assert.equal(usage.secondary.remainingPercent, 0);
  assert.equal(await agyAccountUsage('agy', {}, async () => ({ stdout: 'Not signed in' })), null);
  assert.equal(await agyAccountUsage('agy', {}, async () => {
    throw Object.assign(new Error('exit 1'), { stderr: 'Not signed in' });
  }), null);
});

test('Antigravity remote accepts alternate CLI output and a nonempty quota group', async () => {
  const { agyAccountUsage } = await import('./antigravity-remote-bridge.mjs');
  const usage = await agyAccountUsage('agy', {}, async (_, args) => {
    if (args.includes('--status')) return { stdout: 'Signed in as a@example.org' };
    if (args.includes('--no-server')) throw Error('unknown flag: --no-server');
    return { stdout: JSON.stringify({ groups: [{ name: 'Gemini', buckets: [] },
      { buckets: [{ window: '7d', remainingFraction: '0.19' }] }] }) };
  });
  assert.equal(usage.secondary.remainingPercent, 19);
});
