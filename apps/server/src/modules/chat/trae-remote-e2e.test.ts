import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { pathToFileURL } from 'node:url';
import { buildApp } from '../../app.ts';
import { closeDatabase, openDatabase } from '../../db/client.ts';
import { migrateDatabase } from '../../db/migrate.ts';
import { PatrolExecution } from '../automation-patrol/execution.ts';
import { mergeRepairAttempts } from '../automation-patrol/merge-repair.ts';
import {
  REMOTE_BRIDGE_FILES,
  REMOTE_BRIDGE_PLATFORMS,
  REMOTE_BRIDGE_PACKETS,
  readRemoteBridgeSource,
  remoteBridgeSha256,
} from './remote-bridges.ts';
import { readRemoteLoad } from './remote-load.ts';

const dashboard = { 'x-daex-token': 'test-dashboard-token' };
const sha256 = (value: string | Buffer) => createHash('sha256').update(value).digest('hex');
const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

async function waitFor<T>(check: () => T | Promise<T>, label: string, timeoutMs = 40_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    let value: T | undefined;
    try { value = await check(); } catch { /* retry until the deadline */ }
    if (value) return value;
    if (Date.now() >= deadline) throw Error(`等待超时：${label}`);
    await sleep(40);
  }
}

function seedTeam(handle: ReturnType<typeof openDatabase>): void {
  handle.sqlite.exec(
    "INSERT INTO teams (id, name, key) VALUES ('team', 'Daxe', 'DCL');" +
    "INSERT INTO memberships(team_id,user_id,role,created_at,updated_at) VALUES('team','local-user','owner',datetime('now'),datetime('now'));",
  );
}

function git(args: string[], cwd?: string): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8', windowsHide: true }).trim();
}

function createGitRemote(dir: string) {
  const bare = join(dir, 'remote.git');
  const seed = join(dir, 'seed');
  mkdirSync(seed, { recursive: true });
  git(['init', '--bare', bare], dir);
  git(['init', '--initial-branch=dev', seed], dir);
  writeFileSync(join(seed, 'README.md'), '# trae e2e fixture\n');
  git(['add', '-A'], seed);
  git(['-c', 'user.name=Daxe Test', '-c', 'user.email=test@example.test', 'commit', '-m', 'fixture base'], seed);
  const base = git(['rev-parse', 'HEAD'], seed);
  git(['remote', 'add', 'origin', bare], seed);
  git(['push', 'origin', 'HEAD:refs/heads/dev'], seed);
  return { bare, seed, base, remoteUrl: pathToFileURL(bare).href };
}

/**
 * 最小 TRAE CLI 2.0 模拟：支持 --version / login status / acp serve 的 JSON-RPC。
 * 收到 COMMIT_TRAE 时在隔离工作树提交交付文件；收到 MERGE_REPAIR 时先合入 origin/dev
 * 再提交返修文件，用于验证合并返修复用原会话与 remoteGit 交付分支。
 */
