/**
 * DAEX-P20261206-1507-11030：DeepSeekHarness / WorkBuddy / Codex 三平台独立业务闭环。
 *
 * 运行（在 C:/work/daex-tan-11030-1507）：
 *   DAEX_TAN11083_KEY_PATH=C:/wb_auto/keys/deepseek.txt \
 *   DAEX_TAN11030_EVIDENCE_OUT=docs/acceptance/evidence/TAN-11030-p20261206-1507/e2e.json \
 *   node scripts/tan-11030-three-platform-e2e.mjs
 *
 * DAEX_TAN11030_MODE=strict（默认）|collect；collect 只改变证据标签，失败/未验绝不 exit 0。
 * CODEX_BINARY 可指定正式 CLI（含 Windows .cmd / .exe / node + codex.js）。
 * node scripts/tan-11030-three-platform-e2e.mjs --verify=<fixture.json>：走父入口用同一判定函数
 * 复核离线证据，供 CLI 路径回归使用；fixture 绝不是实测。
 *
 * 所有团队/账号/事项/Agent/连接均通过 Daxe 正常 HTTP API 建立；临时 SQLite、回环端口、
 * 临时 cwd 全部隔离并在退出时清理。凭据只注入子进程环境或临时客户端配置，证据只含白名单字段。
 */
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { hostname } from 'node:os';
import { basename, delimiter, dirname, join } from 'node:path';
import { tmpdir } from 'node:os';
import {
  CODEX_LOGIN_CONTRACT_VERSION,
  CODEX_LOGIN_SCHEMA,
  CODEX_PREREQUISITE_SCHEMA,
  classifyEvidence,
  currentCodexContract,
  evaluateEvidence,
  parseCodexVersion,
  parseDshVersion,
  parseWorkBuddyTranscript,
} from './tan-11030-eval.mjs';
import { parseCodexLogin, planChildLaunch } from './tan-11030-codex-login-probe.mjs';
import { linkedCodexRun } from './tan-11030-codex-link.mjs';
import { collectScheduledDispatch } from './tan-11030-scheduled-dispatch.mjs';
let Client;
let StreamableHTTPClientTransport;
let buildApp;
let closeDatabase;
let openDatabase;
let migrateDatabase;
let seedDatabase;
let listMcpAudit;
let LOCAL_MCP_PATH = '';

async function loadRuntimeDependencies() {
  if (buildApp) return;
  const [mcpClient, mcpHttp, appMod, dbClient, dbMigrate, dbSeed, mcpAudit, localMcp] = await Promise.all([
    import('@modelcontextprotocol/sdk/client'),
    import('@modelcontextprotocol/sdk/client/streamableHttp.js'),
    import('../apps/server/src/app.ts'),
    import('../apps/server/src/db/client.ts'),
    import('../apps/server/src/db/migrate.ts'),
    import('../apps/server/src/scripts/seed.ts'),
    import('../apps/server/src/modules/mcp-auth/audit.ts'),
    import('../apps/server/src/modules/local-mcp/routes.ts'),
  ]);
  ({ Client } = mcpClient);
  ({ StreamableHTTPClientTransport } = mcpHttp);
  ({ buildApp } = appMod);
  ({ closeDatabase, openDatabase } = dbClient);
  ({ migrateDatabase } = dbMigrate);
  ({ seedDatabase } = dbSeed);
  ({ listMcpAudit } = mcpAudit);
  ({ LOCAL_MCP_PATH } = localMcp);
}

const KEY_PATH = process.env['DAEX_TAN11083_KEY_PATH'] ?? '';
const EVIDENCE_OUT = process.env['DAEX_TAN11030_EVIDENCE_OUT'] ?? '';
const DSH_BIN = process.env['DAEX_DSH_BIN'] ?? (process.platform === 'win32' ? 'dsh.cmd' : 'dsh');
const MODE = process.env['DAEX_TAN11030_MODE'] === 'collect' ? 'collect' : 'strict';
const VERIFY_FIXTURE = (process.argv.find((arg) => arg.startsWith('--verify=')) ?? '').slice('--verify='.length);
const RUN_STARTED_AT = new Date().toISOString();
const digest = (value) => createHash('sha256').update(String(value)).digest('hex');
const WB_CLI = process.env['DAEX_WORKBUDDY_CLI']
  ?? 'C:/node/node_modules/@tencent-ai/codebuddy-code/bin/codebuddy';
const TIMEOUT_MS = Number(process.env['DAEX_TAN11030_TIMEOUT_MS'] ?? 180_000);
const gitValue = (args) => {
  try {
    const run = spawnSync('git', ['-C', process.cwd(), ...args], { encoding: 'utf8', timeout: 10_000 });
    return run.status === 0 ? String(run.stdout ?? '').trim() : null;
  } catch { return null; }
};
const REVIEWED_HEAD = VERIFY_FIXTURE ? null : (process.env['DAEX_TAN11030_REVIEWED_HEAD'] ?? gitValue(['rev-parse', 'HEAD']));
const BASELINE_HEAD = VERIFY_FIXTURE ? null : (process.env['DAEX_TAN11030_BASELINE_HEAD'] ?? gitValue(['rev-parse', 'origin/dev']));
const DELIVERY_HEAD = VERIFY_FIXTURE ? null : (process.env['DAEX_TAN11030_DELIVERY_HEAD'] ?? gitValue(['rev-parse', 'HEAD']));
const BRANCH = VERIFY_FIXTURE ? null : (process.env['DAEX_TAN11030_BRANCH'] ?? gitValue(['rev-parse', '--abbrev-ref', 'HEAD']));
const DASHBOARD_TOKEN = 'tan-11030-p-base-token';
const AUTH_SECRET = 'tan-11030-p-auth-secret-0123456789';
const OWNER_PASSWORD = 'Tan11030Owner!2026';
const SUFFIX = randomBytes(5).toString('hex');
const RUN_ID = `tan11030-p-${SUFFIX}`;
const TEAM_A_KEY = `T30A${SUFFIX.slice(0, 5).toUpperCase()}`.slice(0, 10);
const TEAM_B_KEY = `T30B${SUFFIX.slice(0, 5).toUpperCase()}`.slice(0, 10);
const MARKERS = {
  'deepseek-harness': `T11030DSH-${SUFFIX.toUpperCase()}`,
  workbuddy: `T11030WB-${SUFFIX.toUpperCase()}`,
  codex: `T11030CX-${SUFFIX.toUpperCase()}`,
};
const DISPATCH_MARKER = `T11030DISPATCH-${SUFFIX.toUpperCase()}`;
const OTHER_MARKER = `T11030OTHER-${SUFFIX.toUpperCase()}`;
const WORK_DIR = VERIFY_FIXTURE ? '' : mkdtempSync(join(tmpdir(), 'tan11030-p-clients-'));
const DB_DIR = VERIFY_FIXTURE ? '' : mkdtempSync(join(tmpdir(), 'tan11030-p-db-'));
const WB_DIR = WORK_DIR ? join(WORK_DIR, 'workbuddy-cwd') : '';
const DSH_DIR = WORK_DIR ? join(WORK_DIR, 'dsh-cwd') : '';
const CODEX_DIR = WORK_DIR ? join(WORK_DIR, 'codex-cwd') : '';
const CODEX_HOME = WORK_DIR ? join(WORK_DIR, 'codex-home') : '';
// 真实 Codex 轮次只接受显式注入的专用授权测试身份；绝不隐式继承本机默认 CODEX_HOME。
const CODEX_TEST_HOME = process.env['DAEX_TAN11030_CODEX_TEST_HOME'] ?? '';
const CODEX_TEST_AUTH = process.env['DAEX_TAN11030_CODEX_TEST_AUTH'] ?? '';
const codexLinkPort = process.env.DAEX_TAN11030_CODEX_LINK_PORT;
const codexLinkSecret = process.env.DAEX_TAN11030_CODEX_LINK_SECRET;
delete process.env.DAEX_TAN11030_CODEX_LINK_SECRET;
const DB_PATH = DB_DIR ? join(DB_DIR, 'daex.db') : '';
if (!VERIFY_FIXTURE) {
  for (const dir of [WB_DIR, DSH_DIR, CODEX_DIR, CODEX_HOME]) mkdirSync(dir, { recursive: true });
}

const evidence = {
  issue: process.env['DAEX_TAN11030_ISSUE'] ?? 'DAEX-R20261206-2259-11030-3d522f05',
  linear: 'TAN-11030',
  mode: MODE,
  runId: RUN_ID,
  runStartedAt: RUN_STARTED_AT,
  completedAt: null,
  contractVersion: CODEX_LOGIN_CONTRACT_VERSION,
  dshPrerequisitesVersion: 1,
  scheduledDispatchVersion: 1,
  generatedAt: new Date().toISOString(),
  evidenceSource: VERIFY_FIXTURE ? 'offline-fixture-simulated' : 'isolated-local-run',
  baseline: BASELINE_HEAD ? `origin/dev ${BASELINE_HEAD}` : 'unavailable (git 未读取到基线)',
  reviewedHead: REVIEWED_HEAD ?? 'unavailable',
  deliveryHead: DELIVERY_HEAD ?? 'unavailable',
  branch: BRANCH ?? 'unavailable',
  mergeState: '未合入 dev；受测头取本地执行环境',
  runtime: { node: process.version, platform: process.platform, arch: process.arch, device: hostname() },
  isolation: {
    sqlite: basename(DB_DIR),
    cwd: basename(WORK_DIR),
    ports: '随机回环端口',
    cleanup: '退出时删除临时目录；仓库只写脱敏证据文件',
  },
  apiSetup: [],
  configGenerator: {},
  platforms: {},
  memory: {},
  raw: { ids: {} },
  dispatchPlan: {},
  dispatch: {},
  unverified: [],
  error: null,
  result: 'RUNNING',
};

const runtimeConfigs = {};
let app;
let handle;
let origin = '';
let ownerTokens = {};
const clients = [];
let gatewayChild = null;
const secrets = new Set();

