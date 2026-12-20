import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { eq } from 'drizzle-orm';
import { buildApp } from '../../app.ts';
import { closeDatabase, openDatabase, type DbHandle } from '../../db/client.ts';
import { migrateDatabase } from '../../db/migrate.ts';
import { agents, runs } from '../../db/schema.ts';
import { McpAuthService } from '../mcp-auth/service.ts';
import { AgentService } from './service.ts';
import { AgentCapabilityChecks } from './capability-checks.ts';
import { AgentMemoryConnections } from '../agent-memory/connections.ts';
import { MemoryEngine } from '../agent-memory/memory-engine.ts';
import { PatrolExecution } from '../automation-patrol/execution.ts';
import {
  AgentStatusService,
  deriveAgentHealthMatrix,
  deriveAgentStatus,
  type AgentStatusRow,
} from './status.ts';
import { dshProbeEnv, resolveLocalDsh, unwrapDshLauncher } from './dsh-runtime.ts';
import { assertAssignee } from '../issues/assignee.ts';
import { createAgentExecutor } from '../runs/executor.ts';

const AUTH = 'status-token';

function tempDb(t: TestContext): { path: string; handle: DbHandle } {
  const dir = mkdtempSync(join(tmpdir(), 'daex-status-'));
  t.after(() => { try { rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 50 }); } catch { /* Windows WAL 句柄未释放时忽略 */ } });
  const path = join(dir, 'daex.db');
  return { path, handle: openDatabase(path) };
}

function seedAgent(handle: DbHandle, heartbeat = new Date().toISOString()): void {
  migrateDatabase(handle);
  handle.db
    .insert(agents)
    .values({
      id: 'agent-1',
      name: 'Agent One',
      status: 'offline',
      adapterType: 'custom',
      command: 'echo',
      health: 'connected',
      lastHeartbeatAt: heartbeat,
    })
    .run();
}

test('自动检测复用原生模型目录和记忆连接，支持延迟启动、撤回同意及配置变更', async t => {
  const { handle, path } = tempDb(t);
  t.after(() => closeDatabase(handle));
  seedAgent(handle);
  handle.db.update(agents).set({ adapterType: 'antigravity', scope: 'local', cwd: dirname(path) }).run();
  handle.db.insert(agents).values({ id: 'agent-2', name: 'Second', adapterType: 'codex',
    status: 'offline', scope: 'local', health: 'connected', cwd: dirname(path) }).run();
  const env: NodeJS.ProcessEnv = {};
  const memory = new MemoryEngine({ db: () => handle, env });
  t.after(() => memory.close());
  let available = false;
  const statusOf = memory.status.bind(memory);
  memory.status = teamId => ({ ...statusOf(teamId), configured: available });
  const connections = new AgentMemoryConnections(() => handle, () => memory);
  const execution = new PatrolExecution(handle, env);
  let queries = 0;
  let enumerations = 0;
  execution.models = async () => {
    enumerations++;
    return { models: [{ id: 'live-model', label: 'Live', efforts: [] }], currentModel: 'live-model' };
  };
  memory.check = async teamId => {
    queries++;
    return { ok: true, workspace: memory.status(teamId).workspace };
  };
  const capabilities = new AgentCapabilityChecks(handle, env, connections, memory, execution);
  const registry = new AgentService(handle, { capabilities });
  const status = new AgentStatusService(handle, { capabilities });
  const get = (key: string) => registry.healthMatrix('agent-1').dimensions.find(d => d.key === key)!;
  const local = registry.list();
  assert.equal(get('taskReady').fixAction?.action, 'configure_models');
  await Promise.all([capabilities.refresh(local), capabilities.refresh(local)]);
  assert.equal(enumerations, 2);
  assert.equal(queries, 0);
  assert.equal(get('taskReady').status, 'ok');
  assert.deepEqual(status.get('agent-1').models, ['live-model']);
  assert.equal(status.list().find(a => a.agentId === 'agent-1')?.defaultModel, 'live-model');
  assert.deepEqual(registry.get('agent-1').models, []);
  available = true;
  await capabilities.refresh(local);
  await capabilities.refresh(local);
  assert.equal(queries, 1);
  assert.equal(get('memorySync').status, 'ok');
  assert.equal(connections.view('agent-2')?.lastCheck?.status, 'ok');
  connections.setConsent('agent-1', false, 'local-user');
  connections.deactivate('agent-2', 'local-user');
  await capabilities.refresh(local, true);
  assert.equal(queries, 1);
  assert.match(get('memorySync').detail!, /撤回/);
  assert.equal(connections.view('agent-2')?.state, 'disconnected');
  handle.db.update(agents).set({ version: 2 }).run();
  assert.equal(get('taskReady').fixAction?.action, 'configure_models');
  execution.models = async () => { throw new Error('CLI unavailable'); };
  connections.setConsent('agent-1', true, 'local-user');
  memory.check = async () => { throw new Error('unreachable'); };
  await capabilities.refresh(registry.list());
  assert.equal(get('memorySync').status, 'fail');
  assert.equal(get('taskReady').fixAction?.action, 'configure_models');
});

const base: AgentStatusRow = {
  id: 'agent-1',
  name: 'Agent One',
  enabled: true,
  health: 'connected',
  healthDetail: null,
  lastHeartbeatAt: new Date(1_000_000).toISOString(),
};

function run(status: string): { id: string; issueId: string | null; status: string; errorMessage: string | null } {
  return { id: `run-${status}`, issueId: 'issue-1', status, errorMessage: null };
}