const MOCK_TRAE_CLI = [
  "import fs from 'node:fs';",
  "import { execFileSync } from 'node:child_process';",
  "import { randomUUID } from 'node:crypto';",
  "const argv = process.argv.slice(2);",
  "const stateFile = process.env.MOCK_TRAE_STATE || '';",
  "const logPath = process.env.MOCK_ACP_LOG || '';",
  "function log(entry) { if (logPath) fs.appendFileSync(logPath, JSON.stringify({ pid: process.pid, argv, ...entry }) + '\\n'); }",
  "function send(message) { process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\\n'); }",
  "function signedIn() { try { return Boolean(stateFile) && fs.existsSync(stateFile); } catch { return false; } }",
  "function git(args, cwd) { return execFileSync('git', args, { cwd, encoding: 'utf8', windowsHide: true }).trim(); }",
  "function commit(cwd, message) {",
  "  git(['add', '-A'], cwd);",
  "  git(['-c', 'user.name=Mock Trae', '-c', 'user.email=mock@example.test', 'commit', '-m', message], cwd);",
  "}",
  "log({ event: 'invoke' });",
  "if (argv.includes('--version')) { process.stdout.write('trae-cli version 0.121.3 build mock\\n'); process.exit(0); }",
  "if (argv[0] === 'login' && argv[1] === 'status') {",
  "  if (signedIn()) { process.stdout.write('Logged in as mock@trae.test\\n'); process.exit(0); }",
  "  process.stdout.write('Not logged in. Run traecli login.\\n'); process.exit(1);",
  "}",
  "if (!argv.includes('acp')) { process.stderr.write('unknown command ' + argv.join(' ') + '\\n'); process.exit(2); }",
  "const availableModels = [",
  "  { modelId: 'trae-pro', name: 'Trae Pro', description: 'Flagship coding model' },",
  "  { modelId: 'trae-lite', name: 'Trae Lite', description: 'Fast coding model' },",
  "];",
  "let currentModel = 'trae-pro';",
  "let activeId = randomUUID();",
  "let sessionCwd = process.cwd();",
  "function modelsPayload() { return { availableModels, currentModelId: currentModel }; }",
  "function configOptions() {",
  "  return [",
  "    { id: 'model', category: 'model', type: 'select', currentValue: currentModel,",
  "      options: availableModels.map(item => ({ name: item.name, value: item.modelId, description: item.description })) },",
  "    { id: 'thought_level', category: 'thought_level', type: 'select', currentValue: 'medium',",
  "      options: ['low', 'medium', 'high'].map(value => ({ name: value, value })) },",
  "  ];",
  "}",
  "function resultOfSession() { return { sessionId: activeId, models: modelsPayload(), configOptions: configOptions() }; }",
  "let buffer = '';",
  "process.stdin.setEncoding('utf8');",
  "process.stdin.on('data', chunk => {",
  "  buffer += chunk;",
  "  let index;",
  "  while ((index = buffer.indexOf('\\n')) >= 0) {",
  "    const line = buffer.slice(0, index); buffer = buffer.slice(index + 1);",
  "    if (line.trim()) void handleRequest(JSON.parse(line));",
  "  }",
  "});",
  "process.stdin.on('end', () => process.exit(0));",
  "async function handleRequest(req) {",
  "  if (req.method === undefined) return;",
  "  log({ method: req.method, params: req.params && { cwd: req.params.cwd, sessionId: req.params.sessionId } });",
  "  try {",
  "    let result;",
  "    switch (req.method) {",
  "      case 'initialize':",
  "        result = { protocolVersion: 1, agentCapabilities: { loadSession: true, mcpCapabilities: { http: true } } };",
  "        break;",
  "      case 'session/new':",
  "        if (req.params && req.params.cwd) sessionCwd = req.params.cwd;",
  "        result = resultOfSession();",
  "        break;",
  "      case 'session/load':",
  "        if (req.params && req.params.sessionId) activeId = req.params.sessionId;",
  "        if (req.params && req.params.cwd) sessionCwd = req.params.cwd;",
  "        result = resultOfSession();",
  "        break;",
  "      case 'session/set_config_option':",
  "        if (req.params.configId === 'model') currentModel = req.params.value;",
  "        result = { configOptions: configOptions(), models: modelsPayload() };",
  "        break;",
  "      case 'session/set_model':",
  "        currentModel = req.params.modelId;",
  "        result = { models: modelsPayload() };",
  "        break;",
  "      case 'session/prompt': {",
  "        const prompt = (req.params.prompt || []).filter(part => part.type === 'text').map(part => part.text).join('\\n');",
  "        if (prompt.includes('MERGE_REPAIR')) {",
  "          git(['fetch', 'origin', 'dev'], sessionCwd);",
  "          git(['-c', 'user.name=Mock Trae', '-c', 'user.email=mock@example.test', 'merge', '--no-edit', 'FETCH_HEAD'], sessionCwd);",
  "          fs.writeFileSync(sessionCwd + '/trae-repair.txt', 'merged dev for repair\\n');",
  "          commit(sessionCwd, 'trae merge repair');",
  "          send({ method: 'session/update', params: { sessionId: activeId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'repair delivered' } } } });",
  "        } else if (prompt.includes('COMMIT_TRAE')) {",
  "          fs.writeFileSync(sessionCwd + '/trae-delivery.txt', 'delivered by remote trae\\n');",
  "          commit(sessionCwd, 'trae delivery');",
  "          send({ method: 'session/update', params: { sessionId: activeId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'delivery committed' } } } });",
  "        } else {",
  "          send({ method: 'session/update', params: { sessionId: activeId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'mock trae reply' } } } });",
  "        }",
  "        result = { sessionId: activeId, stopReason: 'end_turn' };",
  "        break;",
  "      }",
  "      default:",
  "        throw new Error('unexpected method ' + req.method);",
  "    }",
  "    send({ id: req.id, result });",
  "  } catch (error) {",
  "    send({ id: req.id, error: { code: -32000, message: String(error && error.message || error) } });",
  "  }",
  "}",
].join('\n');