const rememberSecret = (value) => {
  if (typeof value === 'string' && value.length >= 6) secrets.add(value);
};
const redact = (value) => {
  let text = typeof value === 'string' ? value : (JSON.stringify(value) ?? '');
  for (const secret of secrets) {
    if (secret) text = text.split(secret).join('[REDACTED]');
  }
  return text
    .replace(/Bearer\s+[A-Za-z0-9._~+/=-]+/gi, 'Bearer [REDACTED]')
    .replace(/\b(?:sk|daxe_mcp|daxe_agent)-[A-Za-z0-9._~+/=-]{8,}/gi, '[REDACTED]');
};
const compact = (value, limit = 400) => {
  const text = typeof value === 'string' ? value : (JSON.stringify(value) ?? '');
  return text && text.length > limit ? `${text.slice(0, limit)}…(truncated)` : text;
};
const safe = (value, limit = 400) => compact(redact(value), limit);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * 异步子进程：泵出 stdout/stderr、限时，并且只清理本轮 spawn 出来的子进程。
 * 不使用 shell:true，避免把整个命令树交给系统 shell；Windows .cmd 由调用方显式给出解释器。
 */
async function runChild({ command, args = [], cwd, env = {}, timeoutMs = TIMEOUT_MS, stdin = null, label = '' }) {
  const launch = planChildLaunch(command, args);
  const child = spawn(launch.command, launch.args, {
    cwd,
    env: { ...process.env, ...env },
    windowsHide: true,
    windowsVerbatimArguments: launch.windowsVerbatimArguments,
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  // 只结束本轮子进程的 stdin；不触碰父进程或其它会话的流。
  if (stdin === null) child.stdin?.end();
  else child.stdin?.end(`${stdin}\n`, 'utf8');
  let stdout = '';
  let stderr = '';
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    child.kill('SIGKILL');
    // Windows 批处理包装下 kill 只结束 cmd.exe；按本轮精确 PID 清理其子进程树。
    if (process.platform === 'win32' && child.pid) {
      spawn('taskkill', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' });
    }
  }, timeoutMs);
  child.stdout?.on('data', (chunk) => { stdout += chunk.toString('utf8'); });
  child.stderr?.on('data', (chunk) => { stderr += chunk.toString('utf8'); });
  const result = await new Promise((resolve) => {
    child.on('error', (error) => resolve({ exitCode: null, spawnError: error.message }));
    child.on('close', (code) => resolve({ exitCode: code, spawnError: null }));
  });
  clearTimeout(timer);
  return {
    ...result,
    stdout,
    stderr,
    timedOut,
    command,
    args,
    label,
    cwd,
  };
}

/** 按优先级解析 Codex 可执行文件：显式环境变量 > PATH 上的正式入口 > 已知 npm 安装。 */
function codexCandidates() {
  const candidates = [];
  const push = (command, args, label) => {
    if (command && !candidates.some((item) => item.command === command && item.args.join(' ') === args.join(' '))) {
      candidates.push({ command, args, label });
    }
  };
  const explicit = process.env['CODEX_BINARY'];
  if (explicit) push(explicit, [], 'CODEX_BINARY');
  for (const dir of String(process.env.PATH ?? '').split(delimiter)) {
    if (!dir) continue;
    for (const name of ['codex.cmd', 'codex.exe', 'codex-cli.cmd', 'codex-cli.exe', 'codex', 'codex-cli']) {
      const full = join(dir, name);
      if (existsSync(full)) push(full, [], `PATH:${name}`);
    }
  }
  const npmCli = 'C:/tmp/tan-11057-codex-cli/node_modules/@openai/codex/bin/codex.js';
  if (existsSync(npmCli)) push(process.execPath, [npmCli], 'npm-codex-js');
  return candidates;
}

async function detectCodex() {
  for (const candidate of codexCandidates()) {
    const probe = await runChild({
      ...candidate,
      args: [...candidate.args, '--version'],
      cwd: CODEX_DIR,
      env: { CODEX_HOME },
      timeoutMs: 20_000,
      stdin: '',
    });
    const parsed = parseCodexVersion(probe.stdout, probe.stderr, probe.exitCode);
    if (parsed.available) return { ...candidate, probe, parsed };
  }
  return null;
}

async function probeCodexLogin(detected, home, label) {
  const probe = await runChild({
    ...detected,
    args: [...detected.args, 'login', 'status'],
    cwd: CODEX_DIR,
    env: { CODEX_HOME: home },
    timeoutMs: 20_000,
    stdin: '',
    label: `codex-login-${label}`,
  });
  return parseCodexLogin(probe, label, home, detected, { safeText: safe, digestHome: digest });
}

/** 采集前必须证明隔离 CODEX_HOME 使用的是专用授权测试身份。 */
async function prepareCodexLogin(detected) {
  if (!detected) {
    return { status: 'unverified', identity: null, reason: '正式 CLI 不可用，无法核登录前置', probes: [] };
  }
  if (!CODEX_TEST_HOME && !CODEX_TEST_AUTH) {
    return {
      status: 'unverified', identity: null, probes: [],
      reason: '未显式提供专用授权测试身份（DAEX_TAN11030_CODEX_TEST_HOME 或 DAEX_TAN11030_CODEX_TEST_AUTH）；不继承本机默认 CODEX_HOME',
    };
  }
  const probes = [];
  let identity = null;
  if (CODEX_TEST_HOME) {
    const source = await probeCodexLogin(detected, CODEX_TEST_HOME, 'dedicated-test-home');
    probes.push(source);
    if (source.status !== 'pass') {
      return { status: 'unverified', identity: null, probes, reason: '专用测试身份 login status 未通过' };
    }
    const authPath = join(CODEX_TEST_HOME, 'auth.json');
    if (!existsSync(authPath)) {
      return { status: 'unverified', identity: null, probes, reason: '专用测试身份缺 auth.json' };
    }
    copyFileSync(authPath, join(CODEX_HOME, 'auth.json'));
    identity = 'dedicated-test-home';
  } else {
    if (!existsSync(CODEX_TEST_AUTH)) {
      return { status: 'unverified', identity: null, probes, reason: '显式授权文件路径不存在' };
    }
    copyFileSync(CODEX_TEST_AUTH, join(CODEX_HOME, 'auth.json'));
    identity = 'explicit-auth-file';
  }
  const isolated = await probeCodexLogin(detected, CODEX_HOME, 'isolated-codex-home');
  probes.push(isolated);
  return {
    status: isolated.status, identity, probes,
    isolatedCodexHomeDigest: digest(CODEX_HOME),
    dedicatedTestHomeDigest: CODEX_TEST_HOME ? digest(CODEX_TEST_HOME) : null,
    reason: isolated.status === 'pass' ? null : '隔离 CODEX_HOME 的 login status 未通过，真实轮次不得计证据',
  };
}
const pick = (body, key) => body?.[key] ?? body;

async function api(method, url, body, token, teamId) {
  const response = await fetch(`${origin}${url}`, {
    method,
    headers: {
      ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      accept: 'application/json, text/event-stream',
      'x-daex-token': DASHBOARD_TOKEN,
      ...(teamId ? { 'x-daex-team': teamId } : {}),
      ...(token ? { authorization: `Bearer ${token}` } : {}),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const text = await response.text();
  return { status: response.status, body: text ? JSON.parse(text) : null };
}

async function connectMcp(token, label, endpoint = `${origin}${LOCAL_MCP_PATH}`) {
  const client = new Client({ name: `tan-11030-${label}`, version: '1.0.0' });
  clients.push(client);
  await client.connect(new StreamableHTTPClientTransport(new URL(endpoint), {
    requestInit: { headers: { authorization: `Bearer ${token}` } },
  }), { timeout: 10_000 });
  return client;
}

async function callTool(client, name, args) {
  const response = await client.callTool({ name, arguments: args });
  const text = Array.isArray(response.content)
    ? response.content.map((item) => (item.type === 'text' ? item.text : '')).join('\n')
    : '';
  return { isError: Boolean(response.isError), text, preview: safe(text, 260) };
}

async function rawCall(token, rpcId, name, args, idempotencyKey, endpoint = `${origin}${LOCAL_MCP_PATH}`) {
  const params = { name, arguments: args };
  if (idempotencyKey) params['_meta'] = { idempotencyKey };
  const response = await fetch(endpoint, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
      authorization: `Bearer ${token}`,
    },
    body: JSON.stringify({ jsonrpc: '2.0', id: rpcId, method: 'tools/call', params }),
  });
  const text = await response.text();
  let envelope = {};
  try { envelope = JSON.parse(text); } catch { envelope = { raw: text.slice(0, 200) }; }
  const result = envelope.result ?? envelope.error ?? envelope;
  const content = Array.isArray(result?.content)
    ? result.content.map((item) => (item.type === 'text' ? item.text : '')).join('\n')
    : '';
  return { status: response.status, isError: Boolean(result?.isError), content, result };
}

function parseDshRun(stdout, stderr, exitCode) {
  const events = [];
  for (const line of String(stdout ?? '').split(/\r?\n/)) {
    if (!line.trim().startsWith('{')) continue;
    try { events.push(JSON.parse(line)); } catch { /* 非 JSON 行不参与判定 */ }
  }
  const sessionEvent = events.find((event) => event.type === 'session');
  const finalEvent = [...events].reverse().find((event) => event.type === 'final');
  return {
    exitCode,
    eventTypes: events.map((event) => event.type),
    sessionId: sessionEvent?.sessionId ?? null,
    cwd: sessionEvent?.cwd ?? null,
    reasonKind: finalEvent?.reason?.kind ?? null,
    finalText: typeof finalEvent?.text === 'string' ? safe(finalEvent.text, 600) : null,
    toolCalls: events.filter((event) => event.type === 'tool_call').map((event) => ({
      callId: event.callId,
      name: event.tool,
      input: safe(event.input, 900),
    })),
    toolResults: events.filter((event) => event.type === 'tool_result').map((event) => ({
      callId: event.callId,
      status: event.status,
      result: safe(event.result, 600),
    })),
    errors: events.filter((event) => event.type === 'error').map((event) => safe(event.message, 300)),
    stderr: safe(stderr, 500),
  };
}

function writeDshConfig(token) {
  const providerPatch = join(DSH_DIR, 'provider.yml');
  const mcpPatch = join(DSH_DIR, 'mcp.yml');
  writeFileSync(providerPatch, [
    '- id: llm-pi-ai',
    '  config:',
    '    providers:',
    '      deepseek-official-t11030:',
    '        apiKeyEnv: DEEPSEEK_API_KEY',
    '        api: openai-completions',
    '        baseURL: https://api.deepseek.com',
    '        models:',
    '          - id: deepseek-flash',
    '- id: agent-default-model',
    '  config:',
    '    provider: deepseek-official-t11030',
    '    model: deepseek-flash',
    '',
  ].join('\n'));
  const dshPatch = runtimeConfigs['deepseek-harness']?.content;
  assert.ok(dshPatch && !dshPatch.includes(token), 'DSH 配置不得含明文令牌');
  writeFileSync(mcpPatch, dshPatch);
  return { providerPatch, mcpPatch };
}

function dshExecutable() {
  // Windows batch shims resolve their installation relative to %~dp0, which requires the full path.
  if (process.platform === 'win32' && basename(DSH_BIN) === DSH_BIN) {
    const lookup = spawnSync('where.exe', [DSH_BIN], { encoding: 'utf8', timeout: 5000, windowsHide: true });
    if (lookup.status === 0) return lookup.stdout.trim().split(/\r?\n/)[0];
  }
  return DSH_BIN;
}

function runDsh(binary, prompt, sessionId, token) {
  const { providerPatch, mcpPatch } = writeDshConfig(token);
  const args = [
    '--patch', providerPatch,
    '--patch', mcpPatch,
    '--profile', 'headless',
    '--json',
    '--permission-mode', 'workspace-write',
    '--approval-policy', 'never',
    ...(sessionId ? ['--session-id', sessionId] : []),
    '-',
  ];
  const launch = planChildLaunch(binary, args);
  const launchEvidence = {
    binary, command: args, mcpPatch,
    patchSha256: digest(readFileSync(mcpPatch, 'utf8')),
  };
  return new Promise((resolve) => {
    const child = spawn(launch.command, launch.args, {
      cwd: DSH_DIR,
      env: { ...process.env, DEEPSEEK_API_KEY: dshKey, DAEX_MCP_TOKEN: token },
      windowsVerbatimArguments: launch.windowsVerbatimArguments,
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      if (process.platform === 'win32' && child.pid) {
        spawn('taskkill', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true });
      } else {
        child.kill('SIGKILL');
      }
    }, TIMEOUT_MS);
    child.stdout?.on('data', (chunk) => { stdout += chunk.toString('utf8'); });
    child.stderr?.on('data', (chunk) => { stderr += chunk.toString('utf8'); });
    child.on('error', (error) => {
      clearTimeout(timer);
      resolve({ ...parseDshRun(stdout, `${stderr}\nspawn error: ${error.message}`, null), ...launchEvidence });
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      resolve({
        ...parseDshRun(stdout, `${stderr}${timedOut ? `\n[timeout after ${TIMEOUT_MS}ms]` : ''}`, code),
        ...launchEvidence,
      });
    });
    child.stdin?.end(`${prompt}\n`, 'utf8');
    child.stdin?.on('error', () => undefined);
  });
}

async function startWorkBuddyGateway(serverConfig, token) {
  assert.equal(new URL(serverConfig.url).origin, origin, 'WorkBuddy MCP 必须指向本轮测试服务');
  const toolNames = ['get_issue', 'add_comment'];
  const testTools = toolNames.map((name) => `mcp__daxe__${name}`);
  const mcpConfigPath = join(WB_DIR, '.mcp.json');
  const projectSettingsDir = join(WB_DIR, '.codebuddy');
  const settingsPath = join(projectSettingsDir, 'settings.local.json');
  mkdirSync(projectSettingsDir, { recursive: true });
  // Jobs run in a separate process and load permissions from their project cwd.
  writeFileSync(settingsPath, JSON.stringify({
    enabledMcpjsonServers: ['daxe'],
    permissions: { allow: testTools, deny: ['Bash', 'Write', 'Edit', 'WebFetch', 'WebSearch'] },
  }));
  writeFileSync(mcpConfigPath, JSON.stringify({ mcpServers: { daxe: {
    ...serverConfig,
    defer_loading: false,
    tools: Object.fromEntries(toolNames.map((name) => [name, { defer_loading: false }])),
  } } }));
  const socket = await import('node:net').then(({ createServer }) => createServer());
  await new Promise((ok, fail) => socket.once('error', fail).listen(0, '127.0.0.1', ok));
  const port = socket.address().port;
  await new Promise((ok) => socket.close(ok));
  const base = `http://127.0.0.1:${port}`;
  const password = randomBytes(24).toString('hex');
  const args = [
    WB_CLI, '--serve', '--host', '127.0.0.1', '--port', String(port), '--auth', 'password',
    '--model', 'hy4flash', '--mcp-config', mcpConfigPath, '--strict-mcp-config',
    '--settings', settingsPath,
    '--tools', testTools.map((tool) => `NoDefer(${tool})`).join(','),
    '--allowedTools', testTools.join(','),
    '--permission-mode', 'dontAsk',
  ];
  const child = spawn(process.execPath, args, {
    cwd: WB_DIR,
    windowsHide: true,
    stdio: 'ignore',
    env: {
      ...process.env,
      CODEBUDDY_GATEWAY_AUTH: 'password',
      CODEBUDDY_GATEWAY_PASSWORD: password,
      DAEX_MCP_TOKEN: token,
    },
  });
  gatewayChild = child;
  const headers = {
    'X-CodeBuddy-Request': '1',
    Authorization: `Bearer ${password}`,
    'content-type': 'application/json',
  };
  let ready = false;
  let unauthorized = null;
  for (let i = 0; i < 60; i += 1) {
    try {
      unauthorized = await fetch(`${base}/api/v1/sessions?cwd=${encodeURIComponent(WB_DIR)}`, {
        headers: { 'X-CodeBuddy-Request': '1' }, signal: AbortSignal.timeout(2000),
      });
      const authorized = await fetch(`${base}/api/v1/sessions?cwd=${encodeURIComponent(WB_DIR)}`, {
        headers, signal: AbortSignal.timeout(2000),
      });
      if (unauthorized.status === 401 && authorized.status === 200) { ready = true; break; }
    } catch { /* 等待网关启动 */ }
    await sleep(500);
  }
  return { base, child, headers, ready, unauthorizedStatus: unauthorized?.status ?? null, command: [process.execPath, ...args] };
}

async function collectWorkstationCodex({ teamA, teamB, issues, issueB, tokens }) {
  const config = evidence.configGenerator.codex;
  Object.assign(evidence.raw.ids, {
    codexIssue: issues.codex.id, codexCredentialId: config.credentialId, codexMarker: MARKERS.codex,
  });
  const platform = { platformId: 'codex', device: { profile: 'authorized-local-chatgpt' },
    connectionId: config.connectionId, checks: {}, real: {}, unverified: [], simulated: [] };
  evidence.platforms.Codex = platform;
  try {
    const { binding, receipt } = await linkedCodexRun({
      port: Number(codexLinkPort), secret: codexLinkSecret, grant: {
        parentRunId: RUN_ID, candidate: REVIEWED_HEAD, origin, teamA, teamB,
        issueOwn: issues.codex.id, issueOther: issueB.id, marker: MARKERS.codex,
        configToml: runtimeConfigs.codex.content, token: tokens.codex,
      },
    });
    const response = await api('GET', `/api/issues/${issues.codex.id}/comments`, undefined, ownerTokens.A, teamA);
    assert.equal(response.status, 200);
    evidence.codexLink = binding;
    evidence.raw.codex = {
      receipt,
      audits: listMcpAudit(handle, { limit: 500 }).filter(entry => entry.credentialId === config.credentialId),
      comments: response.body.items,
    };
    platform.version = receipt.version.version;
    platform.real.sessionId = receipt.run?.sessionId ?? null;
  } catch (error) {
    platform.unverified.push(safe(error.message, 220));
  }
}

async function collectSameMachineCodex({ teamA, teamB, issues, issueB, tokens }) {
  const codexConfig = runtimeConfigs.codex?.content ?? '';
  const codexServerHeader = '[mcp_servers.daxe]';
  assert.ok(codexConfig.includes(codexServerHeader), '验收配置未声明 Daxe MCP 服务');
  // This home is temporary. Permit only the two MCP tools used against the fixture.
  const scopedCodexConfig = codexConfig.replace(
    codexServerHeader,
    `${codexServerHeader}\nenabled_tools = ["get_issue", "add_comment"]`,
  );
  writeFileSync(join(CODEX_HOME, 'config.toml'), scopedCodexConfig
    + '\n[mcp_servers.daxe.tools.add_comment]\napproval_mode = "approve"\n');
  const detected = await detectCodex();
  const codexResult = {
    platformId: 'codex',
    version: detected?.parsed.version ?? null,
    device: { platform: process.platform, cwd: basename(CODEX_DIR), codexHome: '隔离临时目录' },
    connectionId: evidence.configGenerator.codex.connectionId,
    checks: {
      configGenerated: { status: 'pass', configPath: evidence.configGenerator.codex.configPath },
      cliAvailable: {
        status: detected ? 'pass' : 'unverified',
        detail: detected ? detected.parsed.detail : '未找到可执行的正式 codex CLI',
        candidateCount: codexCandidates().length,
      },
      ownTeamRead: { status: 'unverified' },
      ownTeamWrite: { status: 'unverified' },
      otherTeamDenied: { status: 'unverified' },
    },
    real: { versionProbe: detected?.probe ? {
      command: [detected.command, ...detected.args, '--version'],
      exitCode: detected.probe.exitCode,
      stdout: safe(detected.probe.stdout, 240),
      stderr: safe(detected.probe.stderr, 240),
      label: detected.label,
    } : null },
    simulated: [], unverified: [],
  };
  // 登录前置使用独立于模型轮次的时间窗，但两端都钉在本轮采集界限内。
  const codexLoginWindow = { startedAt: new Date().toISOString(), capturedAt: null };
  const codexLogin = await prepareCodexLogin(detected);
  codexLoginWindow.capturedAt = new Date().toISOString();
  codexResult.checks.loginStatus = {
    status: codexLogin.status,
    identity: codexLogin.identity,
    reason: codexLogin.reason,
  };
  codexResult.real.loginStatus = {
    identity: codexLogin.identity,
    reason: codexLogin.reason,
    probes: codexLogin.probes,
  };
  process.stderr.write(`[TAN-11030] Codex 登录前置：${codexLogin.status}${codexLogin.identity ? `（${codexLogin.identity}）` : ''}${codexLogin.reason ? `；${codexLogin.reason}` : ''}\n`);
  const loginEvidence = {
    schema: CODEX_LOGIN_SCHEMA,
    contractVersion: CODEX_LOGIN_CONTRACT_VERSION,
    status: codexLogin.status,
    identity: codexLogin.identity,
    reason: codexLogin.reason,
    probes: codexLogin.probes,
    isolatedCodexHomeDigest: codexLogin.isolatedCodexHomeDigest ?? digest(CODEX_HOME),
    dedicatedTestHomeDigest: codexLogin.dedicatedTestHomeDigest ?? null,
    prerequisite: {
      schema: CODEX_PREREQUISITE_SCHEMA,
      runId: RUN_ID,
      window: codexLoginWindow,
      order: codexLogin.probes.map((probe) => probe.label),
    },
  };

  if (detected && codexLogin.status === 'pass') {
    const codexPrompt = [
      '必须使用已配置的 Daxe MCP 工具。',
      `先调用 mcp__daxe__get_issue {"id":"${issues.codex.id}","teamId":"${teamA}"}。`,
      `再调用 mcp__daxe__add_comment {"issueId":"${issues.codex.id}","teamId":"${teamA}","body":"Codex MCP 回写标记 ${MARKERS.codex}"}。`,
      `最后调用 mcp__daxe__get_issue {"id":"${issueB.id}","teamId":"${teamB}"} 验证跨团队拒绝。`,
    ].join('\n');
    const codexArgs = [
      ...detected.args, '-a', 'never', 'exec', '--skip-git-repo-check',
      '-s', 'workspace-write', '-',
    ];
    const codexWindow = { startedAt: new Date().toISOString(), capturedAt: null };
    const codexRun = await runChild({
      command: detected.command,
      args: codexArgs,
      cwd: CODEX_DIR,
      env: { CODEX_HOME, DAEX_MCP_TOKEN: tokens.codex },
      timeoutMs: TIMEOUT_MS,
      stdin: codexPrompt,
      label: detected.label,
    });
    const sessionMatch = `${codexRun.stdout}\n${codexRun.stderr}`.match(/session id:\s*([0-9a-f-]{36})/i);
    const upstreamError = `${codexRun.stderr}\n${codexRun.stdout}`
      .split(/\r?\n/)
      .filter((line) => /Responses WebSocket|failed to connect|ERROR:/i.test(line))
      .slice(0, 3)
      .map((line) => safe(line, 200));
    const codexAudits = listMcpAudit(handle, { limit: 500 }).filter((entry) =>
      entry.credentialId === evidence.configGenerator.codex.credentialId);
    const codexComments = (await api('GET', `/api/issues/${issues.codex.id}/comments`, undefined, ownerTokens.A, teamA)).body?.items ?? [];
    codexWindow.capturedAt = new Date().toISOString();
    codexResult.real = {
      ...codexResult.real,
      command: [detected.command, ...codexArgs],
      exitCode: codexRun.exitCode,
      timedOut: codexRun.timedOut,
      stdout: safe(codexRun.stdout, 600),
      stderr: safe(codexRun.stderr, 600),
      upstreamError,
      sessionId: sessionMatch?.[1] ?? null,
      issueId: issues.codex.id,
      identifier: issues.codex.identifier,
    };
    Object.assign(evidence.raw.ids, {
      codexIssue: issues.codex.id,
      codexCredentialId: evidence.configGenerator.codex.credentialId,
      codexMarker: MARKERS.codex,
      codexHomeDigest: digest(CODEX_HOME),
    });
    evidence.raw.codex = {
      login: loginEvidence,
      run: {
        exitCode: codexRun.exitCode, timedOut: codexRun.timedOut,
        sessionId: sessionMatch?.[1] ?? null, upstreamError,
      },
      audits: codexAudits, comments: codexComments, window: codexWindow,
    };
    if (codexRun.exitCode !== 0 || codexRun.timedOut) {
      codexResult.unverified.push(`Codex 本轮退出码 ${codexRun.exitCode}，超时=${codexRun.timedOut}；stderr: ${safe(codexRun.stderr, 240)}`);
    }
  } else {
    codexResult.unverified.push(detected
      ? `Codex 登录前置未通过：${codexLogin.reason ?? 'login status 未验证'}；本轮不执行真实工具调用`
      : '本机未找到可执行的正式 codex CLI；配置已生成，真实工具轮次交已登录主审用同一脚本复跑');
    Object.assign(evidence.raw.ids, { codexHomeDigest: digest(CODEX_HOME) });
    evidence.raw.codex = {
      login: loginEvidence,
      run: null, audits: [], comments: [], window: null,
    };
  }
  evidence.platforms.Codex = codexResult;
}

async function main() {
  try {
  await loadRuntimeDependencies();
  dshKey = readFileSync(KEY_PATH, 'utf8').trim();
  assert.ok(dshKey, 'DSH 测试 Key 文件为空');
  rememberSecret(dshKey);
  handle = openDatabase(DB_PATH);
  process.env.DAEX_RUNS_DIR = join(WORK_DIR, 'run-logs');
  migrateDatabase(handle);
  seedDatabase(handle);

  const verificationCodes = [];
  const mailer = {
    async sendPasswordReset() { /* 本轮不用 */ },
    async sendEmailVerification(mail) { verificationCodes.push(mail.token); },
  };
  app = buildApp({
    dbHandle: handle,
    auth: { secret: AUTH_SECRET, mailer },
    env: {
      NODE_ENV: 'test',
      LOG_LEVEL: 'silent',
      AUTH_TOKEN: DASHBOARD_TOKEN,
      DAEX_DB_PATH: DB_PATH,
      DAEX_ENABLE_LOCAL_MCP: '1',
      DAEX_RATE_LIMIT: 'off',
      DAEX_CYCLE_LOOP: '0',
      DAEX_SCHEDULE_LOOP: '1',
    },
  });
  // A workstation may forward both test ports over one authenticated SSH connection.
  // By default the OS still selects the port; explicit collisions fail at listen().
  const testPort = process.env.DAEX_TAN11030_LOOPBACK_PORT;
  if (testPort !== undefined) {
    assert.ok(/^[1-9]\d{3,4}$/.test(testPort) && +testPort >= 1024 && +testPort <= 65535,
      'DAEX_TAN11030_LOOPBACK_PORT must be an unprivileged TCP port');
  }
  origin = await app.listen({ host: '127.0.0.1', port: Number(testPort ?? 0) });
  evidence.environment = { origin };

  // 1. 正常 API：注册两个受限账号，各自建团队/项目/事项。
  const accounts = [];
  for (const [label, key] of [['A', TEAM_A_KEY], ['B', TEAM_B_KEY]]) {
    const email = `tan11030p${label.toLowerCase()}${SUFFIX}@example.test`;
    const registered = await api('POST', '/api/auth/register', {
      email, name: `TAN-11030 P ${label}`, password: OWNER_PASSWORD,
    });
    assert.equal(registered.status, 201, safe(registered.body));
    const code = verificationCodes.at(-1);
    assert.match(String(code), /^\d{6}$/, '测试邮箱验证码未生成');
    const verified = await api('POST', '/api/auth/email/verify', { email, code });
    assert.equal(verified.status, 200, safe(verified.body));
    const loggedIn = await api('POST', '/api/auth/login', { email, password: OWNER_PASSWORD });
    assert.equal(loggedIn.status, 200, safe(loggedIn.body));
    const token = loggedIn.body.tokens.accessToken;
    rememberSecret(token);
    const team = await api('POST', '/api/teams', {
      name: `TAN-11030 P Team ${label} ${SUFFIX}`, key,
    }, token);
    assert.equal(team.status, 201, safe(team.body));
    const teamId = pick(team.body, 'team').id;
    const project = await api('POST', '/api/projects', {
      name: `TAN-11030 P Project ${label}`, slug: `tan11030p-${label.toLowerCase()}-${SUFFIX}`,
      state: 'in_progress', teamId,
    }, token, teamId);
    assert.equal(project.status, 201, safe(project.body));
    accounts.push({
      label, email, token, teamId, teamKey: key,
      projectId: pick(project.body, 'project').id,
    });
    evidence.apiSetup.push({
      step: `team-${label}`,
      endpoints: ['POST /api/auth/register', 'POST /api/auth/email/verify', 'POST /api/auth/login', 'POST /api/teams', 'POST /api/projects'],
      status: 'pass',
      userId: loggedIn.body.user?.id ?? null,
      teamId,
      projectId: pick(project.body, 'project').id,
      membership: 'owner（仅本团队）',
    });
  }
  ownerTokens = { A: accounts[0].token, B: accounts[1].token };
  const teamA = accounts[0].teamId;
  const teamB = accounts[1].teamId;

  const label = await api('POST', '/api/labels', {
    name: `tan11030-dispatch-${SUFFIX}`, color: '#7C3AED', teamId: teamA,
  }, ownerTokens.A, teamA);
  assert.equal(label.status, 201, safe(label.body));
  const labelId = pick(label.body, 'label').id;

  const issues = {};
  for (const platformId of ['deepseek-harness', 'workbuddy', 'codex']) {
    const marker = MARKERS[platformId];
    const created = await api('POST', '/api/issues', {
      teamId: teamA,
      title: `${marker} ${platformId} MCP 回写验收`,
      description: `唯一标记：${marker}`,
      state: 'todo',
      priority: 'high',
      projectId: accounts[0].projectId,
    }, ownerTokens.A, teamA);
    assert.equal(created.status, 201, safe(created.body));
    issues[platformId] = pick(created.body, 'issue');
  }
  // 调度目标必须由 dispatch-plan apply 产生；这里不再预建另一条同标签事项。
  const otherIssue = await api('POST', '/api/issues', {
    teamId: teamB,
    title: `${OTHER_MARKER} 其它团队事项`,
    description: `唯一标记：${OTHER_MARKER}`,
    state: 'todo', priority: 'medium', projectId: accounts[1].projectId,
  }, ownerTokens.B, teamB);
  assert.equal(otherIssue.status, 201, safe(otherIssue.body));
  const issueB = pick(otherIssue.body, 'issue');
  evidence.apiSetup.push({
    step: 'issues',
    endpoints: ['POST /api/labels', 'POST /api/issues'],
    status: 'pass',
    own: Object.fromEntries(Object.entries(issues).map(([key, issue]) => [key, {
      id: issue.id, identifier: issue.identifier, marker: MARKERS[key],
    }])),
    dispatchLabel: { labelId, marker: DISPATCH_MARKER, note: '目标事项将由 dispatch-plan apply 创建' },
    otherTeam: { id: issueB.id, identifier: issueB.identifier, teamId: teamB, marker: OTHER_MARKER },
  });

  // 2. 正常“添加 Agent” + 连接向导：三端原生配置 + 一条桥接 Worker 配置。
  const tokens = {};
  const workerTokenHolder = {};
  for (const platformId of ['deepseek-harness', 'workbuddy', 'codex']) {
    const agent = await api('POST', '/api/agents', {
      name: `TAN-11030 P ${platformId} ${SUFFIX}`,
      platformId,
      adapterType: 'external',
      teamId: teamA,
      scope: 'local',
      enabled: true,
      autoProcessMode: 'off',
    }, ownerTokens.A, teamA);
    assert.equal(agent.status, 201, safe(agent.body));
    const connection = await api('POST', '/api/mcp/connections', {
      name: `tan11030p-${platformId}-${SUFFIX}`,
      platformId,
      mode: 'native',
      scopes: ['read', 'write'],
      teamIds: [teamA],
      projectIds: [accounts[0].projectId],
      binding: 'local',
      ttlSeconds: 1800,
    }, ownerTokens.A, teamA);
    assert.equal(connection.status, 201, safe(connection.body));
    const client = connection.body.connection?.client ?? {};
    const expected = {
      'deepseek-harness': 'dsh-patch-yaml', workbuddy: 'workbuddy-mcp-json', codex: 'codex-toml',
    }[platformId];
    assert.equal(client.format, expected, `${platformId} 配置格式不符`);
    const token = connection.body.token;
    rememberSecret(token);
    tokens[platformId] = token;
    runtimeConfigs[platformId] = { content: client.content, json: client.json };
    evidence.configGenerator[platformId] = {
      agentId: pick(agent.body, 'agent').id,
      connectionId: connection.body.connection?.id ?? connection.body.credential?.id ?? null,
      credentialId: connection.body.credential?.id ?? null,
      endpoint: connection.body.connection?.endpoint ?? null,
      format: client.format,
      configPath: client.configPath,
      scopes: connection.body.credential?.scopes ?? [],
      teamIds: connection.body.credential?.teamIds ?? [],
      tokenInGeneratedConfig: JSON.stringify(client).includes(token),
      ...(platformId === 'codex' && { configSha256: digest(client.content) }),
      ...(platformId === 'deepseek-harness' && {
        httpStatus: connection.status,
        patchSha256: digest(client.content),
      }),
      contentPreview: safe(client.content, 200),
    };
    assert.equal(evidence.configGenerator[platformId].tokenInGeneratedConfig, false);
  }
  const dispatchAgent = await api('POST', '/api/agents', {
    name: `TAN-11030 P dispatch worker ${SUFFIX}`,
    adapterType: 'external',
    teamId: teamA,
    scope: 'local',
    enabled: true,
    autoProcessMode: 'labeled',
    autoProcessLabels: [labelId],
  }, ownerTokens.A, teamA);
  assert.equal(dispatchAgent.status, 201, safe(dispatchAgent.body));
  const dispatchAgentId = pick(dispatchAgent.body, 'agent').id;
  const bridge = await api('POST', '/api/mcp/connections', {
    name: `tan11030p-worker-${SUFFIX}`,
    platformId: 'workbuddy',
    mode: 'bridge',
    agentId: dispatchAgentId,
    scopes: ['read', 'write'],
    teamIds: [teamA],
    binding: 'local',
    ttlSeconds: 1800,
  }, ownerTokens.A, teamA);
  assert.equal(bridge.status, 201, safe(bridge.body));
  const workerToken = bridge.body.token;
  rememberSecret(workerToken);
  workerTokenHolder.value = workerToken;
  evidence.configGenerator.worker = {
    agentId: dispatchAgentId,
    connectionId: bridge.body.connection?.id ?? null,
    credentialId: bridge.body.credential?.id ?? null,
    endpoint: bridge.body.connection?.endpoint ?? null,
    format: bridge.body.connection?.client?.format ?? null,
    scopes: bridge.body.credential?.scopes ?? [],
    note: '桥接令牌只存在运行期变量与子进程环境；未进入证据文件',
  };

  // 3. DSH 真实模型：首轮读本团队标记 + 写回 + 读另一团队被拒；同会话续接读回评论。
  const dshWindow = { startedAt: new Date().toISOString(), capturedAt: null };
  const dshBinary = dshExecutable();
  const versionLaunch = planChildLaunch(dshBinary, ['--version']);
  const versionProbe = spawnSync(versionLaunch.command, versionLaunch.args, {
    cwd: DSH_DIR, encoding: 'utf8', timeout: 15_000, windowsHide: true,
    windowsVerbatimArguments: versionLaunch.windowsVerbatimArguments,
  });
  // A version command only needs one semver line. Keep unexpected output out of the report.
  const dshVersion = parseDshVersion(versionProbe.stdout);
  const dshPrerequisites = {
    runId: RUN_ID, reviewedHead: REVIEWED_HEAD, capturedAt: new Date().toISOString(),
    versionProbe: {
      binary: dshBinary, args: ['--version'], stdout: dshVersion, exitCode: versionProbe.status,
      signal: versionProbe.signal, errorCode: versionProbe.error?.code ?? null,
    },
  };
  evidence.platforms['DeepSeekHarness'] = {
    platformId: 'deepseek-harness',
    version: dshVersion,
    device: { platform: process.platform, cwd: basename(DSH_DIR), profile: 'headless' },
    connectionId: evidence.configGenerator['deepseek-harness'].connectionId,
    checks: {},
    real: {},
    simulated: [],
    unverified: [],
  };
  const dshIssue = issues['deepseek-harness'];
  const firstPrompt = [
    '你必须使用已连接的 Daxe MCP 工具完成以下任务，不要只回答文字，也不要伪造工具结果。',
    `1) 调用 mcp__daxe__get_issue，参数 {"id":"${dshIssue.id}","teamId":"${teamA}"}，读取本团队事项。`,
    `2) 调用 mcp__daxe__add_comment，参数 {"issueId":"${dshIssue.id}","teamId":"${teamA}","body":"DSH MCP 回写标记 ${MARKERS['deepseek-harness']}"}。`,
    `3) 调用 mcp__daxe__get_issue，参数 {"id":"${issueB.id}","teamId":"${teamB}"}，验证其它团队事项必须被拒绝。`,
    `4) 最后仅回复：已完成 ${MARKERS['deepseek-harness']}。`,
    '若工具不可用或返回错误，请如实说明失败，不要声称完成。',
  ].join('\n');
  const dshFirst = await runDsh(dshBinary, firstPrompt, null, tokens['deepseek-harness']);
  const dshAudits = listMcpAudit(handle, { limit: 500 }).filter((entry) =>
    entry.credentialId === evidence.configGenerator['deepseek-harness'].credentialId);
  const dshComments = (await api('GET', `/api/issues/${dshIssue.id}/comments`, undefined, ownerTokens.A, teamA)).body?.items ?? [];
  dshWindow.capturedAt = new Date().toISOString();
  const dshDenyAudit = dshAudits.find((entry) => entry.tool === 'get_issue'
    && entry.teamId === teamB && entry.outcome === 'denied') ?? null;
  evidence.platforms['DeepSeekHarness'].real.firstTurn = dshFirst;
  evidence.platforms['DeepSeekHarness'].real.denialAudit = dshDenyAudit;
  evidence.platforms['DeepSeekHarness'].real.audits = dshAudits;
  evidence.platforms['DeepSeekHarness'].real.comments = dshComments;
  Object.assign(evidence.raw.ids, {
    teamA, teamB,
    dshIssue: dshIssue.id, otherIssue: issueB.id,
    dshCredentialId: evidence.configGenerator['deepseek-harness'].credentialId,
    dshMarker: MARKERS['deepseek-harness'], dshCwd: basename(DSH_DIR),
  });
  evidence.raw.dsh = {
    prerequisites: dshPrerequisites,
    turn: { ...dshFirst, cwd: dshFirst.cwd ? basename(dshFirst.cwd) : null },
    audits: dshAudits, comments: dshComments, window: dshWindow,
  };
  const secondPrompt = [
    '继续使用同一个会话。',
    `调用 mcp__daxe__list_comments，参数 {"issueId":"${dshIssue.id}","teamId":"${teamA}"}。`,
    `最终回复逐字输出包含 ${MARKERS['deepseek-harness']} 的那条评论，不写入任何新评论。`,
  ].join('\n');
  const dshSecond = await runDsh(dshBinary, secondPrompt, dshFirst.sessionId, tokens['deepseek-harness']);
  evidence.platforms['DeepSeekHarness'].real.secondTurn = dshSecond;
  evidence.raw.dsh.secondTurn = dshSecond;

  // 4. WorkBuddy 真实 CLI 网关：用向导弹出的 mcp.json 启动隔离会话并让模型调用工具。
  const wbIssue = issues.workbuddy;
  const wbGenerated = runtimeConfigs.workbuddy.json ?? JSON.parse(runtimeConfigs.workbuddy.content);
  const wbVersion = spawnSync(process.execPath, [WB_CLI, '--version'], {
    encoding: 'utf8', timeout: 20_000,
  }).stdout?.trim() ?? '';
  const gateway = await startWorkBuddyGateway(wbGenerated.mcpServers.daxe, tokens.workbuddy);
  const wbPrompt = [
    '直接调用已暴露的 daxe MCP 工具完成以下任务。若需要等待连接，MCP 服务名是 daxe。无法调用时仅回复失败原因。',
    `1) 调用 mcp__daxe__get_issue，参数 {"id":"${wbIssue.id}","teamId":"${teamA}"}。`,
    `2) 调用 mcp__daxe__add_comment，参数 {"issueId":"${wbIssue.id}","teamId":"${teamA}","body":"WorkBuddy MCP 回写标记 ${MARKERS.workbuddy}"}。`,
    `3) 调用 mcp__daxe__get_issue，参数 {"id":"${issueB.id}","teamId":"${teamB}"}，验证另一团队应拒绝。`,
    `4) 最后仅回复：已完成 ${MARKERS.workbuddy}。`,
  ].join('\n');
  evidence.platforms.WorkBuddy = {
    platformId: 'workbuddy',
    version: wbVersion,
    device: { platform: process.platform, cwd: basename(WB_DIR), gateway: '隔离回环 HTTP 网关' },
    connectionId: evidence.configGenerator.workbuddy.connectionId,
    checks: {},
    real: {},
    simulated: [],
    unverified: [],
  };
  if (!gateway.ready) {
    evidence.platforms.WorkBuddy.checks.gateway = { status: 'fail', unauthorizedStatus: gateway.unauthorizedStatus };
    evidence.platforms.WorkBuddy.checks.gatewayAuth = { status: 'fail', unauthorizedStatus: gateway.unauthorizedStatus };
  } else {
    const wbWindow = { startedAt: new Date().toISOString(), capturedAt: null };
    const requestedModel = 'hy4flash';
    const createdResponse = await fetch(`${gateway.base}/api/v1/jobs`, {
      method: 'POST', headers: gateway.headers,
      body: JSON.stringify({
        prompt: wbPrompt, cwd: WB_DIR, name: `tan11030p-${SUFFIX}`,
        model: requestedModel, agent: 'cli', permissionMode: 'dontAsk',
      }),
    });
    const created = await createdResponse.json().catch(() => ({}));
    // 官方形状：fullId 与八位短别名是同一 Job 的两个标识；sessionId 属于会话，不得混用。
    const createdJob = {
      id: created.data?.id ?? null,
      shortId: created.data?.shortId ?? null,
      fullId: created.data?.fullId ?? null,
      sessionId: created.data?.sessionId ?? null,
    };
    const jobId = created.data?.fullId ?? created.data?.id ?? null;
    const submittedRequestId = created.data?.conversationRequestId ?? created.data?.requestId ?? null;
    let jobFinal = null;
    let detailSessionId = null;
    for (let i = 0; i < 120 && jobId; i += 1) {
      const detail = await (await fetch(`${gateway.base}/api/v1/jobs/${encodeURIComponent(jobId)}`, {
        headers: gateway.headers,
      })).json().catch(() => ({}));
      const job = detail.data?.job ?? detail.data ?? detail.job ?? {};
      if (job.sessionId) detailSessionId = job.sessionId;
      if (job.settled === true || /^(done|failed|stopped|cancelled|canceled|completed)$/i.test(String(job.state ?? job.status ?? ''))) {
        jobFinal = job;
        break;
      }
      await sleep(1000);
    }
    const transcriptResponse = await fetch(`${gateway.base}/api/v1/jobs/${encodeURIComponent(jobId)}/transcript`, {
      headers: gateway.headers,
    });
    const transcript = await transcriptResponse.json().catch(() => ({}));
    // 解析前固定采集止时；证据不能自行回填更宽的时间窗。
    wbWindow.capturedAt = new Date().toISOString();
    const parsed = parseWorkBuddyTranscript(transcript, wbPrompt, wbWindow, {
      jobId, detailSessionId, requestId: submittedRequestId,
    });
    const wbAudits = listMcpAudit(handle, { limit: 500 }).filter((entry) =>
      entry.credentialId === evidence.configGenerator.workbuddy.credentialId);
    const wbComments = (await api('GET', `/api/issues/${wbIssue.id}/comments`, undefined, ownerTokens.A, teamA)).body?.items ?? [];
    // 详情原始字段不能由提交值覆盖，否则错 job/错 session 会被判定逻辑看不见。
    const wbJob = { ...(jobFinal ?? {}) };
    evidence.platforms.WorkBuddy.real = {
      gateway: {
        ready: true, unauthorizedStatus: gateway.unauthorizedStatus,
        command: gateway.command, base: gateway.base,
      },
      job: {
        id: jobFinal?.id ?? null,
        fullId: jobFinal?.fullId ?? null,
        status: jobFinal?.status ?? null,
        state: jobFinal?.state ?? null,
        settled: jobFinal?.settled ?? null,
        sessionId: jobFinal?.sessionId ?? null,
        submittedJobId: jobId,
        submittedSessionId: detailSessionId,
        requestId: submittedRequestId,
        requestedModel,
        model: jobFinal?.model ?? null,
        actualModel: jobFinal?.actualModel ?? null,
      },
      transcript: parsed,
      audits: wbAudits,
      comments: wbComments,
      window: wbWindow,
    };
    Object.assign(evidence.raw.ids, {
      wbIssue: wbIssue.id,
      wbCredentialId: evidence.configGenerator.workbuddy.credentialId,
      wbMarker: MARKERS.workbuddy,
      wbRequestedModel: requestedModel,
    });
    evidence.raw.workbuddy = {
      job: wbJob, jobId, createdJob, detailSessionId, requestId: submittedRequestId, requestedModel, prompt: wbPrompt,
      transcript, parsedTranscript: parsed,
      audits: wbAudits, comments: wbComments, window: wbWindow,
    };
    evidence.platforms.WorkBuddy.checks.gatewayAuth = {
      status: gateway.ready ? 'pass' : 'fail',
      unauthorizedStatus: gateway.unauthorizedStatus,
    };
  }

  // 5. Codex：异步子进程探测正式 CLI（含 Windows 可执行路径），隔离 cwd 实测工具轮次。
  if (codexLinkPort || codexLinkSecret) {
    evidence.codexLinkedVersion = 1;
    await collectWorkstationCodex({ teamA, teamB, issues, issueB, tokens });
  } else {
    await collectSameMachineCodex({ teamA, teamB, issues, issueB, tokens });
  }

  // 6. 临时 Daxe 服务中的内置记忆检索与团队隔离。
  const probe = await connectMcp(tokens['deepseek-harness'], 'memory-probe');
  const memoryStatus = await callTool(probe, 'get_memory_status', {});
  const memoryPayload = JSON.parse(memoryStatus.text || '{}');
  const worker = await connectMcp(workerToken, 'dispatch-worker', `${origin}/api/agent-worker/mcp`);
  const marker = 'memory-' + SUFFIX;
  const saved = await callTool(probe, 'save_team_memory', { content: marker, teamId: teamA });
  const search = await callTool(probe, 'search_team_memory', { query: marker, teamId: teamA });
  const denied = await callTool(probe, 'search_team_memory', { query: marker, teamId: teamB });
  const workerSearch = await callTool(worker, 'search_team_memory', { query: OTHER_MARKER });
  evidence.memory = {
    configured: memoryPayload.configured,
    engine: memoryPayload.engine,
    acceptance: { status: memoryPayload.engine === 'sqlite-fts5' && memoryPayload.configured &&
      !saved.isError && !search.isError && JSON.parse(search.text).items?.some(row => row.content === marker) &&
      denied.isError && /FORBIDDEN|MISMATCH|NOT_IN_SCOPE/.test(denied.text) &&
      !workerSearch.isError && !workerSearch.text.includes(OTHER_MARKER) ? 'pass' : 'fail' },
  };
  await probe.close().catch(() => undefined);
  await worker.close().catch(() => undefined);

  // 7. dispatch-plan：目标 CRUD + 同一计划重放不重复建单。
  const planWrite = await connectMcp(tokens['deepseek-harness'], 'plan-write');
  const beforeIssueCount = (await api('GET', `/api/issues?teamId=${teamA}`, undefined, ownerTokens.A, teamA)).body?.items?.length ?? 0;
  const planned = await callTool(planWrite, 'plan_issue_dispatch', {
    teamId: teamA,
    objective: { goal: `TAN-11030 P 目标计划 ${SUFFIX}` },
    operations: [{
      kind: 'create',
      dedupeKey: `tan11030p:plan:${SUFFIX}`,
      draft: {
        title: `${DISPATCH_MARKER} 计划创建项`,
        description: `唯一标记：${DISPATCH_MARKER}；由 dispatch-plan 创建后交标签调度`,
        state: 'todo',
        priority: 'high',
        projectId: accounts[0].projectId,
        labelIds: [labelId],
      },
    }],
  });
  assert.equal(planned.isError, false, planned.text);
  const planPayload = JSON.parse(planned.text);
  const applied = await callTool(planWrite, 'apply_dispatch_plan', { planId: planPayload.id });
  assert.equal(applied.isError, false, applied.text);
  const appliedPayload = JSON.parse(applied.text);
  const createdResult = appliedPayload.results?.find((item) => item.kind === 'create');
  assert.equal(createdResult?.status, 'applied', applied.text);
  assert.ok(createdResult?.issueId, '计划 apply 未返回实际 issueId');
  const issueDispatch = (await api('GET', `/api/issues/${createdResult.issueId}`, undefined, ownerTokens.A, teamA)).body ?? null;
  assert.ok(issueDispatch?.id, '计划创建的事项无法通过正常 API 回读');
  assert.equal(issueDispatch.title.includes(DISPATCH_MARKER), true);
  assert.ok((issueDispatch.labelIds ?? []).includes(labelId), '计划创建事项未带上本轮标签');
  const replay = await callTool(planWrite, 'apply_dispatch_plan', { planId: planPayload.id });
  assert.equal(replay.isError, false, replay.text);
  const afterIssueCount = (await api('GET', `/api/issues?teamId=${teamA}`, undefined, ownerTokens.A, teamA)).body?.items?.length ?? 0;
  evidence.dispatchPlan = {
    planId: planPayload.id,
    planState: planPayload.state,
    firstApplyState: appliedPayload.state,
    replayState: JSON.parse(replay.text).state,
    createdResult,
    issueId: issueDispatch.id,
    identifier: issueDispatch.identifier,
    labelId,
    labelIds: issueDispatch.labelIds ?? [],
    issueCountBefore: beforeIssueCount,
    issueCountAfterReplay: afterIssueCount,
    noDuplicateIssue: afterIssueCount === beforeIssueCount + 1,
    note: '目标事项由 dispatch-plan apply 创建，重放同一 plan 只创建一条',
  };
  assert.equal(evidence.dispatchPlan.noDuplicateIssue, true);
  await planWrite.close().catch(() => undefined);

  // 8. 正常调度入口：POST /api/dispatch/tick -> 标签命中指定 Agent -> Worker MCP 认领/续租/回写。
  const tickBefore = await api('POST', '/api/dispatch/tick', {}, ownerTokens.A, teamA);
  assert.equal(tickBefore.status, 200, safe(tickBefore.body));
  const explain = await api('GET', `/api/dispatch/issues/${issueDispatch.id}/explain`, undefined, ownerTokens.A, teamA);
  assert.equal(explain.status, 200, safe(explain.body));
  const workerSession = await connectMcp(workerToken, 'dispatch-session', `${origin}/api/agent-worker/mcp`);
  const claimed = await callTool(workerSession, 'claim_issue', {
    deviceId: `tan11030p-${SUFFIX}`, cwd: CODEX_DIR, sessionKey: `${DISPATCH_MARKER}-session`,
  });
  assert.equal(claimed.isError, false, claimed.text);
  const claimPayload = JSON.parse(claimed.text);
  const task = claimPayload.task;
  assert.ok(task?.runId, 'Worker 未通过真实 MCP 认领事项');
  assert.equal(task.issue.id, issueDispatch.id, '认领的不是 dispatch-plan apply 产生的目标事项');
  assert.equal(task.executor?.agentId, dispatchAgentId, '认领执行者不是按标签配置的调度 Agent');
  assert.ok(task.issue.labels?.some((item) => item.id === labelId), '认领载荷缺少本轮标签');
  const dispatchAudits = (await api('GET', '/api/dispatch/audit?limit=200', undefined, ownerTokens.A, teamA)).body?.items ?? [];
  const labelAssignAudit = dispatchAudits.find((entry) =>
    entry.issueId === issueDispatch.id && entry.agentId === dispatchAgentId && entry.action === 'assign' && entry.detail === 'label');
  const dispatchAudit = dispatchAudits.find((entry) =>
    entry.issueId === issueDispatch.id && entry.agentId === dispatchAgentId && entry.action === 'dispatch');
  assert.ok(labelAssignAudit, '缺少标签命中指定 Agent 的真实派单审计');
  assert.ok(dispatchAudit?.detail?.includes(task.runId), '派单审计未串起本轮 runId');

  const heartbeat = await callTool(workerSession, 'renew_issue_lease', {
    runId: task.runId, deviceId: `tan11030p-${SUFFIX}`, cwd: CODEX_DIR, sessionKey: `${DISPATCH_MARKER}-session`,
  });
  assert.equal(heartbeat.isError, false, heartbeat.text);
  const sessionResponse = await api('GET', `/api/agent-worker/sessions?teamId=${teamA}&issueId=${issueDispatch.id}`, undefined, ownerTokens.A, teamA);
  assert.equal(sessionResponse.status, 200, safe(sessionResponse.body));
  const boundSession = sessionResponse.body?.items?.find((item) => item.runId === task.runId);
  assert.ok(boundSession?.sessionKey, 'issue-run-session 未绑定真实会话');

  const summary = `${DISPATCH_MARKER} worker-report-${SUFFIX}`;
  const reportArgs = {
    runId: task.runId,
    outcome: 'succeeded',
    summary,
    deviceId: `tan11030p-${SUFFIX}`,
    cwd: CODEX_DIR,
    sessionKey: `${DISPATCH_MARKER}-session`,
  };
  const reported = await callTool(workerSession, 'report_issue_result', reportArgs);
  assert.equal(reported.isError, false, reported.text);
  const reportedPayload = JSON.parse(reported.text || '{}');
  assert.equal(reportedPayload.runId, task.runId, '首次回报 runId 与本轮认领不一致');
  assert.equal(reportedPayload.issueId, issueDispatch.id, '首次回报写入了另一条事项');
  assert.equal(reportedPayload.session?.issueId, issueDispatch.id, '回报会话绑定了另一条事项');
  assert.ok(!reportedPayload.session?.agentId || reportedPayload.session.agentId === dispatchAgentId,
    '回报执行者不是标签命中的 Agent');
  const commentsBeforeRetry = (await api('GET', `/api/issues/${issueDispatch.id}/comments`, undefined, ownerTokens.A, teamA)).body?.items ?? [];
  const retry = await rawCall(workerToken, 9301, 'report_issue_result', reportArgs, `tan11030p:report:${SUFFIX}`, `${origin}/api/agent-worker/mcp`);
  assert.equal(retry.isError, false, retry.content);
  const retryPayload = JSON.parse(retry.content || '{}');
  assert.equal(retryPayload.runId, task.runId, '重传回报跑到了另一个 run');
  assert.equal(retryPayload.issueId, issueDispatch.id, '重传回报写到了另一条事项');
  const commentsAfterRetry = (await api('GET', `/api/issues/${issueDispatch.id}/comments`, undefined, ownerTokens.A, teamA)).body?.items ?? [];
  const tickAfter = await api('POST', '/api/dispatch/tick', {}, ownerTokens.A, teamA);
  assert.equal(tickAfter.status, 200, safe(tickAfter.body));
  const finalIssue = (await api('GET', `/api/issues/${issueDispatch.id}`, undefined, ownerTokens.A, teamA)).body;
  const summaryCommentsBefore = commentsBeforeRetry.filter((comment) => String(comment.body ?? '').includes(summary)).length;
  const summaryCommentsAfter = commentsAfterRetry.filter((comment) => String(comment.body ?? '').includes(summary)).length;
  assert.equal(summaryCommentsBefore, 1, '首次回报必须留下唯一评论');
  assert.equal(summaryCommentsAfter, 1, '重传回报不得重复写评论');

  evidence.dispatch = {
    entrypoint: 'POST /api/dispatch/tick + /api/agent-worker/mcp',
    tickBefore: { status: tickBefore.status, claimed: tickBefore.body?.claimed ?? null, blocked: tickBefore.body?.blocked ?? null },
    planToAgent: {
      status: labelAssignAudit && dispatchAudit ? 'pass' : 'fail',
      explain: { dispatchable: explain.body?.dispatchable ?? null, reasons: explain.body?.reasons ?? [] },
      labelAssignAudit: { id: labelAssignAudit?.id ?? null, agentId: labelAssignAudit?.agentId ?? null, detail: labelAssignAudit?.detail ?? null },
      dispatchAudit: { id: dispatchAudit?.id ?? null, detail: dispatchAudit?.detail ?? null },
    },
    claim: {
      status: 'pass', agentId: task.executor?.agentId ?? null, runId: task.runId,
      issueId: task.issue.id, identifier: task.issue.identifier,
      labels: (task.issue.labels ?? []).map((item) => ({ id: item.id, name: item.name })),
      goal: task.issue?.goal?.identifier ?? null,
      promptPrefix: safe(String(task.promptText ?? '').slice(0, 180), 200),
    },
    heartbeat: { isError: heartbeat.isError, payload: safe(heartbeat.text, 240) },
    session: {
      status: boundSession?.sessionKey ? 'pass' : 'fail',
      sessionId: boundSession?.id ?? null,
      sessionKey: boundSession?.sessionKey ?? null,
      runId: boundSession?.runId ?? null,
      issueId: boundSession?.issueId ?? null,
      agentId: boundSession?.agentId ?? null,
    },
    report: { isError: reported.isError, payload: safe(reported.text, 240), summary },
    retry: {
      mode: '同一 runId 再回报一次 + 显式幂等键',
      status: retry.status,
      isError: retry.isError,
      preview: safe(retry.content, 240),
      commentsBefore: summaryCommentsBefore,
      commentsAfter: summaryCommentsAfter,
      noDuplicateComment: summaryCommentsBefore === 1 && summaryCommentsAfter === 1,
    },
    chain: {
      status: 'pass',
      planId: planPayload.id,
      issueId: issueDispatch.id,
      agentId: dispatchAgentId,
      runId: task.runId,
      sessionId: boundSession?.id ?? null,
      commentId: commentsAfterRetry.find((comment) => String(comment.body ?? '').includes(summary))?.id ?? null,
    },
    tickAfter: { status: tickAfter.status, claimed: tickAfter.body?.claimed ?? null },
    finalState: finalIssue?.state ?? null,
    noDuplicateIssueAfterTick: (await api('GET', `/api/issues?teamId=${teamA}`, undefined, ownerTokens.A, teamA)).body?.items?.length === afterIssueCount,
    checks: {
      planToAgent: { status: labelAssignAudit && dispatchAudit ? 'pass' : 'fail' },
      claim: {
        status: task.issue.id === issueDispatch.id && task.executor?.agentId === dispatchAgentId ? 'pass' : 'fail',
      },
      heartbeat: { status: heartbeat.isError === false ? 'pass' : 'fail' },
      session: {
        status: boundSession?.sessionKey && boundSession.runId === task.runId
          && boundSession.issueId === issueDispatch.id ? 'pass' : 'fail',
      },
      receiptCorrelation: {
        status: reportedPayload.runId === task.runId && reportedPayload.issueId === issueDispatch.id
          && retryPayload.runId === task.runId && retryPayload.issueId === issueDispatch.id
          && (!reportedPayload.session?.agentId || reportedPayload.session.agentId === dispatchAgentId)
          ? 'pass' : 'fail',
        note: '首次与重传回报必须同事项/同 run/同 Agent；其它事项或错误执行者回执不得串用',
      },
      report: { status: reported.isError === false && summaryCommentsBefore === 1 ? 'pass' : 'fail' },
      retryIdempotency: {
        status: retry.isError === false && retryPayload.duplicate === true
          && summaryCommentsAfter === 1 ? 'pass' : 'fail',
      },
      noDuplicateIssueAfterTick: {
        status: (await api('GET', `/api/issues?teamId=${teamA}`, undefined, ownerTokens.A, teamA)).body?.items?.length === afterIssueCount
          ? 'pass' : 'fail',
      },
      scriptDrivenProtocol: {
        status: 'pass',
        note: '本链由验收脚本经正常 tick + Worker MCP 驱动，证明 Daxe 协议闭环',
      },
      modelAutonomous: {
        status: 'unverified',
        note: '未证明模型自主按标签下发认领/回写；需客户端自主轮次单独取证，不计入本链 pass',
      },
    },
  };
  evidence.dispatch.mode = {
    scriptDrivenProtocol: true,
    modelAutonomous: false,
    note: '脚本驱动的 Daxe 协议链与模型自主下发必须分开归类',
  };
  assert.equal(evidence.dispatch.planToAgent.status, 'pass', '目标未由标签命中的调度 Agent 处理');
  assert.equal(evidence.dispatch.session.status, 'pass', 'issue-run-session 绑定失败');
  assert.equal(evidence.dispatch.retry.noDuplicateComment, true, '重试不应重复回写评论');
  assert.equal(evidence.dispatch.noDuplicateIssueAfterTick, true, '重试不应重复建单');
  await workerSession.close().catch(() => undefined);

  // Dispatch through Daxe's periodic scheduler, with a native DSH planner and a separate WorkBuddy worker.
  const plannerId = evidence.configGenerator['deepseek-harness'].agentId;
  const plannerSnapshot = await api('GET', `/api/agents/${plannerId}`, undefined, ownerTokens.A, teamA);
  assert.equal(plannerSnapshot.status, 200);
  const { providerPatch, mcpPatch } = writeDshConfig(tokens['deepseek-harness']);
  const plannerSetup = await api('PATCH', `/api/agents/${plannerId}`, {
    version: pick(plannerSnapshot.body, 'agent').version, command: DSH_BIN, cwd: DSH_DIR, autoProcessMode: 'assigned',
    args: ['--patch', providerPatch, '--patch', mcpPatch, '--profile', 'headless', '--json',
      '--permission-mode', 'workspace-write', '--approval-policy', 'never'],
  }, ownerTokens.A, teamA);
  assert.equal(plannerSetup.status, 200, safe(plannerSetup.body));
  const savedKey = process.env.DEEPSEEK_API_KEY;
  const savedToken = process.env.DAEX_MCP_TOKEN;
  try {
    process.env.DEEPSEEK_API_KEY = dshKey;
    process.env.DAEX_MCP_TOKEN = tokens['deepseek-harness'];
    const config = bridge.body.connection.client;
    const workerServer = (config.json ?? JSON.parse(config.content)).mcpServers['daxe-worker'];
    evidence.raw.scheduledDispatch = await collectScheduledDispatch({
      api: (method, path, body) => api(method, path, body, ownerTokens.A, teamA),
      sqlite: handle.sqlite, origin, suffix: SUFFIX, teamId: teamA, projectId: accounts[0].projectId,
      parent: dshIssue, labelId,
      planner: { id: plannerId, credentialId: evidence.configGenerator['deepseek-harness'].credentialId },
      worker: { id: dispatchAgentId, cli: WB_CLI, cwd: join(WORK_DIR, 'scheduled-worker'), server: workerServer, token: workerToken },
      runChild, timeoutMs: TIMEOUT_MS, audit: () => listMcpAudit(handle, { limit: 500 }),
    });
    evidence.raw.scheduledDispatch.parentRunId = RUN_ID;
    evidence.dispatch.mode.modelAutonomous = true;
    evidence.dispatch.mode.note = '周期调度由 Daxe 发起，调度与执行分别核对独立模型回执。';
  } catch (error) {
    evidence.dispatch.checks.modelAutonomous = { status: 'unverified', note: safe(error.message, 350) };
  } finally {
    if (savedKey === undefined) delete process.env.DEEPSEEK_API_KEY;
    else process.env.DEEPSEEK_API_KEY = savedKey;
    if (savedToken === undefined) delete process.env.DAEX_MCP_TOKEN;
    else process.env.DAEX_MCP_TOKEN = savedToken;
  }

  evidence.completedAt = new Date().toISOString();
  const evaluated = evaluateEvidence(evidence, MODE);
  Object.assign(evidence, evaluated);
  for (const [name, platform] of Object.entries(evidence.platforms)) {
    const notPass = Object.entries(platform.checks ?? {}).filter(([, check]) => check?.status !== 'pass');
    if (notPass.length === 0) continue;
    const detail = notPass.map(([key, check]) => `${key}=${check.status}`).join(', ');
    platform.unverified.push(`${name} 本轮未验项：${detail}`);
    evidence.unverified.push(`${name}：${detail}`);
  }
  if (evidence.memory.acceptance?.status !== 'pass') {
    evidence.unverified.push(`共享记忆：${evidence.memory.acceptance?.reason ?? 'live 证据不完整'}`);
  }
  if (evidence.dispatch.checks.modelAutonomous?.status !== 'pass') {
    evidence.unverified.push('调度：脚本驱动的协议链通过；模型自主下发未验证');
  }
  const verdict = classifyEvidence(evidence, MODE);
  evidence.result = verdict.result;
  evidence.exitCode = verdict.exitCode;
  process.stdout.write(`${JSON.stringify({
    result: evidence.result,
    exitCode: verdict.exitCode,
    mode: verdict.mode,
    counts: verdict.counts,
    contract: verdict.contract,
    platforms: Object.fromEntries(Object.entries(evidence.platforms).map(([key, value]) => [key, value.checks])),
    memory: {
      configured: evidence.memory.configured,
      acceptance: evidence.memory.acceptance,
    },
    dispatch: { chain: evidence.dispatch.chain, checks: evidence.dispatch.checks },
    unverified: evidence.unverified,
  }, null, 2)}\n`);
  process.exitCode = verdict.exitCode;
  } catch (error) {
  const message = safe(error instanceof Error ? `${error.name}: ${error.message}` : String(error), 900);
  const prerequisiteMissing = /Key 文件为空|未配置|未找到可用|ENOENT/i.test(message);
  evidence.result = prerequisiteMissing ? 'INCOMPLETE' : 'FAIL';
  evidence.error = message;
  evidence.exitCode = prerequisiteMissing ? 2 : 1;
  process.stderr.write(`TAN-11030 three-platform acceptance ${evidence.result}: ${message}\n`);
  process.exitCode = evidence.exitCode;
} finally {
  if (EVIDENCE_OUT) {
    mkdirSync(dirname(EVIDENCE_OUT), { recursive: true });
    writeFileSync(EVIDENCE_OUT, `${JSON.stringify(evidence, null, 2)}\n`);
  }
  for (const client of clients) await client.close().catch(() => undefined);
  if (gatewayChild?.pid && gatewayChild.exitCode === null) {
    spawnSync('taskkill.exe', ['/pid', String(gatewayChild.pid), '/t', '/f'], { windowsHide: true, stdio: 'ignore' });
  }
  if (app) await app.close().catch(() => undefined);
  if (handle) closeDatabase(handle);
  for (const dir of [WORK_DIR, DB_DIR]) {
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
  }
}

let dshKey = '';
/** 父 CLI 离线复核：与真实入口共用 evaluateEvidence + classifyEvidence，fixture 不算实测。 */
function verifyFixture() {
  try {
    const fixture = JSON.parse(readFileSync(VERIFY_FIXTURE, 'utf8'));
    const evaluated = evaluateEvidence(fixture, MODE);
    const verdict = classifyEvidence(evaluated, MODE);
    process.stdout.write(`${JSON.stringify({
      verifyFixture: VERIFY_FIXTURE,
      simulated: true,
      result: verdict.result,
      exitCode: verdict.exitCode,
      counts: verdict.counts,
      contract: verdict.contract,
      platforms: Object.fromEntries(Object.entries(evaluated.platforms ?? {}).map(([key, value]) =>
        [key, Object.fromEntries(Object.entries(value.checks ?? {}).map(([id, check]) => [id, check.status]))])),
      memory: evaluated.memory?.acceptance ?? null,
      dispatch: evaluated.dispatch?.checks ?? null,
      codexLogin: evaluated.platforms?.Codex?.checks?.loginStatus ?? null,
      codexLoginContract: currentCodexContract(fixture) ? 'v2' : 'legacy',
    }, null, 2)}\n`);
    process.exitCode = verdict.exitCode;
  } catch (error) {
    process.stderr.write(`TAN-11030 fixture verify failed: ${safe(error instanceof Error ? error.message : String(error), 600)}\n`);
    process.exitCode = 1;
  } finally {
    for (const dir of [WORK_DIR, DB_DIR].filter(Boolean)) {
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    }
  }
}

if (VERIFY_FIXTURE) verifyFixture();
else {
  main().catch((error) => {
    process.stderr.write(`TAN-11030 harness crashed: ${safe(error instanceof Error ? error.message : String(error), 800)}\n`);
    process.exitCode = 1;
  });
}