test('状态机：working > paused > error > idle > offline；阈值 60s/120s', () => {
  const now = new Date(1_000_000 + 30_000);
  assert.equal(deriveAgentStatus(base, [run('running')], null, now).status, 'working');
  assert.equal(deriveAgentStatus({ ...base, enabled: false }, [], null, now).status, 'paused');
  assert.equal(deriveAgentStatus({ ...base, health: 'error' }, [], 'boom', now).status, 'error');
  assert.equal(deriveAgentStatus(base, [], null, now).status, 'idle');

  const stale = new Date(1_000_000 + 121_000);
  const offline = deriveAgentStatus(base, [], null, stale);
  assert.equal(offline.status, 'offline');
  assert.equal(deriveAgentStatus({ ...base, health: 'missing' }, [], null, now).status, 'offline');
  assert.equal(deriveAgentStatus(base, [], 'boom', now).status, 'error');
  const staleError = new Date(1_000_000 + 121_000);
  assert.equal(deriveAgentStatus(base, [], 'boom', staleError).status, 'offline');
});

test('桌面 Codex 使用本机 CLI 的实际可用性，已安装不因旧心跳离线', async (t) => {
  const { path, handle } = tempDb(t);
  seedAgent(handle, new Date(1000).toISOString());
  handle.db.update(agents).set({ adapterType: 'codex', command: process.execPath }).run();
  const app = buildApp({ env: { AUTH_TOKEN: AUTH, LOG_LEVEL: 'silent', DAEX_DB_PATH: path, ELECTRON_RUN_AS_NODE: '1' } });
  t.after(async () => {
    await app.close();
    closeDatabase(handle);
  });
  const request = { method: 'GET' as const, url: '/api/agents/status', headers: { 'x-daex-token': AUTH } };
  const available = await app.inject(request);
  assert.equal(available.statusCode, 200);
  assert.equal(available.json().items[0]?.status, 'idle');
  assert.equal(available.json().items[0]?.localCliAvailable, true);
  handle.db.update(agents).set({ adapterType: 'antigravity', scope: 'local' }).run();
  assert.equal((await app.inject(request)).json().items[0]?.status, 'idle');
  handle.db.update(agents).set({ health: 'unauthenticated' }).run();
  assert.equal((await app.inject(request)).json().items[0]?.status, 'offline');
  handle.db.update(agents).set({ scope: 'remote', health: 'connected' }).run();
  assert.equal((await app.inject(request)).json().items[0]?.localCliAvailable, undefined);
  handle.db.update(agents).set({ scope: 'local', adapterType: 'codex' }).run();
  handle.db.update(agents).set({ command: join(path, 'missing-cli') }).run();
  const missing = await app.inject(request);
  assert.equal(missing.json().items[0]?.status, 'offline');
  assert.equal(missing.json().items[0]?.localCliAvailable, false);
});

test('managed WorkBuddy only reports connection after session verification, without a custom command', async t => {
  const { handle } = tempDb(t);
  t.after(() => closeDatabase(handle));
  seedAgent(handle);
  handle.db.update(agents).set({ adapterType: 'workbuddy', scope: 'local', command: null }).run();
  let ready = false;
  const service = new AgentService(handle, { workBuddyLogin: {
    status: async () => ready ? 'signed-in' : 'session-failed',
  } });
  const probe = () => service.probe('agent-1');
  const status = new AgentStatusService(handle, { checkLocalCli: true });
  const assign = () => assertAssignee(handle, { assigneeType: 'agent', assigneeId: 'agent-1' }, status);
  assert.equal((await probe()).health, 'error');
  assert.equal(status.get('agent-1').status, 'offline');
  assert.throws(assign);
  ready = true;
  assert.equal((await probe()).connectionState, 'connected');
  assert.equal(service.get('agent-1').command, null);
  ready = false;
  assert.equal((await probe()).connectionState, 'unverified');
  assert.throws(assign);
});

test('external agents expire even after a successful manual heartbeat', () => {
  const remote = { ...base, adapterType: 'external', lastHeartbeatAt: new Date(1000).toISOString() };
  assert.equal(deriveAgentStatus(remote, [], null, new Date(2000)).status, 'idle');
  assert.equal(deriveAgentStatus(remote, [], null, new Date(122000)).status, 'offline');
});

test('local WorkBuddy CLI remains available after its heartbeat expires', (t) => {
  const { handle, path } = tempDb(t);
  t.after(() => closeDatabase(handle));
  const heartbeat = new Date(Date.now() - 6 * 60_000).toISOString();
  seedAgent(handle, heartbeat);
  const shim = join(dirname(path), process.platform === 'win32' ? 'workbuddy-daxe.cmd' : 'workbuddy-daxe');
  writeFileSync(shim, process.platform === 'win32' ? '@exit /b 0\r\n' : '#!/bin/sh\nexit 0\n', { mode: 0o755 });
  handle.db.update(agents).set({ adapterType: 'workbuddy', scope: 'local', command: shim }).run();
  const service = new AgentStatusService(handle, { checkLocalCli: true });
  const status = () => service.get('agent-1');
  const assign = () => assertAssignee(handle, { assigneeType: 'agent', assigneeId: 'agent-1' }, service);

  assert.equal(status().status, 'idle');
  assert.equal(service.list()[0]?.localCliAvailable, true);
  assert.equal(service.counts().idle, 1);
  assert.equal(status().lastHeartbeatAt, heartbeat);
  assert.doesNotThrow(assign);
  assert.equal(new AgentStatusService(handle).get('agent-1').status, 'offline');

  for (const change of [{ scope: 'remote' }, { deviceId: 'remote-device' }, { command: null }]) {
    handle.db.update(agents).set({ scope: 'local', deviceId: null, command: shim, ...change }).run();
    assert.equal(status().status, 'offline');
    assert.equal(status().localCliAvailable, undefined);
    assert.throws(assign);
  }
  handle.db.update(agents).set({ command: shim, health: 'unauthenticated' }).run();
  assert.equal(status().status, 'offline');
  assert.throws(assign);
  handle.db.update(agents).set({ health: 'connected', enabled: false }).run();
  assert.equal(status().status, 'paused');
  assert.throws(assign);
  rmSync(shim);
  handle.db.update(agents).set({ enabled: true, lastHeartbeatAt: new Date().toISOString() }).run();
  assert.equal(status().localCliAvailable, false);
  assert.equal(status().status, 'offline');
  assert.throws(assign);
});

