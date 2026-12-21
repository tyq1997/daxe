// Daxe-Bridge: trae 4
// Daxe remote Trae bridge — one standalone, dependency-free ESM file.
//
// Run it as a daemon next to trae-remote.json:
//   node trae-remote-bridge.mjs [--config <path>]
// Or use the terminal login fallback when the daemon/relay is unavailable:
//   node trae-remote-bridge.mjs --login [--config <path>]
//
// The bridge speaks the same Daxe Relay v4 wire protocol as
// dsh-remote-bridge.mjs (HKDF-SHA256 directional AES-256-GCM envelopes, LAN
// direct first with HTTPS /relay/exchange fallback) and drives the official
// TRAE CLI 2.0 (`traecli acp serve`) over ACP stdio. It has no npm
// dependencies and only imports node: builtins.
//
// Relevant config keys (trae-remote.json):
//   channel, key, agentId, cloud, lan       Relay v4 credentials (preferred)
//   origin, token                           direct worker API (optional, no relay)
//   mcpPort, mcpKey                         loopback /mcp proxy for ACP tools
//   maxConcurrency                          optional limit on concurrent ACP turns (default adaptive)
//   autoDecisions                           false disables all auto-approval
//   permission                              fallback permission for patrol tasks
//   cliEntry, cliNode, args, env            TRAE CLI location / runtime overrides
//   workDir, dataDir, gitRoot               runtime directories
//   authProbeMs, modelProbeMs, timeoutMs    probe and turn intervals
//   loginTimeoutMs, loginArgs               --login fallback settings
//
// Auth state is probed with `traecli --version` and `traecli login status`
// and reported back through the encrypted heartbeat as `authState`
// (`missing` / `signed-out` / `signed-in`), `version`, `models` and
// `currentModel`. Patrol turns (auto dispatch, permission danger-full-access)
// launch `traecli acp serve --yolo` and answer ACP `session/request_permission`
// with `allow_once`.

import { spawn } from 'node:child_process';
import {
  createCipheriv, createDecipheriv, createHash, hkdfSync, randomBytes, randomUUID,
} from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { mkdir } from 'node:fs/promises';
import { createServer } from 'node:http';
import { homedir, hostname, tmpdir, cpus, totalmem, freemem } from 'node:os';
import { getHeapStatistics } from 'node:v8';
import { delimiter, join, resolve as resolvePath } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

export const name = 'daxe-trae-remote-bridge';
export const BRIDGE_VERSION = 4;
export const HEARTBEAT_MS = 20_000;
export const AUTH_STATES = ['missing', 'signed-out', 'signed-in'];
export const DEFAULT_POLL_INTERVAL_MS = 5_000;
export const DEFAULT_AUTH_PROBE_MS = 60_000;
export const DEFAULT_MODEL_PROBE_MS = 300_000;
export const DEFAULT_PRESENCE_HEARTBEAT_MS = 30_000;
export const DEFAULT_TURN_TIMEOUT_MS = 90 * 60_000;

const defaultTimeout = () => AbortSignal.timeout(15_000);
const textOf = value => (typeof value === 'string' ? value.trim() : '');
const clean = value => String(value ?? '').replace(
  /daxe_agent_[\w-]{24,}|Bearer\s+[\w.-]{20,}|"(?:key|mcpKey|channel)"\s*:\s*"[\w-]{43,}"/gi,
  '[已隐藏授权凭据]',
);
const yieldToEventLoop = () => new Promise(resolve => setImmediate(resolve));
const isRecord = value => !!value && typeof value === 'object' && !Array.isArray(value);
const sleep = ms => new Promise(resolve => {
  const timer = setTimeout(resolve, ms);
  timer.unref?.();
});

// ---------------------------------------------------------------------------
// Relay v4 transport (kept wire-compatible with dsh-remote-bridge.mjs)
// ---------------------------------------------------------------------------

function wireKey(key, direction) {
  return hkdfSync('sha256', Buffer.from(key, 'base64url'), 'daxe-worker-v4', direction, 32);
}

export function seal(key, direction, value) {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', wireKey(key, direction), iv);
  const data = Buffer.concat([cipher.update(JSON.stringify(value), 'utf8'), cipher.final()]);
  return Buffer.concat([iv, cipher.getAuthTag(), data]).toString('base64url');
}

export function openPacket(key, direction, packet) {
  const data = Buffer.from(packet, 'base64url');
  const cipher = createDecipheriv('aes-256-gcm', wireKey(key, direction), data.subarray(0, 12));
  cipher.setAuthTag(data.subarray(12, 28));
  return JSON.parse(Buffer.concat([cipher.update(data.subarray(28)), cipher.final()]).toString('utf8'));
}

const routes = new WeakMap();

export async function forward(config, path, body, fetchImpl = fetch) {
  const { channel, key, agentId, cloud } = config;
  if (!/^[\w-]{43}$/.test(key) || !/^[a-f0-9]{64}$/.test(channel) || !agentId) {
    throw Error('桥接配置无效');
  }
  const state = routes.get(config) ?? { retry: 0 };
  routes.set(config, state);
  // Keep a failed pickup or receipt across poll ticks. Losing the cloud
  // response must not cause a second claim, even when the LAN also failed.
  const repeatable = ['claim', 'chat/poll', 'chat/reply', 'report'].includes(path);
  const previous = repeatable && state.pending?.get(path);
  const fingerprint = repeatable && JSON.stringify(path === 'chat/poll' ? { ...body, resources: undefined } : body);
  const at = Date.now();
  const id = previous && previous.fingerprint === fingerprint && at - previous.at < 50000
    ? previous.id : randomUUID();
  const packet = seal(key, 'request', { id, agentId, at, path, body });
  const payload = JSON.stringify({ channel, packet });
  if (repeatable) {
    state.pending ??= new Map();
    state.pending.set(path, { id, fingerprint, at: previous?.id === id ? previous.at : at });
  }
  const lan = (config.lan ?? []).filter(url =>
    /^http:\/\/(?:10\.\d+|192\.168|172\.(?:1[6-9]|2\d|3[01]))\.\d+\.\d+:\d+$/.test(url)).slice(0, 4);
  if (state.preferred && lan.includes(state.preferred)) {
    lan.unshift(...lan.splice(lan.indexOf(state.preferred), 1));
  }
  async function send(origin, direct, ms) {
    const endpoint = origin + '/api/agent-worker/relay/' + (direct ? 'direct' : 'exchange');
    const res = await fetchImpl(endpoint, {
      method: 'POST', redirect: 'error', signal: AbortSignal.timeout(ms),
      headers: { 'content-type': 'application/json' }, body: payload,
    });
    if (!res.ok) {
      throw Error((direct ? '局域网' : '云端中继') + ' HTTP ' + res.status +
        (res.status === 503 ? '，请检查 Daxe 是否登录并在线' : ''));
    }
    const response = openPacket(key, 'response', await res.text());
    if (response.id !== id || response.agentId !== agentId) throw Error('返回身份不匹配');
    if (state.pending?.get(path)?.id === id) state.pending.delete(path);
    return response;
  }
  const secure = typeof cloud === 'string' && /^https:\/\/[a-z0-9.-]+(?::\d+)?$/i.test(cloud);
  const triedLan = Date.now() >= state.retry || !secure;
  if (triedLan) {
    for (const origin of lan) {
      try {
        const result = await send(origin, true, secure ? 1600 : 28000);
        state.preferred = origin;
        state.retry = 0;
        return result;
      } catch { /* Wrong LAN, dropped response or unreachable host. Reuse this exact packet. */ }
    }
    state.retry = Date.now() + 30000;
  }
  if (!secure) throw Error('局域网不可达，未配置 HTTPS 云端中继');
  try {
    return await send(cloud, false, 31000);
  } catch (error) {
    state.retry = 0;
    // A mobile worker can return to the LAN while the cloud is disconnected.
    if (lan.length && !triedLan) {
      for (const origin of lan) {
        try { return await send(origin, true, 1800); } catch { /* try next */ }
      }
    }
    throw error;
  }
}

// The Trae MCP client uses a stable loopback endpoint. Both MCP and the
// chat loop share the same transport and failover state. No arbitrary proxies.
export function startMcpProxy(config, transport = forward) {
  const { mcpPort, mcpKey } = config;
  if (!Number.isInteger(mcpPort) || mcpPort < 1024 || mcpPort > 65535 || !/^[\w-]{43}$/.test(mcpKey)) {
    throw Error('MCP 本地端口或授权配置无效');
  }
  const server = createServer(async (req, res) => {
    const done = code => { res.writeHead(code); res.end(); };
    if (req.headers.host !== '127.0.0.1:' + mcpPort || req.headers.origin ||
        req.headers.authorization !== 'Bearer ' + mcpKey || req.url !== '/mcp') {
      return done(403);
    }
    if (req.method !== 'POST') {
      res.setHeader('Allow', 'POST');
      return done(405);
    }
    let body;
    try {
      const chunks = [];
      let size = 0;
      for await (const chunk of req) {
        size += chunk.length;
        if (size > 1024 * 1024) return done(413);
        chunks.push(chunk);
      }
      body = JSON.parse(Buffer.concat(chunks).toString());
    } catch {
      return done(400);
    }
    try {
      const response = await transport(config, 'mcp', body);
      res.writeHead(response.status, {
        'content-type': response.type || 'application/json', 'cache-control': 'no-store',
      });
      res.end(response.data);
    } catch {
      done(502);
    }
  });
  server.on('error', () => console.warn('[Daxe] Trae 本地 MCP 端口不可用，请检查端口冲突'));
  server.listen(mcpPort, '127.0.0.1');
  return server;
}