interface DownloadedTraeBridge {
  createTraeBridge(options: Record<string, unknown>): {
    state: { authState: string; models: Array<{ id: string }> };
    start(): void;
    stop(): void;
  };
}

test('TAN-11244 Trae 远程全链路：bridge-trae 下载校验 → 上线/模型同步 → 轮巡派单 + remoteGit 隔离交付 + repairMerge 兼容', { timeout: 180_000 }, async (t: TestContext) => {
  const dir = mkdtempSync(join(tmpdir(), 'daxe-trae-e2e-'));
  const path = join(dir, 'test.db');
  const db = openDatabase(path);
  migrateDatabase(db);
  seedTeam(db);
  const app = buildApp({
    dbHandle: db,
    env: {
      NODE_ENV: 'test', AUTH_TOKEN: 'test-dashboard-token', LOG_LEVEL: 'silent',
      ELECTRON_RUN_AS_NODE: '1', DAEX_DB_PATH: path, DAEX_AUTO_SYNC: '0',
      DAEX_AUTH_API_BASE_URL: 'https://example.test', DAEX_RATE_LIMIT: 'off',
    },
  });
  const baseUrl = await app.listen({ host: '127.0.0.1', port: 0 });
  let bridge: ReturnType<DownloadedTraeBridge['createTraeBridge']> | undefined;
  t.after(async () => {
    bridge?.stop();
    await app.close();
    closeDatabase(db);
    rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 50 });
  });
  const get = (route: string) => fetch(baseUrl + route, { headers: dashboard });
  const post = (route: string, payload: object, headers: Record<string, string> = dashboard) =>
    fetch(baseUrl + route, {
      method: 'POST',
      headers: { ...headers, 'content-type': 'application/json' },
      body: JSON.stringify(payload),
    });

  // 0) 五平台注册表与单文件桥接包字节/哈希一致（互不回归的基线）。
  assert.deepEqual([...REMOTE_BRIDGE_PLATFORMS], ['dsh', 'workbuddy', 'codex', 'antigravity', 'trae']);
  for (const platform of REMOTE_BRIDGE_PLATFORMS) {
    const source = readRemoteBridgeSource(platform);
    assert.equal(remoteBridgeSha256(platform), sha256(source), platform);
    assert.ok(REMOTE_BRIDGE_FILES[platform].endsWith('-remote-bridge.mjs'), platform);
    assert.ok(REMOTE_BRIDGE_PACKETS[platform].startsWith('bridge'), platform);
  }

  const created = await post('/api/agents', {
    id: 'trae-e2e', name: '远程 Trae E2E', teamId: 'team',
    adapterType: 'external', scope: 'remote', autoProcessMode: 'assigned',
  });
  assert.equal(created.status, 201, await created.text());
  const issuedResponse = await post('/api/agents/trae-e2e/worker-key', { relay: true, platform: 'trae' });
  assert.equal(issuedResponse.status, 200);
  const issued = await issuedResponse.json() as {
    relay: { channel: string; key: string; mcpKey: string; cloud: string | null; lan: string[]; platform: string; sha256: string };
    bridgeSha256: string;
    bridgeFile: string;
    platform: string;
  };
  assert.equal(issued.platform, 'trae');
  assert.equal(issued.bridgeFile, 'trae-remote-bridge.mjs');
  assert.equal(issued.relay.platform, 'trae');
  assert.equal(issued.relay.sha256, issued.bridgeSha256);
  assert.equal(issued.bridgeSha256, remoteBridgeSha256('trae'));
  assert.equal(issued.relay.cloud, null);
  assert.ok(!('token' in issued), 'relay 凭据接口不得回传 worker token 明文');

  // 1) 从云端/局域网同一分发端点下载 bridge-trae，校验原始字节与 SHA-256。
  const download = await post('/api/agent-worker/relay/direct', {
    channel: issued.relay.channel, packet: 'bridge-trae',
  }, {});
  assert.equal(download.status, 200);
  const downloadedBytes = Buffer.from(await download.arrayBuffer());
  assert.equal(downloadedBytes.length, Buffer.byteLength(readRemoteBridgeSource('trae')));
  assert.equal(sha256(downloadedBytes), issued.bridgeSha256, '下载字节 SHA-256 必须等于签发值');
  const downloadedPath = join(dir, 'trae-remote-bridge.mjs');
  writeFileSync(downloadedPath, downloadedBytes);
  const downloaded = await import(pathToFileURL(downloadedPath).href) as DownloadedTraeBridge;
  assert.equal(typeof downloaded.createTraeBridge, 'function');

  // 2) 用下载得到的桥接文件启动真实守护：模拟 TRAE CLI 已安装且已登录。
  const mockCli = join(dir, 'mock-traecli.mjs');
  writeFileSync(mockCli, MOCK_TRAE_CLI);
  const stateFile = join(dir, 'signed-in');
  writeFileSync(stateFile, '1');
  const acpLog = join(dir, 'acp.log');
  const gitRoot = join(dir, 'patrol');
  const gitRemote = createGitRemote(dir);
  // 桥接只把私有网段视为 LAN；fetchImpl 将测试用 LAN 源映射到本测试的真实服务。
  const lanOrigin = 'http://192.168.77.44:5181';
  const fetchImpl = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = String(input);
    if (url === `${lanOrigin}/api/agent-worker/relay/direct`) {
      return fetch(`${baseUrl}/api/agent-worker/relay/direct`, init);
    }
    return fetch(input, init);
  };
  const config = {
    agentId: 'trae-e2e',
    name: '远程 Trae E2E',
    channel: issued.relay.channel,
    key: issued.relay.key,
    mcpKey: issued.relay.mcpKey,
    cloud: null,
    lan: [lanOrigin],
    cliEntry: mockCli,
    workDir: join(dir, 'work'),
    gitRoot,
  };
  const warnings: string[] = [];
  bridge = downloaded.createTraeBridge({
    config,
    fetchImpl,
    logger: { warn: (...parts: unknown[]) => warnings.push(parts.map(String).join(' ')) },
    dataDir: join(dir, 'data'),
    workDir: join(dir, 'work'),
    gitRoot,
    heartbeatMs: 80,
    pollIntervalMs: 150,
    authProbeMs: 60_000,
    modelProbeMs: 60_000,
    presenceHeartbeatMs: 400,
    sampleResources: (active: number) => ({
      cpu: 5, totalMiB: 8192, availableMiB: 4096, rssMiB: 120, heapPercent: 3,
      pressure: 'normal', active, slots: active === 0 ? 1 : 0, instance: '11111111-1111-4111-8111-111111111111',
    }),
    env: { ...process.env, MOCK_TRAE_STATE: stateFile, MOCK_ACP_LOG: acpLog },
  });
  bridge.start();

  // 3) 桥接上线 + 心跳同步登录态/模型；健康矩阵与模型选择器均可见。
  await waitFor(() => bridge!.state.authState === 'signed-in' && bridge!.state.models.length === 2, 'Trae 桥接登录与模型探测');
  const agentView = await waitFor(async () => {
    const res = await get('/api/agents/trae-e2e');
    const body = await res.json() as { models: string[]; health: string; remotePlatform: string };
    return body.models.includes('trae-pro') && body.models.includes('trae-lite') ? body : null;
  }, '模型同步至 agents');
  assert.equal(agentView!.remotePlatform, 'trae');
  const status = await waitFor(async () => {
    const res = await get('/api/agents/status');
    const body = await res.json() as { items: Array<{ agentId: string; chatBridgeReady?: boolean; status: string }> };
    const item = body.items.find((entry) => entry.agentId === 'trae-e2e');
    return item?.chatBridgeReady && (item.status === 'idle' || item.status === 'working') ? item : null;
  }, '桥接持续轮询在线');
  assert.ok(status);
  const login = await (await get('/api/agents/trae-e2e/remote-login')).json() as {
    platform: string; status: string; authState: string; modelCount: number; models: string[];
    currentModel: string; loginCommand: string; guidance: string;
  };
  assert.equal(login.platform, 'trae');
  assert.equal(login.status, 'signed-in');
  assert.equal(login.authState, 'signed-in');
  assert.equal(login.modelCount, 2);
  assert.deepEqual(login.models, ['trae-pro', 'trae-lite']);
  assert.equal(login.currentModel, 'trae-pro');
  assert.equal(login.loginCommand, 'traecli login');
  assert.match(login.guidance, /Trae CLI 已登录/);
  const matrixRes = await get('/api/agents/trae-e2e/health-matrix');
  const matrix = await matrixRes.json() as { dimensions: Array<{ key: string; status: string; detail?: string }> };
  const auth = matrix.dimensions.find((dimension) => dimension.key === 'authenticated');
  assert.equal(auth?.status, 'ok');
  assert.match(auth?.detail ?? '', /Trae/);
  const nativeSettings = await (await get('/api/chat/native/trae-e2e/settings')).json() as { models: Array<{ id: string }> };
  assert.deepEqual(nativeSettings.models.map((model) => model.id), ['trae-pro', 'trae-lite']);
  const execution = new PatrolExecution(db, {});
  const patrolAgent = execution.agent('trae-e2e');
  assert.ok(patrolAgent);
  const patrolModels = await execution.models(patrolAgent!);
  assert.deepEqual(patrolModels.models.map((model) => model.id), ['trae-pro', 'trae-lite']);
  assert.ok(readRemoteLoad(db, 'trae-e2e'), '远端负载心跳已记录');

  // 零凭据泄露：常规接口/健康矩阵/登录视图不得回显 worker token、relay key 或 mcpKey。
  const secrets = [issued.bridgeSha256, issued.relay.key, issued.relay.mcpKey];
  const leaks = async () => {
    const bodies = await Promise.all([
      get('/api/agents/trae-e2e').then((res) => res.text()),
      get('/api/agents/trae-e2e/remote-login').then((res) => res.text()),
      get('/api/agents/trae-e2e/health-matrix').then((res) => res.text()),
      get('/api/agents/status').then((res) => res.text()),
    ]);
    return bodies.filter((body) => secrets.some((secret) => body.includes(secret)));
  };
  assert.deepEqual(await leaks(), [], '普通接口不得回显桥接密钥');
  assert.ok(!warnings.some((line) => secrets.some((secret) => line.includes(secret))), '桥接日志不得泄露密钥');

  // 4) 轮巡派单（PatrolExecution.turn → remote_chat_outbox）携带 remoteGit：
  //    桥接在隔离 worktree 执行 ACP 会话、提交并推送 patrol/*，不污染 dev。
  const branch = 'patrol/tan-11244-e2e';
  const issue = {
    id: 'issue-e2e', identifier: 'E2E-1', projectId: 'project-e2e', projectName: 'Trae E2E',
    title: 'Trae 远程轮巡交付', description: '在隔离工作树交付 trae-delivery.txt', priority: 'normal',
    state: 'todo', assigneeType: 'agent', assigneeId: 'trae-e2e', version: 1,
  };
  const runner = { agentId: 'trae-e2e', permission: 'danger-full-access' as const };
  const sessionDir = join(dir, 'session-dir');
  mkdirSync(sessionDir, { recursive: true });
  let seenSessionId = '';
  let started = 0;
  const first = await execution.turn({
    runner, issue, directory: sessionDir, mode: 'work',
    prompt: 'Daxe 事项 E2E-1 · Trae 远程轮巡交付\n你正在远端独立隔离工作树中执行本事项。完成验证后提交并推送。\nCOMMIT_TRAE',
    remoteGit: { remoteUrl: gitRemote.remoteUrl, base: gitRemote.base, branch },
    signal: AbortSignal.timeout(120_000),
    onSession: (session) => { seenSessionId = session.id; },
    onStarted: () => { started += 1; },
  });
  assert.equal(started, 1);
  assert.ok(seenSessionId.startsWith('session-remote-'), '轮巡应为远程 external 智能体创建远程会话');
  assert.ok(first.output.includes('delivery committed'), `应收到 ACP 流式正文回执：${first.output}`);
  assert.equal(first.session.id, seenSessionId);
  const branchRef = `refs/heads/${branch}`;
  assert.notEqual(git(['--git-dir', gitRemote.bare, 'rev-parse', branchRef]), gitRemote.base);
  assert.equal(git(['--git-dir', gitRemote.bare, 'show', `${branch}:trae-delivery.txt`]), 'delivered by remote trae');
  assert.equal(git(['--git-dir', gitRemote.bare, 'rev-parse', 'refs/heads/dev']), gitRemote.base,
    '交付不得直接改写 dev 基线');

  // 5) repairMerge 兼容：dev 前进后新基线重置返修额度；同一原会话再次经 remoteGit
  //    合并最新 dev 并推回同一 patrol/* 分支。
  writeFileSync(join(gitRemote.seed, 'dev-advance.txt'), 'advanced dev baseline\n');
  git(['add', '-A'], gitRemote.seed);
  git(['-c', 'user.name=Daxe Test', '-c', 'user.email=test@example.test', 'commit', '-m', 'advance dev'], gitRemote.seed);
  const nextBase = git(['rev-parse', 'HEAD'], gitRemote.seed);
  git(['push', 'origin', 'HEAD:refs/heads/dev'], gitRemote.seed);
  assert.equal(mergeRepairAttempts({ base: gitRemote.base, attempts: 1 }, gitRemote.base), 1);
  assert.equal(mergeRepairAttempts({ base: gitRemote.base, attempts: 2 }, nextBase), 0,
    'dev 基线前进后返修额度应重置');

  let repairSessionId = '';
  let repairStarted = 0;
  const repair = await execution.turn({
    runner, issue, directory: sessionDir, session: first.session, mode: 'work',
    prompt: '修复 Daxe 事项 E2E-1 的合并返修：请执行 git merge 合入最新 dev 并推回交付分支。\nMERGE_REPAIR',
    remoteGit: { remoteUrl: gitRemote.remoteUrl, base: nextBase, branch },
    signal: AbortSignal.timeout(120_000),
    onSession: (session) => { repairSessionId = session.id; },
    onStarted: () => { repairStarted += 1; },
  });
  assert.equal(repairStarted, 1);
  assert.equal(repairSessionId, seenSessionId, '合并返修必须续接原执行会话');
  assert.ok(repair.output.includes('repair delivered'), repair.output);
  const repairedHead = git(['--git-dir', gitRemote.bare, 'rev-parse', branchRef]);
  assert.notEqual(repairedHead, git(['--git-dir', gitRemote.bare, 'rev-parse', 'refs/heads/dev']));
  assert.equal(git(['--git-dir', gitRemote.bare, 'show', `${branch}:trae-repair.txt`]), 'merged dev for repair');
  assert.equal(git(['--git-dir', gitRemote.bare, 'show', `${branch}:dev-advance.txt`]), 'advanced dev baseline');
  assert.equal(git(['--git-dir', gitRemote.bare, 'show', `${branch}:trae-delivery.txt`]), 'delivered by remote trae',
    '合并返修后应保留原交付');
  assert.equal(git(['--git-dir', gitRemote.bare, 'rev-parse', 'refs/heads/dev']), nextBase,
    '返修也不得直接改写 dev 基线');

  const acp = readFileSync(acpLog, 'utf8').split(/\r?\n/).filter(Boolean).map((line) => JSON.parse(line) as {
    pid?: number; method?: string; params?: { sessionId?: string };
  });
  const linked = db.sqlite.prepare(
    'SELECT native_id AS nativeId FROM remote_chat_links WHERE agent_id = ? AND session_id = ?',
  ).get('trae-e2e', first.session.id) as { nativeId: string } | undefined;
  assert.ok(linked?.nativeId, '首轮 ACP 原生会话应已绑定到 Daxe 远程会话');
  const promptEntries = acp.filter((entry) => entry.method === 'session/prompt');
  assert.equal(promptEntries.length, 2, '首轮与合并返修各一次会话提示');
  const turnPids = new Set(promptEntries.map((entry) => entry.pid));
  const turnNew = acp.filter((entry) => turnPids.has(entry.pid) && entry.method === 'session/new');
  const turnLoad = acp.filter((entry) => turnPids.has(entry.pid) && entry.method === 'session/load');
  assert.equal(turnNew.length, 1, '只有首轮新建 ACP 会话');
  assert.equal(turnLoad.length, 1, '合并返修应通过 session/load 续接原生 ACP 会话');
  assert.equal(turnLoad[0]?.params?.sessionId, linked.nativeId,
    'session/load 必须携带首轮绑定的 ACP 原生会话 ID');
});