test('桌面 DSH 拒绝 Node.js，状态和指派使用相同的本机 CLI 门禁', (t) => {
  const { handle, path } = tempDb(t);
  t.after(() => closeDatabase(handle));
  seedAgent(handle, new Date(1000).toISOString());
  handle.db.update(agents).set({ adapterType: 'dsh', command: process.execPath }).run();
  const service = new AgentStatusService(handle, { checkLocalCli: true });
  const status = () => service.get('agent-1');
  const assign = () => assertAssignee(handle, { assigneeType: 'agent', assigneeId: 'agent-1' }, service);
  assert.equal(status().status, 'offline');
  assert.equal(status().localCliAvailable, false);
  assert.throws(assign, /离线/);
  const windows = process.platform === 'win32';
  const command = join(dirname(path), windows ? 'fixture.cmd' : 'fixture');
  writeFileSync(command, windows
    ? '@echo off\r\nif "%~1"=="--version" echo 0.2.2-rc.5\r\nif "%~1"=="--help" echo Usage: dsh --profile NAME\r\n'
    : '#!/bin/sh\ncase "$1" in --version) echo 0.2.2-rc.5;; --help) echo "Usage: dsh --profile NAME";; esac\n',
  { mode: 0o755 });
  handle.db.update(agents).set({ command }).run();
  assert.equal(status().status, 'idle');
  assert.equal(service.list()[0]?.localCliAvailable, true);
  assert.doesNotThrow(assign);

  for (const health of ['missing', 'unauthenticated']) {
    handle.db.update(agents).set({ health }).run();
    assert.equal(status().status, 'offline');
    assert.equal(status().localCliAvailable, undefined);
    assert.throws(assign, /离线/);
  }
  handle.db.update(agents).set({ health: 'connected', enabled: false }).run();
  assert.equal(status().status, 'paused');
  assert.throws(assign, /禁用/);
  handle.db.update(agents).set({ scope: 'remote', deviceId: 'remote-device', enabled: true }).run();
  assert.equal(status().localCliAvailable, undefined);
  assert.equal(status().status, 'offline');
  assert.throws(assign, /离线/);
  handle.db.update(agents).set({ scope: 'local', deviceId: null, command: join(handle.path, 'absent') }).run();
  assert.equal(status().status, 'offline');
  assert.equal(status().localCliAvailable, false);
  assert.throws(assign, /离线/);
});

test('仅解包旧版 Daxe 保存的 DSH 启动器，保留显式 CLI 参数', () => {
  const bundled = 'C:/Program Files/DeepSeek Harness/resources/runtime/cli/bin/dsh.cmd';
  const launcher = {
    command: 'C:/Windows/System32/cmd.exe',
    args: ['/c', bundled, '--headless', '--json', '--prompt'],
    detectArgs: ['/C', bundled.replaceAll('/', '\\').toUpperCase(), '--version'],
  };
  assert.deepEqual(unwrapDshLauncher(launcher, 'win32'), {
    command: bundled, args: ['--headless', '--json', '--prompt'], detectArgs: ['--version'],
  });
  const explicit = { ...launcher, command: 'D:/Tools/dsh.cmd', args: ['--profile', 'custom'] };
  assert.equal(unwrapDshLauncher(explicit, 'win32'), explicit);
  const other = { ...launcher, args: ['/c', 'D:/Tools/custom.cmd'] };
  assert.equal(unwrapDshLauncher(other, 'win32'), other);
  assert.equal(unwrapDshLauncher(launcher, 'linux'), launcher);
});