async function post(config, path, body, fetchImpl = fetch) {
  if (config.channel) {
    const result = await forward(config, path, body, fetchImpl);
    if (result.status < 200 || result.status >= 300) throw Error(path + ' HTTP ' + result.status);
    return JSON.parse(result.data);
  }
  const url = path === 'relay' ? config.relayUrl : config.origin + '/api/agent-worker/' + path;
  const res = await fetchImpl(url, {
    method: 'POST', redirect: 'error', signal: defaultTimeout(),
    headers: { Authorization: 'Bearer ' + config.token, 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  if (!res.ok) throw Error(path + ' HTTP ' + res.status);
  return res.json();
}

// ---------------------------------------------------------------------------
// Local git worktree delivery (same mechanism/layout as dsh-remote-bridge)
// ---------------------------------------------------------------------------

export function runGit(args, { cwd, input, timeoutMs = 120000 } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn('git', args, {
      ...(cwd ? { cwd } : {}),
      windowsHide: true,
      env: { ...process.env, GIT_TERMINAL_PROMPT: '0', GCM_INTERACTIVE: 'never' },
      stdio: [input !== undefined ? 'pipe' : 'ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    const timer = setTimeout(() => {
      try { child.kill(); } catch { /* ignore */ }
      reject(Error(`git ${args[0]} 超时`));
    }, timeoutMs);
    timer.unref?.();
    child.stdout.setEncoding('utf8').on('data', chunk => { stdout += chunk; });
    child.stderr.setEncoding('utf8').on('data', chunk => { stderr += chunk; });
    child.once('error', error => { clearTimeout(timer); reject(error); });
    child.once('close', code => {
      clearTimeout(timer);
      if (code === 0) resolve(stdout.trim());
      else reject(Error((stderr || stdout || `git ${args[0]} 退出码 ${code}`).trim().slice(0, 400)));
    });
    if (input !== undefined) child.stdin.end(input);
  });
}

const syncedGitHosts = new Map();
const repoLocks = new Map();

function withRepoLock(key, fn) {
  const prev = repoLocks.get(key) ?? Promise.resolve();
  const next = prev.catch(() => {}).then(fn);
  repoLocks.set(key, next);
  return next.finally(() => { if (repoLocks.get(key) === next) repoLocks.delete(key); });
}

export async function ensureRemoteGitCredential(config, remoteUrl, send = post) {
  if (!remoteUrl || !/^https?:\/\//i.test(remoteUrl)) return;
  let hostKey = remoteUrl;
  try { hostKey = new URL(remoteUrl).origin; } catch { /* fallback */ }
  const cached = syncedGitHosts.get(hostKey);
  if (cached && cached > Date.now()) return;
  const res = await send(config, 'git/credential', { remoteUrl });
  if (res?.available && res.username && res.password) {
    const helper = await runGit(['config', '--global', '--get', 'credential.helper']).catch(() => '');
    if (!helper) await runGit(['config', '--global', 'credential.helper', 'store']).catch(() => {});
    const payload = `protocol=${res.protocol || 'https'}\nhost=${res.host}\n${res.path ? `path=${res.path}\n` : ''}` +
      `username=${res.username}\npassword=${res.password}\n\n`;
    await runGit(['credential', 'approve'], { input: payload, timeoutMs: 15000 }).catch(() => {});
    syncedGitHosts.set(hostKey, Date.now() + 15 * 60_000);
  }
  if (res?.userName) {
    const cur = await runGit(['config', '--global', '--get', 'user.name']).catch(() => '');
    if (!cur) await runGit(['config', '--global', 'user.name', res.userName]).catch(() => {});
  }
  if (res?.userEmail) {
    const cur = await runGit(['config', '--global', '--get', 'user.email']).catch(() => '');
    if (!cur) await runGit(['config', '--global', 'user.email', res.userEmail]).catch(() => {});
  }
}

function patrolRoot(options = {}) {
  return options.root || process.env.DAEX_PATROL_ROOT || join(homedir(), '.dsh', 'daxe-patrol');
}

export async function prepareRemoteWorktree(remoteGit, options = {}) {
  if (!remoteGit || typeof remoteGit.remoteUrl !== 'string' || !remoteGit.remoteUrl ||
      typeof remoteGit.branch !== 'string' || !remoteGit.branch ||
      typeof remoteGit.base !== 'string' || !remoteGit.base) {
    throw Error('remoteGit 缺少 remoteUrl / base / branch');
  }
  const root = patrolRoot(options);
  const repoKey = createHash('sha256').update(remoteGit.remoteUrl).digest('hex').slice(0, 12);
  const repoDir = join(root, 'repos', repoKey);
  const branchSlug = remoteGit.branch.replace(/[^a-zA-Z0-9._-]+/g, '-').slice(0, 80);
  const worktreeDir = join(root, 'worktrees', `${repoKey}-${branchSlug}`);
  mkdirSync(join(root, 'repos'), { recursive: true });
  mkdirSync(join(root, 'worktrees'), { recursive: true });
  await withRepoLock(repoKey, async () => {
    if (!existsSync(join(repoDir, '.git'))) {
      await runGit(['clone', '--no-tags', remoteGit.remoteUrl, repoDir], { timeoutMs: 600000 });
    } else {
      await runGit(['remote', 'set-url', 'origin', remoteGit.remoteUrl], { cwd: repoDir }).catch(() => {});
      await runGit(['fetch', '--no-tags', 'origin'], { cwd: repoDir, timeoutMs: 300000 });
    }
    const hasBase = await runGit(['cat-file', '-e', `${remoteGit.base}^{commit}`], { cwd: repoDir })
      .then(() => true, () => false);
    if (!hasBase) {
      await runGit(['fetch', '--no-tags', 'origin', remoteGit.base], { cwd: repoDir, timeoutMs: 300000 }).catch(() => {});
    }
    if (!existsSync(worktreeDir)) {
      await runGit(['worktree', 'prune'], { cwd: repoDir }).catch(() => {});
      const ref = (await runGit(['cat-file', '-e', `${remoteGit.base}^{commit}`], { cwd: repoDir })
        .then(() => true, () => false)) ? remoteGit.base : 'origin/dev';
      await runGit(['worktree', 'add', '-B', remoteGit.branch, worktreeDir, ref], { cwd: repoDir, timeoutMs: 120000 });
    } else {
      await runGit(['checkout', '-B', remoteGit.branch], { cwd: worktreeDir }).catch(() => {});
    }
  });
  return worktreeDir;
}

export async function pushRemoteWorktree(worktreeDir, remoteGit) {
  if (!worktreeDir || !remoteGit?.branch) return;
  // All worktrees of one remote share a Git config. `push -u` writes branch
  // tracking config, so concurrent deliveries must not race config.lock;
  // serialize them on the same per-repo lock used by worktree preparation.
  const repoKey = createHash('sha256').update(String(remoteGit.remoteUrl ?? worktreeDir))
    .digest('hex').slice(0, 12);
  await withRepoLock(repoKey, async () => {
    const head = await runGit(['rev-parse', 'HEAD'], { cwd: worktreeDir }).catch(() => '');
    if (!head || head === remoteGit.base) return;
    await runGit(['push', '-u', 'origin', `HEAD:refs/heads/${remoteGit.branch}`, '--force'],
      { cwd: worktreeDir, timeoutMs: 180000 });
  });
}

// ---------------------------------------------------------------------------
// TRAE CLI discovery
// ---------------------------------------------------------------------------

function pathValue(env) {
  if (typeof env.PATH === 'string' && env.PATH) return env.PATH;
  for (const key of Object.keys(env)) {
    if (key.toUpperCase() === 'PATH' && typeof env[key] === 'string' && env[key]) return env[key];
  }
  return '';
}

function homeDirectory(env) {
  return env.HOME?.trim() || env.USERPROFILE?.trim() || homedir();
}

function existingFile(candidate) {
  if (typeof candidate !== 'string' || !candidate) return undefined;
  try { return statSync(candidate).isFile() ? candidate : undefined; } catch { return undefined; }
}

function firstExisting(candidates) {
  for (const candidate of candidates) {
    const found = existingFile(candidate);
    if (found) return found;
  }
  return undefined;
}

export function traeCliCandidates(config = {}, env = process.env) {
  const home = homeDirectory(env);
  const candidates = [
    config.cliEntry,
    env.DAEX_TRAE_CLI,
    env.TRAECLI_BIN,
    env.TRAE_CLI_BIN,
  ];
  const path = pathValue(env);
  for (const dir of path.split(delimiter)) {
    if (!dir) continue;
    const cleanDir = dir.trim().replace(/^"|"$/g, '');
    if (!cleanDir) continue;
    candidates.push(join(cleanDir, 'traecli.cmd'), join(cleanDir, 'traecli.exe'),
      join(cleanDir, 'traecli.bat'), join(cleanDir, 'traecli'), join(cleanDir, 'traex.exe'));
  }
  const installDir = env.TRAECLI_INSTALL_DIR?.trim() ||
    (process.platform === 'win32'
      ? (env.LOCALAPPDATA?.trim() ? join(env.LOCALAPPDATA.trim(), 'Programs', 'TraeCLI', 'bin') : '')
      : (env.XDG_BIN_HOME?.trim() || join(home, '.local', 'bin')));
  if (installDir) {
    for (const name of ['traecli.cmd', 'traecli.exe', 'traecli.bat', 'traecli', 'traex.exe', 'traex']) {
      candidates.push(join(installDir, name));
    }
  }
  // Explicit config/env overrides that are bare command names are resolved via PATH.
  return [...new Set(candidates.filter(value => typeof value === 'string' && value.length > 0))];
}

const NODE_SCRIPT = /\.(?:mjs|cjs|js)$/i;

/**
 * Resolve the TRAE CLI entry. Mirrors the local adapter's order:
 * config.cliEntry -> DAEX_TRAE_CLI -> TRAECLI_BIN / TRAE_CLI_BIN -> PATH -> installer dirs.
 * JavaScript entries (.mjs/.cjs/.js) are launched through node so tests and
 * shims can provide a mock CLI; native binaries (traecli / traecli.cmd) are
 * spawned directly (batch files are wrapped with cmd.exe at spawn time).
 */
export function resolveTraeCli(config = {}, env = process.env, options = {}) {
  const found = firstExisting(traeCliCandidates(config, env));
  if (!found) return undefined;
  const cwd = options.cwd || config.workDir || tmpdir();
  const mergedEnv = { ...env, ...(isRecord(config.env) ? config.env : {}) };
  const configuredArgs = Array.isArray(config.args) ? config.args.map(String) : [];
  if (NODE_SCRIPT.test(found)) {
    return {
      command: typeof config.cliNode === 'string' && config.cliNode ? config.cliNode : process.execPath,
      entry: found,
      binary: found,
      args: configuredArgs,
      cwd,
      env: mergedEnv,
    };
  }
  return {
    command: found,
    binary: found,
    args: configuredArgs,
    cwd,
    env: mergedEnv,
  };
}

function cliInvocation(cli, extraArgs) {
  const command = cli.command || cli.node || cli.binary || cli.entry;
  const args = [];
  if (cli.entry && command !== cli.entry) args.push(cli.entry);
  args.push(...extraArgs);
  return { command, args };
}

function quoteCmdArg(value) {
  if (/["%^\r\n]/.test(value)) throw Error('参数包含无法在 cmd.exe 中安全转义的字符');
  return `"${value}"`;
}

/**
 * Build the spawn spec. Windows `.cmd` / `.bat` shims go through
 * `cmd.exe /d /s /c "..."` with every argument quoted; everything else is
 * executed directly (no shell interpolation).
 */
export function buildTraeSpawn(command, args, env = process.env, platform = process.platform) {
  if (platform === 'win32' && /\.(?:cmd|bat)$/i.test(command)) {
    const inner = [command, ...args].map(quoteCmdArg).join(' ');
    return {
      command: env.ComSpec || env.COMSPEC || 'cmd.exe',
      args: ['/d', '/s', '/c', `"${inner}"`],
      windowsVerbatimArguments: true,
    };
  }
  return { command, args, windowsVerbatimArguments: false };
}

/**
 * TRAE CLI ACP arguments: always `acp serve`, append `--yolo` only for
 * danger-full-access, and never duplicate an explicit `--yolo` /
 * `--permission-mode`. Global flags (e.g. `--profile x`) stay before `acp serve`.
 */
export function traeAcpArgs(args, permission) {
  const input = Array.isArray(args) && args.length ? args.map(String) : ['acp', 'serve'];
  let result;
  if (input.includes('acp') && input.includes('serve')) {
    result = input;
  } else if (input.includes('acp')) {
    result = [...input, 'serve'];
  } else if (input.includes('serve')) {
    result = ['acp', ...input];
  } else {
    result = [...input, 'acp', 'serve'];
  }
  const explicitPermission = result.includes('--yolo') ||
    result.some(value => value === '--permission-mode' || value.startsWith('--permission-mode='));
  if (permission === 'danger-full-access' && !explicitPermission) result.push('--yolo');
  return result;
}

// ---------------------------------------------------------------------------
// TRAE auth, version and model probing
// ---------------------------------------------------------------------------

const TRAE_LOGGED_OUT = /not logged[ -]?in|logged[ -]?out|not signed[ -]?in|sign[ -]?in required|login required|unauthenticated|no (?:active )?(?:session|login)|未登录|未登陆/i;

/** Parse `traecli --version` output, e.g. `trae-cli version 0.121.3 build ...`. */
export function parseTraeVersion(output) {
  const first = String(output ?? '')
    .split(/\r?\n/)
    .map(line => line.trim())
    .find(Boolean);
  if (!first) return null;
  const match = /\bv?(\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?)\b/.exec(first);
  return match?.[1] ?? first.slice(0, 120);
}

/**
 * `traecli login status` classification: only exit code 0 with non-empty
 * output that does not contain logged-out wording counts as signed in.
 */
export function isTraeLoggedIn(output, exitCode) {
  const value = String(output ?? '').trim();
  return exitCode === 0 && value.length > 0 && !TRAE_LOGGED_OUT.test(value);
}

export function classifyTraeLogin(output, exitCode) {
  return isTraeLoggedIn(output, exitCode) ? 'signed-in' : 'signed-out';
}

function killProcessTree(child) {
  if (!child?.pid || child.exitCode !== null || child.signalCode !== null) return;
  try {
    if (process.platform === 'win32') {
      spawn('taskkill', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' })
        .on('error', () => {});
      try { child.kill('SIGKILL'); } catch { /* ignore */ }
    } else {
      try { process.kill(-child.pid, 'SIGKILL'); } catch { child.kill('SIGKILL'); }
    }
  } catch { /* best effort */ }
}

/**
 * Run one non-ACP TRAE CLI command (`--version`, `login status`, `login`).
 * Never rejects: transport / spawn failures are reported through `error`.
 */
export function execTraeCli(cli, args, options = {}) {
  const timeoutMs = Number(options.timeoutMs) > 0 ? Number(options.timeoutMs) : 15_000;
  const invocation = cliInvocation(cli, args);
  const env = cli.env || process.env;
  try { if (cli.cwd) mkdirSync(cli.cwd, { recursive: true }); } catch { /* spawn reports unusable cwd */ }
  let launch;
  try {
    launch = buildTraeSpawn(invocation.command, invocation.args, env);
  } catch (error) {
    return Promise.resolve({ exitCode: null, stdout: '', stderr: '', output: '', error });
  }
  return new Promise(resolve => {
    let child;
    try {
      child = spawn(launch.command, launch.args, {
        cwd: cli.cwd,
        env,
        windowsHide: true,
        windowsVerbatimArguments: launch.windowsVerbatimArguments,
        stdio: [options.stdin === 'inherit' ? 'inherit' : 'ignore', 'pipe', 'pipe'],
      });
    } catch (error) {
      resolve({ exitCode: null, stdout: '', stderr: '', output: '', error });
      return;
    }
    let stdout = '';
    let stderr = '';
    let outBuffer = '';
    let errBuffer = '';
    let settled = false;
    let timedOut = false;
    const feed = (chunk, isError) => {
      const text = chunk.toString('utf8');
      if (isError) stderr = (stderr + text).slice(-64 * 1024);
      else stdout = (stdout + text).slice(-64 * 1024);
      const callback = isError ? options.onStderr : options.onStdout;
      if (!callback) return;
      let buffer = (isError ? errBuffer : outBuffer) + text;
      let index;
      while ((index = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, index).replace(/\r$/, '');
        buffer = buffer.slice(index + 1);
        if (line) callback(line);
      }
      if (isError) errBuffer = buffer; else outBuffer = buffer;
    };
    const flush = () => {
      if (options.onStdout && outBuffer) options.onStdout(outBuffer.replace(/\r$/, ''));
      if (options.onStderr && errBuffer) options.onStderr(errBuffer.replace(/\r$/, ''));
      outBuffer = '';
      errBuffer = '';
    };
    const finish = (value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      options.signal?.removeEventListener('abort', onAbort);
      flush();
      resolve(value);
    };
    const onAbort = () => {
      killProcessTree(child);
      finish({ exitCode: null, stdout, stderr, output: stdout + stderr, error: Error('Trae CLI 命令已取消') });
    };
    const timer = setTimeout(() => {
      timedOut = true;
      killProcessTree(child);
      finish({
        exitCode: null, stdout, stderr, output: stdout + stderr,
        error: Error('Trae CLI 命令超时'),
      });
    }, timeoutMs);
    timer.unref?.();
    options.signal?.addEventListener('abort', onAbort, { once: true });
    if (options.signal?.aborted) onAbort();
    child.stdout?.on('data', chunk => feed(chunk, false));
    child.stderr?.on('data', chunk => feed(chunk, true));
    child.once('error', error => finish({
      exitCode: null, stdout, stderr, output: stdout + stderr, error,
    }));
    child.once('close', code => finish({
      exitCode: timedOut ? null : code, stdout, stderr, output: stdout + stderr,
    }));
  });
}

/**
 * Probe `traecli --version` and `traecli login status`.
 * Returns `{ authState, version?, error? }` where authState is one of
 * `missing` / `signed-out` / `signed-in`.
 */
export async function probeTraeRuntime(cli, options = {}) {
  const timeoutMs = Number(options.timeoutMs) > 0 ? Number(options.timeoutMs) : 15_000;
  const versionResult = await execTraeCli(cli, ['--version'], {
    timeoutMs, signal: options.signal,
  });
  if (versionResult.error) {
    return { authState: 'missing', error: 'TRAE CLI 不可用：' + clean(versionResult.error.message || versionResult.error) };
  }
  const versionOutput = `${versionResult.stdout ?? ''}\n${versionResult.stderr ?? ''}`.trim();
  if (versionResult.exitCode !== 0 && !versionOutput) {
    return { authState: 'missing', error: 'TRAE CLI --version 未返回版本信息' };
  }
  const version = parseTraeVersion(versionOutput) ?? undefined;
  const login = await execTraeCli(cli, ['login', 'status'], {
    timeoutMs, signal: options.signal,
  });
  if (login.error) {
    return {
      authState: version ? 'signed-out' : 'missing',
      ...(version ? { version } : {}),
      error: clean(login.error.message || login.error),
    };
  }
  const output = `${login.stdout ?? ''}\n${login.stderr ?? ''}`.trim();
  const authState = isTraeLoggedIn(output, login.exitCode) ? 'signed-in' : 'signed-out';
  return { authState, ...(version ? { version } : {}) };
}

// ---------------------------------------------------------------------------
// ACP stdio JSON-RPC channel
// ---------------------------------------------------------------------------

function stopChild(child) {
  try { child.stdin?.end(); } catch { /* ignore */ }
  if (!child || child.exitCode !== null || child.signalCode !== null) return;
  const timer = setTimeout(() => killProcessTree(child), 1000);
  timer.unref?.();
  child.once('exit', () => clearTimeout(timer));
}

function createAcpChannel(child, options = {}) {
  let buffer = '';
  let nextId = 1;
  const pending = new Map();
  let closedError = null;
  let stderrTail = '';

  const write = message => {
    if (closedError) throw closedError;
    child.stdin.write(JSON.stringify(message) + '\n');
  };
  const handle = async message => {
    if (!message || typeof message !== 'object') return;
    if (message.id !== undefined && message.method) {
      try {
        const result = await options.onServerRequest?.(message);
        if (closedError) return;
        write({ jsonrpc: '2.0', id: message.id, result: result ?? {} });
      } catch (error) {
        if (closedError) return;
        write({
          jsonrpc: '2.0', id: message.id,
          error: { code: -32000, message: String(error?.message || error) },
        });
      }
      return;
    }
    if (message.id !== undefined) {
      const entry = pending.get(Number(message.id));
      if (!entry) return;
      clearTimeout(entry.timer);
      pending.delete(Number(message.id));
      if (message.error !== undefined) {
        const detail = typeof message.error === 'string'
          ? message.error : message.error?.message || 'Trae ACP 返回错误';
        entry.reject(new Error(detail, {
          cause: typeof message.error === 'string' ? undefined : message.error.data,
        }));
      } else {
        entry.resolve(message);
      }
      return;
    }
    if (message.method) {
      try {
        options.onNotification?.(message);
      } catch (error) {
        close(error);
      }
    }
  };
  const feed = chunk => {
    buffer += chunk;
    let index;
    while ((index = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, index).replace(/\r$/, '');
      buffer = buffer.slice(index + 1);
      if (!line.trim()) continue;
      let message;
      try { message = JSON.parse(line); } catch { continue; }
      void handle(message);
    }
  };
  child.stdout.setEncoding('utf8');
  child.stdout.on('data', feed);
  child.stderr.setEncoding('utf8');
  child.stderr.on('data', chunk => {
    stderrTail = (stderrTail + chunk).slice(-1200);
  });
  const close = error => {
    if (closedError) return;
    closedError = error || Error('Trae ACP 通道已关闭');
    for (const entry of pending.values()) {
      clearTimeout(entry.timer);
      entry.reject(closedError);
    }
    pending.clear();
  };
  child.once('error', error => close(error));
  child.stdin.once('error', error => close(error));
  child.once('close', code => {
    close(Error('Trae ACP 已退出' + (code ? '（退出码 ' + code + '）' : '') +
      (stderrTail ? '：' + stderrTail.trim().slice(-300) : '')));
  });
  return {
    get closed() { return closedError !== null; },
    get stderr() { return stderrTail; },
    request(method, params = {}, timeoutMs = options.requestTimeoutMs ?? 25_000) {
      if (closedError) return Promise.reject(closedError);
      const id = nextId++;
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          pending.delete(id);
          reject(Error('Trae ACP 请求超时：' + method));
        }, timeoutMs);
        timer.unref?.();
        pending.set(id, { resolve, reject, timer });
        try {
          write({ jsonrpc: '2.0', id, method, params });
        } catch (error) {
          clearTimeout(timer);
          pending.delete(id);
          reject(error);
        }
      });
    },
    notify(method, params = {}) {
      try { write({ jsonrpc: '2.0', method, params }); } catch { /* ignore */ }
    },
    close,
  };
}

async function startTraeAcp(cli, options = {}) {
  options.signal?.throwIfAborted();
  try { mkdirSync(cli.cwd, { recursive: true }); } catch { /* spawn reports unusable cwd */ }
  const env = cli.env || process.env;
  const acpArgs = traeAcpArgs(cli.args, options.permission);
  const invocation = cliInvocation(cli, acpArgs);
  const launch = buildTraeSpawn(invocation.command, invocation.args, env);
  const child = spawn(launch.command, launch.args, {
    cwd: cli.cwd,
    env,
    windowsHide: true,
    windowsVerbatimArguments: launch.windowsVerbatimArguments,
    stdio: 'pipe',
    detached: process.platform !== 'win32',
  });
  let channel;
  let closed = false;
  const close = (error, kill = false) => {
    if (closed) return;
    closed = true;
    channel?.close(error);
    options.signal?.removeEventListener('abort', onAbort);
    if (kill) killProcessTree(child);
    else stopChild(child);
  };
  const onAbort = () => close(Error('Trae 操作已取消'), true);
  options.signal?.addEventListener('abort', onAbort, { once: true });
  channel = createAcpChannel(child, {
    onNotification: options.onNotification,
    onServerRequest: options.onServerRequest,
    requestTimeoutMs: options.requestTimeoutMs,
  });
  try {
    const initMessage = await channel.request('initialize', {
      protocolVersion: 1,
      clientInfo: { name: 'Daxe Trae Remote Bridge', version: '1' },
      clientCapabilities: {},
    }, options.initTimeoutMs ?? 30_000);
    return { child, channel, init: initMessage.result ?? {}, close };
  } catch (error) {
    close(error, true);
    throw error;
  }
}

// ---------------------------------------------------------------------------
// ACP model catalog
// ---------------------------------------------------------------------------

function acpSelect(options, category) {
  const config = (Array.isArray(options) ? options : []).find(item =>
    isRecord(item) && item.type === 'select' && (item.category === category ||
      (!item.category && (category !== 'thought_level' ? item.id === category :
        ['effort', 'reasoning_effort', 'thought_level'].includes(String(item.id))))));
  const id = textOf(config?.id);
  if (!id) return undefined;
  const choices = new Map();
  for (const item of (Array.isArray(config.options) ? config.options : [])) {
    if (!isRecord(item)) continue;
    const nested = Array.isArray(item.options) ? item.options : null;
    const group = nested ? textOf(item.name) || textOf(item.group) : undefined;
    for (const choice of nested ?? [item]) {
      if (!isRecord(choice)) continue;
      const value = textOf(choice.value) || textOf(choice.id);
      const description = textOf(choice.description);
      if (value && !choices.has(value)) {
        choices.set(value, {
          id: value,
          label: textOf(choice.name) || textOf(choice.label) || value,
          ...(description ? { description } : {}),
          ...(group ? { group } : {}),
        });
      }
    }
  }
  return { id, current: textOf(config.currentValue), choices: [...choices.values()] };
}

/**
 * Parse a Trae `session/new` / `session/load` result into the model catalog
 * reported by remote heartbeats. Accepts both wire shapes:
 * `models.availableModels` (`modelId` / `name` / `description`, current via
 * `currentModelId` / `currentModel`) and `configOptions` select entries.
 */
export function traeModelCatalog(result) {
  const record = isRecord(result) ? result : {};
  const modelSelect = acpSelect(record.configOptions, 'model');
  const effortSelect = acpSelect(record.configOptions, 'thought_level');
  const modelsRecord = isRecord(record.models) ? record.models : {};
  const available = Array.isArray(modelsRecord.availableModels) ? modelsRecord.availableModels
    : Array.isArray(record.availableModels) ? record.availableModels
      : [];
  const models = [];
  const seen = new Set();
  const add = (id, label, description, group) => {
    if (!id || seen.has(id) || models.length >= 120) return;
    seen.add(id);
    const item = { id, label: label || id };
    if (description) item.description = description.slice(0, 400);
    if (group) item.group = group.slice(0, 120);
    models.push(item);
  };
  for (const item of available) {
    if (typeof item === 'string') {
      add(textOf(item));
      continue;
    }
    if (!isRecord(item)) continue;
    add(
      textOf(item.modelId) || textOf(item.value) || textOf(item.id),
      textOf(item.name) || textOf(item.label),
      textOf(item.description),
      textOf(item.group),
    );
  }
  if (!models.length) {
    for (const choice of modelSelect?.choices ?? []) {
      add(choice.id, choice.label, choice.description, choice.group);
    }
  }
  if (effortSelect?.choices.length) {
    const efforts = effortSelect.choices.map(choice => ({
      id: choice.id,
      label: choice.label,
      ...(choice.description ? { description: choice.description.slice(0, 240) } : {}),
    }));
    for (const model of models) {
      model.efforts = efforts;
      if (effortSelect.current) model.defaultEffort = effortSelect.current;
    }
  }
  const currentModel = textOf(modelsRecord.currentModelId) || textOf(modelsRecord.currentModel) ||
    textOf(record.currentModel) || textOf(record.defaultModel) || textOf(modelSelect?.current) || undefined;
  const chosen = currentModel || models[0]?.id;
  return {
    models,
    ...(chosen ? { currentModel: chosen } : {}),
    ...(effortSelect?.current ? { currentEffort: effortSelect.current } : {}),
  };
}

export async function probeTraeModels(cli, options = {}) {
  const cwd = options.cwd || cli.cwd;
  try { mkdirSync(cwd, { recursive: true }); } catch { /* reported by spawn if unusable */ }
  const probeCli = { ...cli, cwd };
  let handle;
  try {
    handle = await startTraeAcp(probeCli, {
      signal: options.signal,
      requestTimeoutMs: options.requestTimeoutMs ?? 30_000,
      initTimeoutMs: options.initTimeoutMs ?? 25_000,
    });
    const opened = (await handle.channel.request('session/new', {
      cwd, mcpServers: [],
    }, options.requestTimeoutMs ?? 30_000)).result;
    if (!isRecord(opened)) throw Error('Trae 未返回会话信息');
    const catalog = traeModelCatalog(opened);
    if (!catalog.models.length && !catalog.currentModel) throw Error('Trae 未返回可用模型');
    return catalog;
  } finally {
    handle?.close(undefined, true);
  }
}

// ---------------------------------------------------------------------------
// ACP turn execution
// ---------------------------------------------------------------------------

export function shouldAutoAllow({ auto, permission, autoDecisions } = {}) {
  return autoDecisions !== false && auto === true && permission === 'danger-full-access';
}

function promptParts(message) {
  const parts = [{ type: 'text', text: String(message.prompt ?? '') }];
  for (const image of Array.isArray(message.images) ? message.images : []) {
    if (!image || typeof image.data !== 'string' || !image.data) continue;
    const mimeType = textOf(image.mimeType) || textOf(image.mediaType);
    if (!mimeType) continue;
    parts.push({ type: 'image', mimeType, data: image.data });
  }
  return parts;
}

/**
 * Run one ACP turn against `traecli acp serve`.
 *
 * `options.autoApprove === true` with `options.permission === 'danger-full-access'`
 * spawns the CLI with `--yolo` and selects the `allow_once` option for
 * `session/request_permission`. Anything else cancels the permission request
 * and fails the turn with an explicit "needs confirmation" error.
 */
export async function runAcpTurn(cli, message, options = {}) {
  const timeoutMs = Number(message.timeoutMs) > 0 ? Number(message.timeoutMs) : DEFAULT_TURN_TIMEOUT_MS;
  let handle;
  let target;
  let prompting = false;
  let permissionDenied = false;
  const chunks = [];
  const toolEvents = [];
  const onNotification = msg => {
    if (msg.method !== 'session/update') return;
    const params = msg.params;
    if (target && params?.sessionId && params.sessionId !== target) return;
    if (!prompting) return;
    const update = params?.update;
    if (!update || typeof update !== 'object') return;
    const kind = update.sessionUpdate;
    if (kind === 'agent_message_chunk' && update.content?.type === 'text' &&
        typeof update.content.text === 'string') {
      chunks.push(update.content.text);
      options.onUpdate?.({ kind: 'text', text: update.content.text });
      return;
    }
    if (typeof kind === 'string' && kind.startsWith('tool_call')) {
      const event = {
        kind: 'tool_call',
        phase: kind,
        ...(typeof update.toolCallId === 'string' ? { toolCallId: update.toolCallId } : {}),
        ...(typeof update.title === 'string' ? { title: update.title } : {}),
        ...(typeof update.status === 'string' ? { status: update.status } : {}),
        ...(typeof update.kind === 'string' ? { toolKind: update.kind } : {}),
      };
      toolEvents.push(event);
      options.onUpdate?.(event);
    }
  };
  const onServerRequest = async msg => {
    if (msg.method !== 'session/request_permission') {
      throw Error('不支持该客户端操作');
    }
    const params = msg.params ?? {};
    if (target && params.sessionId !== target) return { outcome: { outcome: 'cancelled' } };
    const optionsList = Array.isArray(params.options) ? params.options : [];
    const allowOnce = optionsList.find(entry =>
      entry && entry.kind === 'allow_once' && typeof entry.optionId === 'string' && entry.optionId);
    if (options.autoApprove === true && allowOnce) {
      options.onUpdate?.({
        kind: 'permission', approved: true,
        ...(params.toolCall?.toolCallId ? { toolCallId: params.toolCall.toolCallId } : {}),
        optionId: allowOnce.optionId,
      });
      return { outcome: { outcome: 'selected', optionId: allowOnce.optionId } };
    }
    permissionDenied = true;
    options.onUpdate?.({
      kind: 'permission', approved: false,
      ...(params.toolCall?.toolCallId ? { toolCallId: params.toolCall.toolCallId } : {}),
    });
    return { outcome: { outcome: 'cancelled' } };
  };
  try {
    handle = await startTraeAcp(cli, {
      signal: options.signal,
      onNotification,
      onServerRequest,
      permission: options.autoApprove === true ? options.permission : undefined,
      requestTimeoutMs: options.requestTimeoutMs ?? 25_000,
      initTimeoutMs: options.initTimeoutMs ?? 25_000,
    });
    const channel = handle.channel;
    const mcpServers = Array.isArray(options.mcpServers) ? options.mcpServers : [];
    const requestedSession = textOf(message.nativeId) ||
      (typeof message.sessionId === 'string' &&
        /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(message.sessionId)
        ? message.sessionId : undefined);
    let opened;
    if (requestedSession) {
      if (!handle.init.agentCapabilities?.loadSession) {
        throw Error('Trae CLI 未提供原会话续接');
      }
      opened = (await channel.request('session/load', {
        cwd: cli.cwd, mcpServers, sessionId: requestedSession,
      }, 30_000)).result;
      if (!opened || (opened.sessionId !== undefined && opened.sessionId !== requestedSession)) {
        throw Error('Trae 返回的会话与原会话不一致');
      }
      target = requestedSession;
    } else {
      opened = (await channel.request('session/new', {
        cwd: cli.cwd, mcpServers,
      }, 30_000)).result;
      target = textOf(opened?.sessionId);
      if (!target) throw Error('Trae 未返回原生会话 ID');
      if (target.length > 160) throw Error('Trae 未返回可续接的会话 ID');
      await options.onSession?.(target);
    }
    let config = opened?.configOptions;
    let modelsPayload = opened?.models;
    const desiredModel = textOf(message.model);
    let appliedModel;
    if (desiredModel) {
      const modelSelect = acpSelect(config, 'model');
      if (modelSelect) {
        if (!modelSelect.choices.some(choice => choice.id === desiredModel)) {
          throw Error('Trae ACP 未提供所选模型');
        }
        if (modelSelect.current !== desiredModel) {
          const changed = (await channel.request('session/set_config_option', {
            sessionId: target, configId: modelSelect.id, value: desiredModel,
          }, 30_000)).result;
          if (changed?.configOptions !== undefined) config = changed.configOptions;
          if (acpSelect(config, 'model')?.current !== desiredModel) {
            throw Error('Trae 未确认所选模型');
          }
        }
        appliedModel = desiredModel;
      } else {
        const catalog = traeModelCatalog({ configOptions: config, models: modelsPayload });
        if (catalog.models.length > 0 && !catalog.models.some(choice => choice.id === desiredModel)) {
          throw Error('Trae ACP 未提供所选模型');
        }
        if (catalog.currentModel !== desiredModel) {
          const changed = (await channel.request('session/set_model', {
            sessionId: target, modelId: desiredModel,
          }, 30_000)).result;
          if (changed?.configOptions !== undefined) config = changed.configOptions;
          if (changed?.models !== undefined) modelsPayload = changed.models;
        }
        appliedModel = desiredModel;
      }
    }
    const desiredEffort = textOf(message.effort);
    if (desiredEffort) {
      const effortSelect = acpSelect(config, 'thought_level');
      if (!effortSelect || !effortSelect.choices.some(choice => choice.id === desiredEffort)) {
        throw Error('Trae ACP 未提供所选推理档位');
      }
      if (effortSelect.current !== desiredEffort) {
        const changed = (await channel.request('session/set_config_option', {
          sessionId: target, configId: effortSelect.id, value: desiredEffort,
        }, 30_000)).result;
        if (changed?.configOptions !== undefined) config = changed.configOptions;
        if (acpSelect(config, 'thought_level')?.current !== desiredEffort) {
          throw Error('Trae 未确认所选推理档位');
        }
      }
    }
    const buildSettings = () => {
      const settings = traeModelCatalog({ configOptions: config, models: modelsPayload });
      if (appliedModel) settings.currentModel = appliedModel;
      return settings;
    };
    prompting = true;
    const response = await channel.request('session/prompt', {
      sessionId: target,
      prompt: promptParts(message),
    }, timeoutMs);
    const reply = response.result;
    if (reply?.sessionId && reply.sessionId !== target) throw Error('Trae 返回了其他会话的结果');
    if (permissionDenied) {
      throw Error('Trae 需要在客户端确认此授权，请确认后重试。');
    }
    if (reply?.stopReason !== 'end_turn') {
      throw Error('Trae 本轮未完成（' +
        String(reply?.stopReason ?? '缺少停止原因').slice(0, 60) + '）');
    }
    const result = chunks.join('').trim();
    if (!result) throw Error('Trae 未返回本次请求的文本回复');
    const catalog = buildSettings();
    return {
      sessionId: target,
      reply: result.slice(0, 32000),
      toolEvents,
      ...(catalog.models.length || catalog.currentModel ? { settings: catalog } : {}),
    };
  } finally {
    prompting = false;
    handle?.close(undefined, true);
  }
}

// ---------------------------------------------------------------------------
// Daemon loop
// ---------------------------------------------------------------------------

function defaultConfigPath(env = process.env) {
  if (env.DAEX_TRAE_CONFIG) return env.DAEX_TRAE_CONFIG;
  return fileURLToPath(new URL('./trae-remote.json', import.meta.url));
}

function cleanupLogValue(value) {
  return clean(String(value ?? '桥接错误')).replace(/traecli login --with-trae-pat\s+\S+/gi, 'traecli login [已隐藏]');
}

// BEGIN generated resourceSampler (node apps/server/scripts/sync-bridge-sampler.mjs)
export function resourceSampler() {
  const instance = randomUUID();
  let previous, cooling = false, healthy = 0, lastStart = 0, lastActive = 0;
  return (active, configured, sample, now = Date.now()) => {
    if (active > lastActive) lastStart = now;
    lastActive = active;
    if (!sample) {
      const cores = cpus();
      const ticks = cores.reduce((v, c) => {
        v.idle += c.times.idle;
        v.total += Object.values(c.times).reduce((a, b) => a + b, 0);
        return v;
      }, { idle: 0, total: 0 });
      const cpu = previous && ticks.total > previous.total
        ? Math.max(0, Math.min(100, Math.round(100 * (1 - (ticks.idle - previous.idle) / (ticks.total - previous.total))))) : null;
      previous = ticks;
      const mib = bytes => Math.floor(bytes / 1048576);
      const heap = getHeapStatistics();
      sample = { cpu, totalMiB: mib(totalmem()), availableMiB: mib(freemem()),
        pid: process.pid, rssMiB: mib(process.memoryUsage.rss()), heapLimitMiB: mib(heap.heap_size_limit),
        heapPercent: Math.min(100, Math.ceil(100 * heap.used_heap_size / heap.heap_size_limit)) };
    }
    const { cpu, totalMiB, availableMiB, rssMiB, heapPercent } = sample;
    const reserve = Math.min(totalMiB * 0.35, Math.max(768, totalMiB * 0.15));
    const memory = availableMiB < reserve || heapPercent >= 85;
    const saturated = cpu !== null && cpu >= 90;
    if (memory || saturated) { cooling = true; healthy = 0; }
    else if (cooling) {
      healthy = availableMiB > reserve * 1.2 && heapPercent < 76 && cpu !== null && cpu < 78 ? healthy + 1 : 0;
      if (healthy >= 2) cooling = false;
    }
    const pressure = memory ? 'memory' : saturated ? 'cpu' : cooling ? 'recovering' : 'normal';
    // Ramp up after each launch. A large machine can continue growing; a
    // loaded host still renews every running session and sends its replies.
    const cost = Math.max(384, rssMiB / Math.max(1, active));
    const headroom = Math.max(0, Math.floor((availableMiB - reserve) / cost));
    const cap = Number.isFinite(configured) && configured >= 1 ? Math.max(0, Math.floor(configured) - active) : 100;
    const slots = cooling || (active && now - lastStart < 15000) ? 0
      : Math.min(cap, cpu === null || cpu >= 75 ? 1 : Math.max(1, Math.ceil(headroom / 8)), active ? headroom : 1, active + 1);
    return { instance, ...sample, pressure, active, slots, host: hostname(), platform: process.platform };
  };
}
// END generated resourceSampler

export function createTraeBridge(options = {}) {
  const env = options.env || process.env;
  const fetchImpl = options.fetchImpl || fetch;
  const logger = options.logger || console;
  const heartbeatMs = options.heartbeatMs ?? HEARTBEAT_MS;
  const pollIntervalMs = options.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS;
  const authProbeMs = options.authProbeMs ?? DEFAULT_AUTH_PROBE_MS;
  const modelProbeMs = options.modelProbeMs ?? DEFAULT_MODEL_PROBE_MS;
  const presenceHeartbeatMs = options.presenceHeartbeatMs ?? DEFAULT_PRESENCE_HEARTBEAT_MS;
  const workDir = options.workDir || options.dataDir || join(homedir(), '.daxe', 'trae-remote', 'work');
  const dataDir = options.dataDir || join(homedir(), '.daxe', 'trae-remote');
  const probeDir = join(dataDir, 'probe');
  const readConfig = () => {
    let value;
    if (typeof options.config === 'function') value = options.config();
    else if (options.config) value = options.config;
    else {
      const path = options.configPath || defaultConfigPath(env);
      value = JSON.parse(readFileSync(path, 'utf8'));
    }
    if (!value || typeof value !== 'object') throw Error('Trae 桥接配置无效');
    return value;
  };
  const send = (config, path, body) => post(config, path, body, fetchImpl);
  const state = {
    authState: 'missing',
    authError: undefined,
    version: undefined,
    models: [],
    currentModel: undefined,
  };
  let stopped = false;
  let timer;
  let polling = false;
  let identity;
  let proxy;
  let cli;
  let lastError = '';
  let reportedKey = '';
  let lastReportAt = 0;
  let lastProbeAt = 0;
  let lastModelProbeAt = 0;
  let probing = false;
  let modelProbing = false;
  const shutdown = new AbortController();
  const active = new Map();
  const sampleResources = options.sampleResources ?? resourceSampler();
  const pendingReplies = new Map();

  const signalFor = ms => {
    const timeout = AbortSignal.timeout(ms);
    return options.signal
      ? AbortSignal.any([options.signal, shutdown.signal, timeout])
      : AbortSignal.any([shutdown.signal, timeout]);
  };

  function warn(error) {
    const reason = cleanupLogValue(error?.message || error).slice(0, 200);
    if (reason !== lastError) logger.warn?.('[Daxe]', reason);
    lastError = reason;
  }

  function resetIdentityState() {
    state.authState = cli ? 'signed-out' : 'missing';
    state.authError = undefined;
    state.version = undefined;
    state.models = [];
    state.currentModel = undefined;
    reportedKey = '';
    lastReportAt = 0;
    lastProbeAt = 0;
    lastModelProbeAt = 0;
  }

  function resolveCli(config) {
    return resolveTraeCli(config, env, { cwd: config.workDir || workDir });
  }

  function heartbeatBody() {
    const body = {
      bridge: 'trae',
      platform: 'trae',
      bridgeVersion: BRIDGE_VERSION,
      authState: state.authState,
    };
    if (state.version) body.version = state.version;
    if (state.authError) body.authError = state.authError;
    if (state.models.length) body.models = state.models;
    if (state.currentModel) body.currentModel = state.currentModel;
    return body;
  }

  async function reportHeartbeat(force = false) {
    if (!identity) return { ok: true };
    const config = identity;
    const body = heartbeatBody();
    const key = JSON.stringify(body);
    const now = Date.now();
    if (!force && key === reportedKey) return { ok: true };
    const check = await send(config, 'heartbeat', body);
    if (config.agentId && check?.agentId !== config.agentId) {
      throw Error('桥接凭据与目标智能体不匹配');
    }
    reportedKey = key;
    lastReportAt = now;
    return check ?? {};
  }

  async function refreshModels(config, force = false) {
    if (modelProbing || stopped || !cli) return;
    if (!force && Date.now() - lastModelProbeAt < modelProbeMs) return;
    modelProbing = true;
    lastModelProbeAt = Date.now();
    const modelCli = { ...cli, cwd: probeDir };
    try {
      const catalog = await probeTraeModels(modelCli, {
        signal: signalFor(60_000), cwd: probeDir,
      });
      if (stopped || identity !== config) return;
      state.models = catalog.models;
      state.currentModel = catalog.currentModel;
      state.authError = undefined;
      await reportHeartbeat(true);
    } catch (error) {
      if (identity === config && !stopped) {
        state.authError = ('模型探测失败：' + cleanupLogValue(error.message || error)).slice(0, 240);
        try { await reportHeartbeat(true); } catch (reportError) { warn(reportError); }
      }
      warn(error);
    } finally {
      modelProbing = false;
    }
  }

  async function probeRuntime(forceModels = false) {
    if (probing || stopped || !identity) return;
    const config = identity;
    probing = true;
    lastProbeAt = Date.now();
    try {
      if (!cli) cli = resolveCli(config);
      if (!cli) {
        state.authState = 'missing';
        state.authError = '未找到 Trae CLI（traecli），请安装 TRAE CLI 2.0 并运行 traecli login';
        state.version = undefined;
        state.models = [];
        state.currentModel = undefined;
        await reportHeartbeat(true).catch(reportError => warn(reportError));
        return;
      }
      const result = await probeTraeRuntime(cli, { signal: signalFor(45_000) });
      if (stopped || identity !== config) return;
      const before = JSON.stringify([state.authState, state.version, state.authError]);
      state.version = result.version ?? state.version;
      state.authState = result.authState;
      if (result.authState === 'signed-in') {
        state.authError = result.error;
        const changed = before !== JSON.stringify([state.authState, state.version, state.authError]);
        if (changed || forceModels || !state.models.length) await reportHeartbeat(true);
        if (!state.models.length || forceModels || Date.now() - lastModelProbeAt >= modelProbeMs) {
          await refreshModels(config, true);
        }
      } else {
        state.authError = result.error;
        state.models = [];
        state.currentModel = undefined;
        await reportHeartbeat(true);
      }
    } catch (error) {
      if (identity === config && !stopped) {
        state.authState = cli ? 'signed-out' : 'missing';
        state.authError = cleanupLogValue(error.message || error).slice(0, 240);
        try { await reportHeartbeat(true); } catch (reportError) { warn(reportError); }
      }
      warn(error);
    } finally {
      probing = false;
    }
  }

  async function sendReceipt(config, key, path, body) {
    try {
      const receipt = await send(config, path, body);
      if (receipt?.ok === false) throw Error('远端回执未被接受');
      pendingReplies.delete(key);
      return receipt;
    } catch (error) {
      pendingReplies.set(key, [path, body]);
      warn(error);
      return undefined;
    }
  }

  async function optionalPost(config, path, body) {
    try {
      return await send(config, path, body);
    } catch (error) {
      if (/ HTTP (400|404|405|409|422|501)\b/.test(String(error?.message || ''))) return undefined;
      throw error;
    }
  }

  async function renewLease(config, message, task, extra) {
    const enhanced = extra && Object.keys(extra).length > 0 ? extra : undefined;
    if (task) {
      try {
        await send(config, 'heartbeat', { runId: task.runId, ...(enhanced ?? {}) });
      } catch (error) {
        if (enhanced && / HTTP (400|422)\b/.test(String(error?.message || ''))) {
          await send(config, 'heartbeat', { runId: task.runId });
        } else {
          throw error;
        }
      }
      return;
    }
    if (!message.id) return;
    try {
      await send(config, 'chat/heartbeat', { id: message.id, ...(enhanced ?? {}) });
    } catch (error) {
      if (enhanced && / HTTP (400|422)\b/.test(String(error?.message || ''))) {
        await send(config, 'chat/heartbeat', { id: message.id });
      } else {
        throw error;
      }
    }
  }

  function mcpServersFor(config) {
    if (!Number.isInteger(config.mcpPort) || !/^[\w-]{43}$/.test(config.mcpKey || '')) return [];
    return [{
      type: 'http',
      name: 'daxe',
      url: `http://127.0.0.1:${config.mcpPort}/mcp`,
      headers: [{ name: 'Authorization', value: 'Bearer ' + config.mcpKey }],
    }];
  }

  function permissionFor(message, task, config) {
    const candidate = message.permission ?? task?.permission ?? task?.issue?.permission ?? config.permission;
    return typeof candidate === 'string' ? candidate : undefined;
  }

  function isAutoPatrol(message, task) {
    return Boolean(task) || message.auto === true || message.autoDispatch === true ||
      message.source === 'patrol' || message.origin === 'patrol' || message.patrol === true ||
      message.auto === 'patrol';
  }

  function runWork(config, message, task) {
    const key = task ? `task:${task.runId}` : message.sessionId;
    const receiptKey = task ? `task:${task.runId}` : `msg:${message.id}`;
    const permission = permissionFor(message, task, config);
    const auto = isAutoPatrol(message, task);
    const autoApprove = shouldAutoAllow({ auto, permission, autoDecisions: config.autoDecisions });
    const prompt = task
      ? textOf(task.issue?.promptText) || textOf(task.issue?.goal)
      : String(message.prompt ?? '');
    const controller = new AbortController();
    let remoteWorktreeDir;
    let streamText = '';
    let pendingText = '';
    let pendingTools = [];
    let recentEvents = [];
    let flushing = false;
    let closed = false;
    let heartbeatTimer;

    const buildProgress = (stage) => {
      const latestTool = recentEvents.at(-1);
      const summary = latestTool?.label || (streamText ? '正在生成回复' : undefined);
      if (!streamText && !recentEvents.length && !stage) return undefined;
      return {
        ...(stage ? { stage } : { stage: recentEvents.length ? 'tool' : 'responding' }),
        ...(summary ? { summary } : {}),
        ...(streamText ? { text: streamText.slice(-16000) } : {}),
        ...(recentEvents.length ? { events: recentEvents.slice(-8) } : {}),
      };
    };

    const flushProgress = async (stage) => {
      if (closed || flushing || (!pendingText && !pendingTools.length && !stage)) return;
      flushing = true;
      const extra = { activity: 'tool' };
      if (pendingTools.length) extra.toolCall = pendingTools[pendingTools.length - 1];
      if (pendingText) {
        extra.text = pendingText.slice(-2000);
        pendingText = '';
      }
      if (pendingTools.length) pendingTools = [];
      const progress = buildProgress(stage);
      if (progress) extra.progress = progress;
      try {
        await renewLease(config, message, task, extra);
      } catch (error) {
        warn(error);
      } finally {
        flushing = false;
      }
    };

    active.set(key, { id: message.id, kind: task ? 'task' : 'chat', sessionId: message.sessionId, controller });
    heartbeatTimer = setInterval(() => {
      if (closed) return;
      const extra = { activity: 'tool' };
      if (pendingText) { extra.text = pendingText.slice(-2000); pendingText = ''; }
      if (pendingTools.length) { extra.toolCall = pendingTools[pendingTools.length - 1]; pendingTools = []; }
      const progress = buildProgress();
      if (progress) extra.progress = progress;
      void renewLease(config, message, task, extra).catch(warn);
    }, heartbeatMs);
    heartbeatTimer.unref?.();

    const execution = (async () => {
      try {
        if (!task && message.id) {
          await optionalPost(config, 'chat/accept', {
            id: message.id, sessionId: message.sessionId,
          }).catch(() => undefined);
        }
        let prepared = {
          ...message,
          prompt,
          permission,
          ...((Number(message.timeoutMs) > 0 || Number(config.timeoutMs) > 0)
            ? { timeoutMs: Number(message.timeoutMs) > 0 ? Number(message.timeoutMs) : Number(config.timeoutMs) } : {}),
        };
        const remoteGit = message.remoteGit ?? task?.issue?.remoteGit;
        if (remoteGit?.remoteUrl) {
          await ensureRemoteGitCredential(config, remoteGit.remoteUrl, send).catch(warn);
          remoteWorktreeDir = await prepareRemoteWorktree(remoteGit, {
            root: config.gitRoot || options.gitRoot,
          });
          prepared = { ...prepared, cwd: remoteWorktreeDir };
        }
        const runCli = {
          ...cli,
          cwd: prepared.cwd || config.workDir || workDir,
        };
        if (!task && prepared.cwd && !existsSync(prepared.cwd)) {
          mkdirSync(prepared.cwd, { recursive: true });
        }
        if (!existsSync(runCli.cwd)) mkdirSync(runCli.cwd, { recursive: true });
        controller.signal.throwIfAborted();
        const result = await runAcpTurn(runCli, prepared, {
          signal: controller.signal,
          permission,
          autoApprove,
          mcpServers: mcpServersFor(config),
          onSession: task ? undefined : async nativeId => {
            const bound = await send(config, 'chat/bind', { id: message.id, nativeId });
            if (!bound?.ok) throw Error('无法绑定远程原会话');
          },
          onUpdate: event => {
            if (event.kind === 'text') {
              pendingText += event.text;
              streamText = (streamText + event.text).slice(-16000);
            } else if (event.kind === 'tool_call') {
              pendingTools.push(event);
              const label = `调用工具 ${event.title || event.name || event.toolName || 'tool'}`.slice(0, 200);
              recentEvents = [...recentEvents.slice(-11), { kind: 'tool', label }];
              void flushProgress('tool');
            }
            try { options.onUpdate?.(event); } catch { /* observer */ }
          },
        });
        if (remoteWorktreeDir && remoteGit) {
          await pushRemoteWorktree(remoteWorktreeDir, remoteGit);
        }
        const [path, body] = task
          ? ['report', { runId: task.runId, outcome: 'succeeded', summary: result.reply.slice(0, 6000) }]
          : ['chat/reply', { id: message.id, sessionId: message.sessionId, reply: result.reply }];
        await sendReceipt(config, receiptKey, path, body);
      } catch (error) {
        const detail = cleanupLogValue(error?.message || 'Trae 执行失败').slice(0, 1000);
        const [path, body] = task
          ? ['report', { runId: task.runId, outcome: 'failed', summary: detail }]
          : ['chat/reply', { id: message.id, sessionId: message.sessionId, error: controller.signal.aborted ? '已手动停止' : detail }];
        await sendReceipt(config, receiptKey, path, body);
      } finally {
        closed = true;
        clearInterval(heartbeatTimer);
        active.delete(key);
      }
    })();
    void execution;
    return execution;
  }

  async function handleNewIdentity(config) {
    proxy?.close();
    proxy = undefined;
    pendingReplies.clear();
    cli = resolveCli(config);
    resetIdentityState();
    if (cli) cli = { ...cli, cwd: config.workDir || workDir };
    // Bind the loopback proxy before the first network round trip, holding MCP
    // requests until identity is verified by heartbeat (same as DSH bridge).
    const body = heartbeatBody();
    const ready = send(config, 'heartbeat', body).then(check => {
      if (config.agentId && check?.agentId !== config.agentId) {
        throw Error('桥接凭据与目标智能体不匹配');
      }
      reportedKey = JSON.stringify(body);
      lastReportAt = Date.now();
    });
    try {
      const hasMcp = Number.isInteger(config.mcpPort) && /^[\w-]{43}$/.test(config.mcpKey || '');
      proxy = config.channel && hasMcp ? startMcpProxy(config, async (...args) => {
        await ready;
        return forward(...args, fetchImpl);
      }) : undefined;
      await ready;
    } catch (error) {
      void ready.catch(() => {});
      proxy?.close();
      proxy = undefined;
      throw error;
    }
    if (stopped) return;
    identity = config;
    void probeRuntime(true);
  }

  async function tick() {
    if (stopped || polling) return;
    polling = true;
    try {
      const next = readConfig();
      if (JSON.stringify(identity) !== JSON.stringify(next)) {
        if (active.size > 0) return;
        await handleNewIdentity(next);
        if (stopped || !identity) return;
      }
      const config = identity;
      for (const [key, [path, body]] of [...pendingReplies.entries()]) {
        await sendReceipt(config, key, path, body);
      }
      const probeEvery = Number(config.authProbeMs) > 0 ? Number(config.authProbeMs) : authProbeMs;
      const modelsEvery = Number(config.modelProbeMs) > 0 ? Number(config.modelProbeMs) : modelProbeMs;
      const presenceEvery = Number(config.presenceHeartbeatMs) > 0
        ? Number(config.presenceHeartbeatMs) : presenceHeartbeatMs;
      if (!probing && Date.now() - lastProbeAt >= probeEvery) {
        void probeRuntime(false);
      }
      if (cli && !probing && state.authState === 'signed-in' &&
          (!state.models.length || Date.now() - lastModelProbeAt >= modelsEvery)) {
        void refreshModels(config, true);
      }
      // Do not race a stale presence snapshot against auth transition heartbeats
      // while a probe is in flight.
      if (!probing && Date.now() - lastReportAt >= presenceEvery) {
        try { await reportHeartbeat(true); } catch (error) { warn(error); }
      }
      const configuredMax = Number(config.maxConcurrency);
      const resources = sampleResources(active.size, configuredMax);
      const { slots } = resources;
      const poll = await send(config, 'chat/poll', {
        resources,
        bridgeVersion: 2,
        bridge: 'trae',
        platform: 'trae',
        busy: options.updates?.trial || slots === 0,
        maxMessages: Math.max(1, Math.min(100, slots)),
        activeSessionIds: [...active.values()]
          .filter(entry => entry.kind === 'chat' && entry.sessionId)
          .map(entry => entry.sessionId).slice(0, 200),
        acceptsImages: true,
        authState: state.authState,
        ...(state.version ? { version: state.version } : {}),
        ...(state.models.length ? { models: state.models } : {}),
        ...(state.currentModel ? { currentModel: state.currentModel } : {}),
      });
      if (stopped) return;
      for (const entry of active.values()) {
        if (entry.kind === 'chat' && Array.isArray(poll?.cancelMessageIds) && poll.cancelMessageIds.includes(entry.id)) {
          entry.controller.abort(new Error('已手动停止'));
        }
      }
      const incoming = Array.isArray(poll.messages) ? poll.messages : poll.message ? [poll.message] : [];
      if (options.updates && await options.updates.poll(config, (cfg, path, body) => forward(cfg, path, body, fetchImpl),
          !incoming.length && !active.size && !pendingReplies.size && !probing && !modelProbing)) return;
      let started = 0;
      if (incoming.length) {
        for (const message of incoming) {
          if (!message || typeof message !== 'object') continue;
          if (!message.sessionId || typeof message.prompt !== 'string') continue;
          if (active.has(message.sessionId)) continue;
          if (!cli) {
            await optionalPost(config, 'chat/reply', {
              id: message.id, sessionId: message.sessionId,
              error: 'Trae CLI 未安装，请先安装 traecli 并完成登录',
            }).catch(() => undefined);
            continue;
          }
          started++;
          void runWork(config, message);
        }
      }
      // Drain available patrol tasks while slots remain; each task owns its own
      // isolated ACP session/worktree and runs concurrently with chat turns.
      let remaining = slots - started;
      while (!stopped && cli && remaining > 0) {
        const { task } = await send(config, 'claim', {});
        if (!task?.runId) break;
        const taskKey = `task:${task.runId}`;
        if (active.has(taskKey)) break;
        remaining--;
        void runWork(config, { prompt: task.issue?.promptText || task.issue?.goal, sessionId: taskKey }, task);
      }
      if (active.size > 0) return;
      await yieldToEventLoop();
    } catch (error) {
      warn(error);
    } finally {
      polling = false;
    }
  }

  function start() {
    if (timer || stopped) return;
    timer = setInterval(() => void tick(), pollIntervalMs);
    void tick();
  }

  function stop() {
    if (stopped) return;
    stopped = true;
    if (timer) clearInterval(timer);
    timer = undefined;
    shutdown.abort();
    for (const entry of active.values()) entry.controller.abort();
    active.clear();
    proxy?.close();
    proxy = undefined;
  }

  return {
    state,
    start,
    stop,
    tick,
    get polling() { return polling; },
    get activeCount() { return active.size; },
  };
}

// ---------------------------------------------------------------------------
// Standalone --login fallback and CLI entrypoint
// ---------------------------------------------------------------------------

export async function runLoginCli(options = {}) {
  const env = options.env || process.env;
  const config = options.config || {};
  const log = options.log || (line => console.log(line));
  const error = options.error || (line => console.error(line));
  const cli = resolveTraeCli(config, env, {
    cwd: config.workDir || options.workDir || tmpdir(),
  });
  if (!cli) {
    error('[Daxe] 未找到 Trae CLI（traecli）。请先安装 TRAE CLI 2.0（https://docs.trae.cn/cli），' +
      '或设置 TRAECLI_BIN / TRAECLI_INSTALL_DIR');
    return 1;
  }
  try {
    const before = await probeTraeRuntime(cli, {
      timeoutMs: Number(config.probeTimeoutMs) > 0 ? Number(config.probeTimeoutMs) : 15_000,
      signal: options.signal,
    });
    if (before.authState === 'signed-in') {
      log('Trae CLI 已登录，无需重复登录');
      return 0;
    }
    const loginArgs = Array.isArray(config.loginArgs) && config.loginArgs.length
      ? config.loginArgs.map(String) : ['login'];
    const loginTimeoutMs = Number(config.loginTimeoutMs) > 0
      ? Number(config.loginTimeoutMs)
      : (Number(options.loginTimeoutMs) > 0 ? Number(options.loginTimeoutMs) : 180_000);
    log('正在启动 Trae CLI 登录：traecli ' + loginArgs.join(' '));
    const loginResult = await execTraeCli(cli, loginArgs, {
      timeoutMs: loginTimeoutMs,
      signal: options.signal,
      stdin: 'inherit',
      onStdout: line => log(line),
      onStderr: line => error(line),
    });
    if (loginResult.error) throw loginResult.error;
    const loginFailed = loginResult.exitCode !== 0 && loginResult.exitCode !== null;
    const loginPollMs = Math.max(10,
      Number(config.loginPollMs) > 0 ? Number(config.loginPollMs)
        : (Number(options.loginPollMs) > 0 ? Number(options.loginPollMs) : 1000));
    const deadline = Date.now() + loginTimeoutMs;
    let result = await probeTraeRuntime(cli, {
      timeoutMs: 15_000,
      signal: options.signal,
    });
    // Some CLI versions return before the browser login lands in the local
    // credential store; keep checking `login status` until the deadline.
    while (result.authState !== 'signed-in' && !loginFailed &&
        Date.now() < deadline && !options.signal?.aborted) {
      await sleep(Math.min(loginPollMs, Math.max(10, deadline - Date.now())));
      result = await probeTraeRuntime(cli, { timeoutMs: 15_000, signal: options.signal });
    }
    if (result.authState !== 'signed-in') {
      if (loginResult.exitCode !== 0 && loginResult.exitCode !== null) {
        error('[Daxe] Trae CLI 登录命令失败（退出码 ' + loginResult.exitCode + '）');
      } else {
        error('[Daxe] Trae CLI 登录未完成，请确认已在浏览器完成登录');
      }
      return 1;
    }
    log('Trae CLI 已登录');
    return 0;
  } catch (failure) {
    error('[Daxe] ' + cleanupLogValue(failure?.message || failure));
    return 1;
  }
}

function parseArgs(argv) {
  const args = { login: false, help: false, config: undefined };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--login') args.login = true;
    else if (arg === '--help' || arg === '-h') args.help = true;
    else if (arg === '--config') args.config = argv[++i];
    else if (arg.startsWith('--config=')) args.config = arg.slice('--config='.length);
  }
  return args;
}

const USAGE = [
  '用法：node trae-remote-bridge.mjs [--config <trae-remote.json>]',
  '      node trae-remote-bridge.mjs --login [--config <trae-remote.json>]',
].join('\n');

export async function main(argv = process.argv.slice(2), env = process.env) {
  const args = parseArgs(argv);
  if (args.help) {
    console.log(USAGE);
    return 0;
  }
  const configPath = args.config || defaultConfigPath(env);
  let config;
  try {
    config = JSON.parse(readFileSync(configPath, 'utf8'));
  } catch (error) {
    if (!args.login) {
      console.error('[Daxe] 无法读取 Trae 桥接配置：' + cleanupLogValue(error.message || error));
      return 1;
    }
    config = undefined;
  }
  if (args.login) {
    return runLoginCli({ config: config || {}, env });
  }
  if (!config) {
    console.error('[Daxe] 未找到 Trae 远程桥接配置：' + configPath);
    return 1;
  }
  const bridge = superviseBridge({ config, configPath, env, ...(config.bridgeOptions || {}) });
  const shutdown = () => {
    bridge.stop();
    setTimeout(() => process.exit(0), 50).unref?.();
  };
  process.once('SIGINT', shutdown);
  process.once('SIGTERM', shutdown);
  bridge.start();
  console.log('[Daxe] Trae 远程桥接已启动');
  return 0;
}

function isMainModule() {
  if (!process.argv[1]) return false;
  try {
    const invoked = realpathSync(resolvePath(process.argv[1])).toLowerCase();
    const self = realpathSync(fileURLToPath(import.meta.url)).toLowerCase();
    return invoked === self;
  } catch {
    return pathToFileURL(resolvePath(process.argv[1])).href === import.meta.url;
  }
}

if (isMainModule()) {
  main().then(code => {
    if (code) process.exitCode = code;
  }).catch(error => {
    console.error('[Daxe] ' + cleanupLogValue(error?.message || error));
    process.exitCode = 1;
  });
}

export function launchBridge(options, updates) {
  return createTraeBridge({ ...options, updates });
}

// BEGIN generated superviseBridge
import * as bridgeFs from 'node:fs';
import { fileURLToPath as bridgePath, pathToFileURL as bridgeURL } from 'node:url';

// Keep a single owner of the polling loop (including in the DSH plugin host).
// A candidate runs one busy poll before it may replace the installed script.
export function superviseBridge(options, entry = import.meta.url, initial = launchBridge, timeoutMs = 120000) {
  const file = bridgePath(entry);
  const hash = bytes => createHash('sha256').update(bytes).digest('hex');
  const metadata = source => /^\/\/ Daxe-Bridge: ([a-z]+) (\d+)\r?\n/.exec(source);
  const installed = readFileSync(file, 'utf8');
  const [, platform, build] = metadata(installed) || [];
  let current = { factory: initial, revision: Number(build), sha256: hash(installed) };
  let active, staged, timer, checking, closed = false, nextCheck = 0;
  const cleanFile = path => { try { bridgeFs.unlinkSync(path); } catch { /* already removed */ } };
  const paired = (candidate, config) => config.autoUpdate !== false && config.channel &&
    config.channel === candidate.channel && config.agentId === candidate.agentId && config.key === candidate.key;

  async function check(config, send) {
    // forward verifies the encrypted response, including request UUID and agent ID.
    // Use a separate route state so update failures cannot delay normal traffic.
    const result = await send({ ...config }, 'bridge/update', {
      platform, revision: current.revision, sha256: current.sha256,
    });
    if (closed || result.status !== 200) return;
    const { platform: target, revision, sha256, source } = JSON.parse(result.data);
    if (target !== platform || !Number.isSafeInteger(revision) || revision <= current.revision ||
        typeof source !== 'string' || source.length > 1024 * 1024 || hash(source) !== sha256 ||
        !source.startsWith('// Daxe-Bridge: ' + platform + ' ' + revision + '\n')) throw Error('invalid update');
    staged = { source, sha256, revision, channel: config.channel, agentId: config.agentId, key: config.key };
  }

  function commit(candidate) {
    const backup = file + '.' + randomUUID() + '.bak';
    if (hash(readFileSync(file)) !== current.sha256 || hash(readFileSync(candidate.path)) !== candidate.sha256)
      throw Error('bridge changed');
    bridgeFs.copyFileSync(file, backup, bridgeFs.constants.COPYFILE_EXCL);
    try {
      bridgeFs.renameSync(backup, file + '.bak');
      bridgeFs.renameSync(candidate.path, file);
    } finally { cleanFile(backup); }
    current = { factory: candidate.factory, revision: candidate.revision, sha256: candidate.sha256 };
    clearTimeout(timer);
    console.info('[Daxe] 远程桥接已更新', platform, current.revision);
  }

  async function rollback(trial) {
    if (closed || active !== trial || !trial.candidate) return;
    active = undefined;
    clearTimeout(timer);
    cleanFile(trial.candidate.path);
    nextCheck = Date.now() + 30 * 60000;
    console.warn('[Daxe] 桥接更新未通过启动验证，恢复旧版');
    await trial.bridge?.stop();
    if (!closed) await boot();
  }

  async function swap(previous, candidate) {
    const path = file + '.' + randomUUID() + '.mjs';
    try {
      if (hash(readFileSync(file)) !== current.sha256) throw Error('installed file changed');
      bridgeFs.writeFileSync(path, candidate.source, { flag: 'wx', mode: bridgeFs.statSync(file).mode & 0o777 });
      const module = await import(bridgeURL(path).href);
      if (closed || typeof module.launchBridge !== 'function') throw Error('invalid entry');
      await previous.bridge.stop();
      if (closed) { cleanFile(path); return; }
      await boot({ ...candidate, path, factory: module.launchBridge });
    } catch {
      cleanFile(path);
      console.warn('[Daxe] 桥接更新加载失败，保留旧版');
    }
  }

  async function boot(candidate) {
    const owner = { candidate };
    active = owner;
    const updates = {
      get trial() { return !!owner.candidate; },
      poll(config, send, idle) {
        if (closed || owner !== active) return true;
        if (owner.candidate) {
          try {
            if (!paired(owner.candidate, config)) throw Error('pairing changed');
            commit(owner.candidate);
            owner.candidate = undefined;
          } catch { void rollback(owner); }
          return true;
        }
        if (staged && !paired(staged, config)) staged = undefined;
        if (!platform || !config.channel || config.autoUpdate === false) return false;
        if (staged && idle) {
          const candidate = staged;
          staged = undefined;
          return swap(owner, candidate).then(() => true);
        }
        if (!checking && !staged && Date.now() >= nextCheck) {
          nextCheck = Date.now() + 5 * 60000;
          checking = check(config, send).catch(() => {
            console.warn('[Daxe] 暂时无法验证桥接更新，稍后自动重试');
          }).finally(() => { checking = undefined; });
        }
        return false;
      },
    };
    try {
      owner.bridge = (candidate || current).factory(options, updates);
      if (candidate) timer = setTimeout(() => void rollback(owner), timeoutMs);
      await owner.bridge.start();
    } catch (error) {
      if (!candidate) throw error;
      await rollback(owner);
    }
  }
  return {
    start: () => boot(),
    async stop() {
      closed = true;
      clearTimeout(timer);
      if (active?.candidate) cleanFile(active.candidate.path);
      await active?.bridge?.stop();
    },
  };
}
// END generated superviseBridge