test('Windows DSH 按登记 Path 顺序验证 CLI，失败后尝试下一候选，显式命令保持绑定', {
  skip: process.platform !== 'win32',
}, (t) => {
  const root = mkdtempSync(join(tmpdir(), 'dsh-launchers-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const install = join(root, 'Programs', 'DeepSeek Harness');
  const shim = join(install, 'resources', 'runtime', 'cli', 'bin', 'dsh.cmd');
  const first = join(root, 'first', 'dsh.cmd');
  const second = join(root, 'second', 'dsh.cmd');
  const working = '@echo off\r\nif "%~1"=="--version" echo 1.2.3\r\nif "%~1"=="--help" echo Usage: dsh --profile NAME\r\n';
  const wrongIdentity = '@echo off\r\necho 1.2.3\r\n';
  for (const file of [first, second, shim]) {
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, working);
  }
  writeFileSync(join(install, 'DeepSeek Harness.exe'), '');
  writeFileSync(join(install, 'resources', 'app.asar'), '');
  const env = dshProbeEnv({ Path: [dirname(first), dirname(second)].join(';'), PATHEXT: '.cmd',
    LOCALAPPDATA: root, DAEX_DSH_BIN: '' });
  const pick = (command = 'dsh') => resolveLocalDsh({ command, args: [] }, env, { force: true }).binary;
  assert.equal(pick(), first);
  writeFileSync(first, wrongIdentity);
  for (const alias of ['dsh', 'Dsh', 'DSH.CMD', 'dsh.exe']) {
    assert.equal(pick(alias), second);
  }
  const batch = join(dirname(first), 'dsh.bat');
  writeFileSync(batch, working);
  env['PATHEXT'] = '.bat;.cmd';
  assert.equal(pick('DSH'), batch);
  assert.equal(pick('DSH.CMD'), second);
  const old = { command: 'cmd.exe', args: ['/c', shim, '--json'] };
  assert.equal(resolveLocalDsh(old, env, { force: true }).binary, batch);
  assert.equal(pick(shim), shim);
  rmSync(batch);
  writeFileSync(second, wrongIdentity);
  assert.equal(pick(), shim);
  assert.equal(pick(first), null);
  env['DAEX_DSH_BIN'] = first;
  assert.equal(pick(), null);
  assert.equal(pick('DSH.CMD'), null);
  delete env['DAEX_DSH_BIN'];
  writeFileSync(shim, wrongIdentity);
  assert.equal(pick(), null);
  env['PATH'] = [dirname(shim), dirname(second)].join(';');
  writeFileSync(second, working);
  assert.equal(pick(), second);
  env['PATHEXT'] = '.EXE';
  assert.equal(pick(), second);
});

test('Windows DSH 的版本与帮助各自拥有完整的冷启动超时', { skip: process.platform !== 'win32' }, (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-cold-start-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const binary = join(dir, 'dsh.cmd');
  writeFileSync(binary, [
    '@echo off',
    `"${process.execPath}" -e "setTimeout(() => {}, 1150)"`,
    'if "%~1"=="--version" echo 1.2.3',
    'if "%~1"=="--help" echo Usage: dsh --profile NAME',
  ].join('\r\n'));
  assert.equal(resolveLocalDsh({ command: binary, args: [] }, dshProbeEnv(), { force: true }).binary, binary);
});

test('Windows DSH 损坏的旧启动器会离线并拒绝指派，修复后恢复', {
  skip: process.platform !== 'win32',
}, (t) => {
  const { handle, path } = tempDb(t);
  t.after(() => closeDatabase(handle));
  seedAgent(handle, new Date(1000).toISOString());
  const install = join(dirname(path), 'DeepSeek Harness');
  const resources = join(install, 'resources');
  const launcher = join(resources, 'runtime', 'cli', 'bin', 'dsh.cmd');
  const target = join(dirname(launcher), 'version-target.cmd');
  mkdirSync(dirname(launcher), { recursive: true });
  writeFileSync(join(install, 'DeepSeek Harness.exe'), 'fixture');
  writeFileSync(join(resources, 'app.asar'), 'fixture');
  writeFileSync(launcher, '@echo off\r\ncall "%~dp0version-target.cmd" %*\r\nexit /b %errorlevel%\r\n');
  const working = '@echo off\r\nif "%~1"=="--version" echo 0.2.2-rc.5\r\n' +
    'if "%~1"=="--help" echo Usage: dsh --profile NAME\r\nexit /b 0\r\n';
  writeFileSync(target, working);
  handle.db.update(agents).set({
    adapterType: 'dsh', command: process.env.ComSpec ?? 'cmd.exe',
    args: JSON.stringify(['/c', launcher, '--headless', '--json', '--prompt']),
    env: JSON.stringify({ PATH: '', LOCALAPPDATA: dirname(path), DAEX_DSH_BIN: '' }),
  }).run();
  const service = new AgentStatusService(handle, { checkLocalCli: true });
  const status = () => service.get('agent-1');
  const assign = () => assertAssignee(handle, { assigneeType: 'agent', assigneeId: 'agent-1' }, service);
  assert.equal(status().status, 'idle');
  assert.doesNotThrow(assign);
  writeFileSync(target, '@echo off\r\nexit /b 17\r\n');
  assert.throws(assign, /离线/);
  assert.equal(status().status, 'offline');
  assert.equal(service.list()[0]?.localCliAvailable, false);
  writeFileSync(launcher, '@echo off\r\necho launcher failed\r\nexit /b 0\r\n');
  assert.throws(assign, /离线/);
  writeFileSync(launcher, working);
  assert.equal(status().status, 'idle');
  assert.doesNotThrow(assign);
});

test('Windows DSH 手动探测与状态探测使用登记的环境', { skip: process.platform !== 'win32' }, async (t) => {
  const { handle, path } = tempDb(t);
  seedAgent(handle, new Date(1000).toISOString());
  const command = join(dirname(path), 'env-dependent.cmd');
  const dshHome = join(dirname(path), 'custom DSH home');
  const bin = join(dirname(path), 'custom bin');
  mkdirSync(bin);
  writeFileSync(command, '@echo off\r\n' +
    'if not "%DSH_HOME%"=="%~dp0custom DSH home" exit /b 17\r\n' +
    'if not "%DSH_FIXTURE_MODE%"=="configured" exit /b 18\r\n' +
    'call dsh-fixture-version.cmd %*\r\nexit /b %errorlevel%\r\n');
  writeFileSync(join(bin, 'dsh-fixture-version.cmd'), '@echo off\r\n' +
    'if "%~1"=="--version" echo 0.2.2-rc.5\r\n' +
    'if "%~1"=="--help" echo Usage: dsh --profile NAME\r\nexit /b 0\r\n');
  handle.db.update(agents).set({
    adapterType: 'dsh', command, env: JSON.stringify({ dsh_home: dshHome, DSH_FIXTURE_MODE: 'configured', Path: bin }),
  }).run();
  const app = buildApp({ env: { AUTH_TOKEN: AUTH, LOG_LEVEL: 'silent', DAEX_DB_PATH: path, ELECTRON_RUN_AS_NODE: '1' } });
  t.after(async () => {
    await app.close();
    closeDatabase(handle);
  });
  const headers = { 'x-daex-token': AUTH };
  const probe = await app.inject({ method: 'POST', url: '/api/agents/agent-1/probe', headers, payload: {} });
  assert.equal(probe.statusCode, 200);
  assert.equal(probe.json().health, 'connected');
  assert.equal(probe.json().installedVersion, '0.2.2-rc.5');
  const status = await app.inject({ url: '/api/agents/status', headers });
  assert.equal(status.json().items[0]?.status, 'idle');
  handle.db.update(agents).set({ command: process.execPath }).run();
  const otherProbe = await app.inject({ method: 'POST', url: '/api/agents/agent-1/probe', headers, payload: {} });
  assert.equal(otherProbe.json().health, 'error');
});

test('Windows DSH 的手动检查、指派、会话设置和执行器使用同一份已验证的 CLI', {
  skip: process.platform !== 'win32',
}, async (t) => {
  const { handle, path } = tempDb(t);
  seedAgent(handle, new Date(1000).toISOString());
  const cwd = dirname(path);
  const first = join(cwd, 'unrelated');
  const second = join(cwd, 'installed');
  const home = join(cwd, 'explicit-home');
  const sessionId = 'session-test-checklist';
  const logDir = join(home, 'sessions', 'workspace', sessionId);
  for (const dir of [first, second, logDir]) mkdirSync(dir, { recursive: true });
  writeFileSync(join(logDir, 'session.v4.jsonl'), JSON.stringify({
    type: 'session', version: 4, id: sessionId, cwd, createdAt: 1000,
  }) + '\n');
  writeFileSync(join(first, 'dsh.cmd'), '@echo off\r\necho login required 1>&2\r\nexit /b 0\r\n');
  const installed = join(second, 'dsh.cmd');
  const obsolete = join(cwd, 'old-install', 'DeepSeek Harness', 'resources', 'runtime', 'cli', 'bin', 'dsh.cmd');
  writeFileSync(installed, [
    '@echo off',
    'if not exist "%DSH_HOME%\\sessions\\workspace\\session-test-checklist" exit /b 17',
    'if "%~1"=="--version" (echo 1.2.3& exit /b 0)',
    'if "%~1"=="--help" (echo Usage: dsh --profile NAME& exit /b 0)',
    'if "%~1"=="--registered-check" (echo checked-1.2.3& exit /b 0)',
    'if "%~2"=="acp" (goto settings)',
    'echo {"type":"final","text":"fixture run","reason":{"kind":"completed"}}',
    'exit /b 0',
    ':settings',
    `"${process.execPath}" "%~dp0settings.cjs"`,
  ].join('\r\n'));
  writeFileSync(join(second, 'settings.cjs'), `
    require('node:readline').createInterface({ input: process.stdin }).on('line', line => {
      const { id, method, params } = JSON.parse(line);
      let result = {};
      if (method === 'initialize') result = { agentCapabilities: { sessionCapabilities: { resume: true } } };
      if (method === 'session/resume') result = { sessionId: params.sessionId, configOptions: [
        { type: 'select', id: 'model', currentValue: 'fixture-model', options: [{ value: 'fixture-model' }] },
      ] };
      console.log(JSON.stringify({ jsonrpc: '2.0', id, result }));
    });
  `);
  handle.db.update(agents).set({
    adapterType: 'dsh', command: 'cmd.exe', cwd,
    args: JSON.stringify(['/c', obsolete, '--headless', '--json', '--prompt']),
    detectArgs: JSON.stringify(['/c', obsolete, '--registered-check']),
    env: JSON.stringify({ pAtH: first + ';' + second, PATHEXT: '.CMD', dSh_HoMe: home, LOCALAPPDATA: cwd, DAEX_DSH_BIN: '' }),
  }).run();
  const app = buildApp({ env: { AUTH_TOKEN: AUTH, LOG_LEVEL: 'silent', DAEX_DB_PATH: path, ELECTRON_RUN_AS_NODE: '1' } });
  t.after(async () => { await app.close(); closeDatabase(handle); });
  const headers = { 'x-daex-token': AUTH };
  const probe = () => app.inject({ method: 'POST', url: '/api/agents/agent-1/probe', headers, payload: {} });
  const checked = (await probe()).json();
  assert.equal(checked.health, 'connected');
  assert.equal(checked.installedVersion, 'checked-1.2.3');
  handle.db.update(agents).set({ lastHeartbeatAt: new Date(1000).toISOString() }).run();
  const panel = await app.inject({ url: '/api/agents/status', headers });
  assert.equal(panel.json().items[0]?.status, 'idle');
  assert.doesNotThrow(() => assertAssignee(handle, { assigneeId: 'agent-1', assigneeType: 'agent' },
    new AgentStatusService(handle, { checkLocalCli: true })));
  const settings = await app.inject({ url: '/api/chat/native/agent-1/settings?sessionId=' + sessionId, headers });
  assert.equal(settings.statusCode, 200, settings.body);
  assert.equal(settings.json().currentModel, 'fixture-model');
  const execute = () => createAgentExecutor(handle)({ runId: 'fixture-run', agentId: 'agent-1', prompt: 'fixture',
    workdir: cwd, signal: new AbortController().signal, emit() {} });
  assert.equal((await execute()).exitCode, 0);
  for (const binding of [{ scope: 'remote', deviceId: null }, { scope: 'local', deviceId: 'fixture-device' }]) {
    handle.db.update(agents).set(binding).run();
    assert.equal((await probe()).statusCode, 400);
    assert.equal(handle.db.select().from(agents).get()?.lastHeartbeatAt, new Date(1000).toISOString());
    await assert.rejects(execute, /本机执行配置/);
  }
  handle.db.update(agents).set({ scope: 'local', deviceId: null }).run();

  // A login message from the selected, identified DSH retains its meaning.
  writeFileSync(installed, '@echo off\r\nif "%~1"=="--help" (echo Usage: dsh --profile NAME& exit /b 0)\r\necho login required 1>&2\r\nexit /b 1\r\n');
  assert.equal((await probe()).json().health, 'unauthenticated');
  await assert.rejects(execute, /本机执行配置/);
  rmSync(installed);
  assert.equal((await probe()).json().health, 'error');
});

test('HTTP：心跳 → idle，活跃 run → working，完成后回 idle，SSE 聚合同一份计数', async (t) => {
  const { path, handle } = tempDb(t);
  seedAgent(handle);
  const app = buildApp({ env: { AUTH_TOKEN: AUTH, LOG_LEVEL: 'silent', DAEX_DB_PATH: path } });
  t.after(async () => {
    await app.close();
    closeDatabase(handle);
  });
  const headers = { 'x-daex-token': AUTH, 'content-type': 'application/json' };

  const beat = await app.inject({
    method: 'POST',
    url: '/api/agents/agent-1/heartbeat',
    headers,
    payload: { runId: 'run-1', progress: 42, message: 'working' },
  });
  assert.equal(beat.statusCode, 200, beat.body);
  assert.equal(beat.json().status, 'idle');
  assert.equal(beat.json().progress, 42);

  handle.db.insert(runs).values({ id: 'run-live', agentId: 'agent-1', issueId: null, status: 'running' }).run();
  const working = await app.inject({ method: 'GET', url: '/api/agents/status', headers });
  assert.equal(working.statusCode, 200, working.body);
  assert.equal((working.json().items as Array<{ status: string }>)[0]?.status, 'working');
  assert.equal((working.json().counts as Record<string, number>).working, 1);

  handle.db.update(runs).set({ status: 'succeeded' }).where(eq(runs.id, 'run-live')).run();
  const idle = await app.inject({ method: 'GET', url: '/api/agents/status', headers });
  assert.equal((idle.json().items as Array<{ status: string }>)[0]?.status, 'idle');
  assert.equal((idle.json().counts as Record<string, number>).working, 0);
});

test('SSE：连接即收到历史快照，1s 内持续推送，断开后关闭', { timeout: 10_000 }, async (t) => {
  const { path, handle } = tempDb(t);
  seedAgent(handle);
  const app = buildApp({ env: { AUTH_TOKEN: AUTH, LOG_LEVEL: 'silent', DAEX_DB_PATH: path } });
  const controller = new AbortController();
  await app.listen({ port: 0, host: '127.0.0.1' });
  const address = app.server.address();
  if (!address || typeof address === 'string') throw new Error('no port');

  // 用 fetch + AbortController/reader.cancel：比 http.get 更容易彻底释放连接。
  const response = await fetch(`http://127.0.0.1:${address.port}/api/agents/stream`, {
    headers: { 'x-daex-token': AUTH },
    signal: controller.signal,
  });
  assert.equal(response.status, 200);
  assert.ok(response.body);
  const reader = response.body.getReader();
  t.after(async () => {
    controller.abort();
    await reader.cancel().catch(() => undefined);
    app.server.closeAllConnections?.();
    await Promise.race([
      app.close(),
      new Promise((resolve) => setTimeout(resolve, 2_000)),
    ]);
    closeDatabase(handle);
  });
  const decoder = new TextDecoder();
  let text = '';
  const readLoop = (async () => {
    while (true) {
      const { done, value } = await reader.read();
      if (done) return;
      text += decoder.decode(value, { stream: true });
      if ((text.match(/data: /g) ?? []).length >= 3) return;
    }
  })();
  await Promise.race([readLoop, new Promise((resolve) => setTimeout(resolve, 1_600))]);
  controller.abort();
  await reader.cancel().catch(() => undefined);
  await readLoop.catch(() => undefined);
  assert.match(text, /agent_status/);
  assert.ok(text.split('data: ').length >= 3, '应有初始快照 + 至少一次 1s 推送');
});

test('失败 run 后即使心跳把 health 改回 connected，状态仍为 error', async (t) => {
  const { path, handle } = tempDb(t);
  seedAgent(handle);
  const app = buildApp({ env: { AUTH_TOKEN: AUTH, LOG_LEVEL: 'silent', DAEX_DB_PATH: path } });
  t.after(async () => {
    await app.close();
    closeDatabase(handle);
  });
  const headers = { 'x-daex-token': AUTH, 'content-type': 'application/json' };
  handle.db
    .insert(runs)
    .values({ id: 'run-failed', agentId: 'agent-1', issueId: null, status: 'failed', errorCode: 'EXIT_CODE', errorMessage: 'boom' })
    .run();
  const beat = await app.inject({ method: 'POST', url: '/api/agents/agent-1/heartbeat', headers, payload: {} });
  assert.equal(beat.statusCode, 200, beat.body);
  assert.equal(beat.json().status, 'error');
  assert.equal(beat.json().lastError, 'boom');
});

test('启动对账：心跳超时的活跃 run 标 failed/AGENT_OFFLINE', (t) => {
  const { handle } = tempDb(t);
  const now = new Date('2026-11-26T00:00:00.000Z');
  seedAgent(handle, new Date(now.getTime() - 180_000).toISOString());
  handle.db
    .insert(runs)
    .values({
      id: 'run-zombie',
      agentId: 'agent-1',
      issueId: null,
      status: 'running',
      startedAt: new Date(now.getTime() - 180_000).toISOString(),
    })
    .run();
  const service = new AgentStatusService(handle, { now: () => now, reconcileAfterMs: 120_000 });
  assert.equal(service.reconcile(), 1);
  const row = handle.sqlite.prepare('SELECT status, error_code FROM runs WHERE id = ?').get('run-zombie') as {
    status: string;
    error_code: string;
  };
  assert.equal(row.status, 'failed');
  assert.equal(row.error_code, 'AGENT_OFFLINE');
});

test('TAN-11194：6 维健康矩阵聚合防误导（已安装+已登录但 MCP 异常或未配置模型不得标为全部就绪）', () => {
  const full = deriveAgentHealthMatrix({
    agentId: 'a-full',
    installed: true,
    installedVersion: 'v2.14.0',
    authenticated: true,
    sessionReady: true,
    sessionLatencyMs: 900,
    enabled: true,
    adapterImplemented: true,
    modelsConfigured: true,
    workspaceAuthorized: true,
    mcpStatus: 'ok',
    mcpToolCount: 46,
    memoryStatus: 'ok',
  });
  assert.equal(full.allReady, true);
  assert.equal(full.okCount, 6);
  assert.equal(full.aggregateCode, 'ready');
  assert.equal(full.aggregateLabel, '全部就绪 (6/6)');

  // 仅已安装 + 已登录，未实测会话
  const loginOnly = deriveAgentHealthMatrix({
    agentId: 'a-login',
    installed: true,
    authenticated: true,
    sessionReady: 'unknown',
    enabled: true,
    adapterImplemented: true,
    modelsConfigured: true,
    workspaceAuthorized: true,
    mcpStatus: 'unknown',
    memoryStatus: 'unknown',
  });
  assert.equal(loginOnly.allReady, false);
  assert.equal(loginOnly.aggregateCode, 'login_only');
  assert.equal(loginOnly.aggregateLabel, '会话待验证');

  // 已安装 + 已登录 + 可会话，但 MCP 异常
  const mcpFail = deriveAgentHealthMatrix({
    agentId: 'a-mcp-fail',
    installed: true,
    authenticated: true,
    sessionReady: true,
    enabled: true,
    adapterImplemented: true,
    modelsConfigured: true,
    workspaceAuthorized: true,
    mcpStatus: 'fail',
    memoryStatus: 'ok',
  });
  assert.equal(mcpFail.allReady, false);
  assert.equal(mcpFail.aggregateCode, 'partial');
  assert.equal(mcpFail.aggregateLabel, '会话与任务可用');
  assert.equal(mcpFail.dimensions.find((d) => d.key === 'mcpHealthy')?.status, 'fail');

  // 已安装 + 已登录 + 可会话，但未配置模型
  const noModel = deriveAgentHealthMatrix({
    agentId: 'a-no-model',
    installed: true,
    authenticated: true,
    sessionReady: true,
    enabled: true,
    adapterImplemented: true,
    modelsConfigured: false,
    workspaceAuthorized: true,
    mcpStatus: 'ok',
    memoryStatus: 'ok',
  });
  assert.equal(noModel.allReady, false);
  assert.equal(noModel.aggregateCode, 'partial');
  assert.equal(noModel.dimensions.find((d) => d.key === 'taskReady')?.status, 'warn');
  assert.equal(noModel.dimensions.find((d) => d.key === 'taskReady')?.summary, '未配置可用模型');

  // 未登录 -> 不可用
  const unauth = deriveAgentHealthMatrix({
    agentId: 'a-unauth',
    installed: true,
    authenticated: false,
    sessionReady: 'unknown',
    enabled: true,
    adapterImplemented: true,
    modelsConfigured: true,
    mcpStatus: 'ok',
    memoryStatus: 'ok',
  });
  assert.equal(unauth.allReady, false);
  assert.equal(unauth.aggregateCode, 'unavailable');
  assert.equal(unauth.aggregateLabel, '不可用');
});

test('TAN-11194：HTTP 6 维健康矩阵与体检路由返回结构化维度与防误导聚合态', async (t) => {
  const { path, handle } = tempDb(t);
  seedAgent(handle);
  handle.db
    .update(agents)
    .set({
      adapterType: 'codex',
      scope: 'local',
      command: process.execPath,
      health: 'connected',
      installedVersion: '0.42.0',
      modelRef: null,
      availableModels: '[]',
    })
    .run();
  const app = buildApp({ env: { AUTH_TOKEN: AUTH, LOG_LEVEL: 'silent', DAEX_DB_PATH: path } });
  t.after(async () => {
    await app.close();
    closeDatabase(handle);
  });
  const headers = { 'x-daex-token': AUTH, 'content-type': 'application/json' };

  const single = await app.inject({ method: 'GET', url: '/api/agents/agent-1/health-matrix', headers });
  assert.equal(single.statusCode, 200, single.body);
  const matrix = single.json();
  assert.equal(matrix.allReady, false);
  assert.equal(matrix.dimensions.length, 6);
  assert.equal(matrix.aggregateCode, 'login_only');
  assert.equal(matrix.dimensions.find((d: { key: string }) => d.key === 'taskReady')?.status, 'warn');

  const listRes = await app.inject({ method: 'GET', url: '/api/agents/health-matrix', headers });
  assert.equal(listRes.statusCode, 200);
  assert.equal(listRes.json().items.length, 1);

  const checkRes = await app.inject({
    method: 'POST',
    url: '/api/agents/agent-1/health-check',
    headers,
    payload: { fix: 'mcpHealthy' },
  });
  assert.equal(checkRes.statusCode, 200, checkRes.body);
  assert.equal(checkRes.json().allReady, false);
  const repaired = await app.inject({ method: 'POST', url: '/api/agents/agent-1/health-check', headers, payload: { fix: 'auto' } });
  assert.equal(repaired.statusCode, 200, repaired.body);
  assert.ok(repaired.json().repairNote);
});

test('桌面一键修复仅恢复本机已授权 MCP 地址，保留用户配置，不重签已撤销凭据', async t => {
  const { handle, path } = tempDb(t);
  seedAgent(handle);
  handle.db.update(agents).set({ adapterType: 'codex', command: process.execPath }).run();
  const home = join(dirname(path), 'codex-fixture');
  mkdirSync(home);
  const config = join(home, 'config.toml');
  const auth = new McpAuthService(handle, {
    verifyUser: () => { throw new Error('unexpected login'); }, listTeams: () => [],
  });
  const { token } = auth.issue('local-user', { name: 'test', scopes: ['read'], personal: true,
    binding: 'local', ttlSeconds: 3600 });
  const original = `model = "test"\n# BEGIN Daxe MCP (managed)\n[mcp_servers.daxe]\nurl = "http://127.0.0.1:1/api/mcp"\nhttp_headers = { Authorization = "Bearer ${token}" }\n# END Daxe MCP (managed)\n`;
  const app = buildApp({ env: { DAEX_DB_PATH: path, AUTH_TOKEN: AUTH, LOG_LEVEL: 'silent',
    NODE_ENV: 'development', CODEX_HOME: home, DAEX_ENABLE_LOCAL_MCP: '1', ELECTRON_RUN_AS_NODE: '1' } });
  t.after(async () => { await app.close(); closeDatabase(handle); });
  const repair = () => app.inject({ method: 'POST', url: '/api/agents/agent-1/health-check',
    headers: { 'x-daex-token': AUTH }, payload: { fix: 'auto' } });
  writeFileSync(config, original);
  const response = await repair();
  assert.equal(response.statusCode, 200, response.body);
  assert.match(response.json().repairNote, /已更新/);
  const updated = readFileSync(config, 'utf8');
  assert.ok(updated.includes('model = "test"') && !updated.includes(':1/api/mcp') && updated.includes(token));
  assert.ok(!response.body.includes(token));
  handle.sqlite.prepare("UPDATE mcp_credentials SET revoked_at = '2020-01-01'").run();
  writeFileSync(config, original);
  assert.match((await repair()).json().repairNote, /无法自动恢复/);
  assert.ok(readFileSync(config, 'utf8') === original);
});

test('原生会话回执按智能体版本隔离，未探测不报未登录，授权不等于 MCP 可用', (t) => {
  const { handle } = tempDb(t);
  t.after(() => closeDatabase(handle));
  seedAgent(handle);
  handle.db.update(agents).set({ adapterType: 'dsh', health: 'unknown', scope: 'local' }).run();
  const service = new AgentStatusService(handle);
  const matrix = () => service.healthMatrix('agent-1');
  const state = (key: string) => matrix().dimensions.find(d => d.key === key)?.status;
  assert.equal(matrix().aggregateLabel, '会话待验证');
  handle.sqlite.prepare('INSERT INTO agent_native_replies SELECT id, version, ? FROM agents').run(new Date().toISOString());
  assert.equal(state('sessionReady'), 'ok');
  assert.equal(state('authenticated'), 'ok');
  handle.sqlite.prepare("INSERT INTO agent_worker_keys VALUES ('agent-1', 'sample-hash')").run();
  assert.equal(state('mcpHealthy'), 'warn');
  handle.sqlite.prepare("UPDATE agents SET version = version + 1").run();
  assert.equal(state('sessionReady'), 'unknown');
  handle.sqlite.prepare(`INSERT INTO agent_connections(id,agent_id,session_key,probe_status,probed_at,mcp_state)
    VALUES ('c', 'agent-1', 'key', 'ready', ?, 'ready')`).run(new Date().toISOString());
  assert.equal(state('sessionReady'), 'ok');
  assert.equal(state('mcpHealthy'), 'ok');
  handle.sqlite.prepare("UPDATE agent_connections SET probed_at = '2020-01-01'").run();
  assert.notEqual(state('mcpHealthy'), 'ok');
});

test('Grok 模型同步：ACP 实时目录优先于创建时的默认候选', async (t) => {
  const { handle, path } = tempDb(t);
  t.after(() => closeDatabase(handle));
  seedAgent(handle);
  handle.db.update(agents).set({
    adapterType: 'acp',
    platformId: 'grok',
    scope: 'local',
    health: 'connected',
    cwd: dirname(path),
    availableModels: JSON.stringify(['grok-4.7', 'grok-4.6']),
  }).run();
  const env: NodeJS.ProcessEnv = {};
  const memory = new MemoryEngine({ db: () => handle, env });
  t.after(() => memory.close());
  let available = false;
  const statusOf = memory.status.bind(memory);
  memory.status = teamId => ({ ...statusOf(teamId), configured: available });
  const connections = new AgentMemoryConnections(() => handle, () => memory);
  const execution = new PatrolExecution(handle, env);
  let enumerations = 0;
  execution.models = async (agent) => {
    enumerations += 1;
    assert.equal(agent.platformId, 'grok');
    assert.equal(agent.adapterType, 'acp');
    return { models: [{ id: 'grok-live-a', label: 'Live A', efforts: [] }], currentModel: 'grok-live-a' };
  };
  const capabilities = new AgentCapabilityChecks(handle, env, connections, memory, execution);
  const registry = new AgentService(handle, { capabilities });
  const status = new AgentStatusService(handle, { capabilities });
  await capabilities.refresh(registry.list());
  assert.equal(enumerations, 1);
  const snapshot = status.get('agent-1');
  assert.deepEqual(snapshot.models, ['grok-live-a']);
  assert.equal(snapshot.defaultModel, 'grok-live-a');
  assert.deepEqual(registry.get('agent-1').models, ['grok-4.7', 'grok-4.6']);
});
