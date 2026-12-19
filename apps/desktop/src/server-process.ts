/**
 * 内置 server 子进程：随机端口 + 随机 token，退出时确保清理。
 *
 * 这里只放「可单测」的纯逻辑与 spawn 封装；Electron 相关代码在 `main.ts`。
 */

import { spawn, type ChildProcess } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import {
  appendFileSync,
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  statSync,
  unlinkSync,
} from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createServer, Socket } from 'node:net';
import { createInterface } from 'node:readline';

export interface ServerLaunchOptions {
  /** server 入口（默认 apps/server/dist/server.js）。 */
  entry?: string;
  /** 数据库文件；缺省用 Electron userData 下的 daex.db。 */
  dbPath?: string;
  /** 启动超时（等待端口可连）。 */
  startupTimeoutMs?: number;
  /** node 可执行文件；测试可注入。 */
  execPath?: string;
  /** server 日志落盘；缺省丢弃（桌面端可传 userData/logs/server.log）。 */
  logPath?: string;
  /** 额外环境变量（例如 DAEX_WEB_DIST 让 server 托管 web；测试注入用）。 */
  extraEnv?: NodeJS.ProcessEnv;
  env?: NodeJS.ProcessEnv;
  /** 优先尝试的固定端口（例如桌面端 5181）；被占用时回退到随机空闲端口。 */
  preferredPort?: number;
  /** 桌面端把云端会话读写接到 DesktopCredentialStore；不传则不开放该通道。 */
  cloudSession?: CloudSessionBridge;
  /** TAN-11183：设备配对凭据同样只经主进程加密存储。 */
  deviceCredentials?: DeviceCredentialBridge;
  /**
   * TAN-11191：启动前完整性预检。
   * - `auto`（默认）：校验入口；若 server 根目录有 package.json 再校验运行时依赖。
   * - `strict`：强制要求 package.json 与全部运行时依赖（桌面生产启动使用）。
   * - `off`：只校验入口（自定义/测试入口）。
   */
  preflight?: ServerPreflightMode;
}

export interface RunningServer {
  child: ChildProcess;
  port: number;
  token: string;
  baseUrl: string;
  stop(): Promise<void>;
}

/** 云端 JWT：只在内置 server 与 Electron 主进程之间通过 IPC 传递。 */
export interface CloudSessionTokens {
  accessToken: string;
  refreshToken: string;
  expiresAt: string;
  tokenType?: string;
}

export interface CloudSessionBridge {
  load(): Promise<CloudSessionTokens | null>;
  save(tokens: CloudSessionTokens): Promise<void>;
  clear(): Promise<void>;
}

/** TAN-11183：自动配对后的设备凭据（只存加密文件）。 */
export interface DeviceCredentialRecord {
  deviceId: string;
  deviceToken: string;
  teamId?: string;
  cloudOrigin?: string;
}

export interface DeviceCredentialBridge {
  load(): Promise<DeviceCredentialRecord | null>;
  save(record: DeviceCredentialRecord): Promise<void>;
  clear(): Promise<void>;
}

/**
 * TAN-11191：内置 server 启动前完整性预检。
 *
 * 更新/升级包下载不完整时，`resources/server/dist/server.js` 或
 * `resources/server/node_modules/zod` 等运行时依赖可能缺失，直接 spawn 只会得到
 * `Cannot find package 'zod'` 并反复崩溃。预检把这类残缺产物挡在 spawn 之前，
 * 返回可诊断的错误码与中文修复指引。
 */
export const CORE_SERVER_DEPENDENCIES = ['zod', 'fastify'] as const;

export type ServerPreflightMode = 'auto' | 'strict' | 'off';

export type ServerPreflightCode =
  | 'SERVER_ENTRY_MISSING'
  | 'SERVER_PACKAGE_JSON_MISSING'
  | 'SERVER_DEPENDENCY_MISSING';

export interface ServerPreflightSuccess {
  ok: true;
  entry: string;
  serverRoot: string;
  checkedDependencies: string[];
  /** 入口目录没有 package.json 且非 strict 时跳过依赖校验。 */
  dependencyCheckSkipped: boolean;
}

export interface ServerPreflightFailure {
  ok: false;
  code: ServerPreflightCode;
  entry: string;
  serverRoot: string;
  missingDependencies: string[];
  message: string;
}

export type ServerPreflightResult = ServerPreflightSuccess | ServerPreflightFailure;

export class ServerPreflightError extends Error {
  readonly code: ServerPreflightCode;
  readonly entry: string;
  readonly serverRoot: string;
  readonly missingDependencies: string[];

  constructor(result: ServerPreflightFailure) {
    super(result.message);
    this.name = 'ServerPreflightError';
    this.code = result.code;
    this.entry = result.entry;
    this.serverRoot = result.serverRoot;
    this.missingDependencies = [...result.missingDependencies];
  }
}

/** 从 server 根目录向上查找依赖（兼容 pnpm workspace 提升与打包后的本地 node_modules）。 */
function findDependency(serverRoot: string, name: string): string | null {
  let current = serverRoot;
  for (;;) {
    const candidate = join(current, 'node_modules', ...name.split('/'));
    if (existsSync(join(candidate, 'package.json'))) return candidate;
    const parent = dirname(current);
    if (parent === current) return null;
    current = parent;
  }
}

function failedPreflight(
  input: Pick<ServerPreflightFailure, 'code' | 'entry' | 'serverRoot' | 'message'> & {
    missingDependencies?: string[];
  },
): ServerPreflightFailure {
  return {
    ok: false,
    code: input.code,
    entry: input.entry,
    serverRoot: input.serverRoot,
    missingDependencies: input.missingDependencies ?? [],
    message: input.message,
  };
}

/**
 * 校验内置 server 产物是否完整；不 spawn 任何进程，纯文件系统检查。
 * `mode=auto` 时只在存在 package.json 的情况下检查依赖，便于自定义/测试入口。
 */
export function preflightServerBundle(
  entry: string = defaultServerEntry(),
  options: {
    mode?: ServerPreflightMode;
    requiredDependencies?: readonly string[];
  } = {},
): ServerPreflightResult {
  const mode = options.mode ?? 'auto';
  const serverRoot = dirname(dirname(entry));
  let entryIsFile = false;
  try {
    const entryStat = statSync(entry);
    entryIsFile = entryStat.isFile() && entryStat.size > 0;
  } catch {
    entryIsFile = false;
  }
  if (!entry || !entryIsFile) {
    return failedPreflight({
      code: 'SERVER_ENTRY_MISSING',
      entry,
      serverRoot,
      message: `找不到 server 入口：${entry}（内置服务文件缺失或升级包不完整；先运行 pnpm build，或重新下载完整安装包）`,
    });
  }
  if (mode === 'off') {
    return {
      ok: true,
      entry,
      serverRoot,
      checkedDependencies: [],
      dependencyCheckSkipped: true,
    };
  }

  const manifestPath = join(serverRoot, 'package.json');
  if (!existsSync(manifestPath)) {
    if (mode === 'strict') {
      return failedPreflight({
        code: 'SERVER_PACKAGE_JSON_MISSING',
        entry,
        serverRoot,
        message: `内置服务依赖清单缺失：${manifestPath}（更新或升级包不完整，请重新下载完整安装包）`,
      });
    }
    return {
      ok: true,
      entry,
      serverRoot,
      checkedDependencies: [],
      dependencyCheckSkipped: true,
    };
  }

  let manifestDependencies: string[] = [];
  try {
    const manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as {
      dependencies?: Record<string, unknown>;
    };
    const declared = manifest?.dependencies;
    if (!declared || typeof declared !== 'object' || Array.isArray(declared)) {
      throw new Error('dependencies 字段缺失');
    }
    manifestDependencies = Object.keys(declared).filter((name) => typeof name === 'string' && name.length > 0);
  } catch {
    return failedPreflight({
      code: 'SERVER_PACKAGE_JSON_MISSING',
      entry,
      serverRoot,
      message: `内置服务依赖清单损坏：${manifestPath}（更新或升级包不完整，请重新下载完整安装包）`,
    });
  }

  const required = [...new Set([
    ...(options.requiredDependencies ?? CORE_SERVER_DEPENDENCIES),
    ...manifestDependencies,
  ])];
  const missing = required.filter((name) => !findDependency(serverRoot, name));
  if (missing.length > 0) {
    return failedPreflight({
      code: 'SERVER_DEPENDENCY_MISSING',
      entry,
      serverRoot,
      missingDependencies: missing,
      message: `内置服务运行依赖不完整：缺少 ${missing.join('、')}（${serverRoot}）。这通常是更新或升级包下载不完整导致，请重新下载完整安装包。`,
    });
  }

  return {
    ok: true,
    entry,
    serverRoot,
    checkedDependencies: required,
    dependencyCheckSkipped: false,
  };
}

function recordPreflightFailure(logPath: string | undefined, failure: ServerPreflightFailure): void {
  if (!logPath) return;
  try {
    mkdirSync(dirname(logPath), { recursive: true });
    const missing = failure.missingDependencies.length
      ? ` missing=${failure.missingDependencies.join(',')}`
      : '';
    appendFileSync(
      logPath,
      `\n[desktop] ${new Date().toISOString()} server preflight failed code=${failure.code}`
        + ` root=${failure.serverRoot}${missing}\n[desktop] ${failure.message}\n`,
      'utf8',
    );
  } catch {
    // 日志不可写时仍抛出结构化错误，由桌面端展示修复指引。
  }
}

/** 取一个当前空闲的本地端口；传入 preferredPort 时优先尝试该端口，被占用则回退到随机端口。 */
export function pickPort(host = '127.0.0.1', preferredPort?: number): Promise<number> {
  const tryListen = (portToTry: number): Promise<number> =>
    new Promise((resolvePort, reject) => {
      const server = createServer();
      server.unref();
      server.once('error', reject);
      server.listen(portToTry, host, () => {
        const address = server.address();
        if (!address || typeof address === 'string') {
          server.close(() => reject(new Error('无法分配本地端口')));
          return;
        }
        const port = address.port;
        server.close((error) => (error ? reject(error) : resolvePort(port)));
      });
    });

  if (preferredPort && Number.isInteger(preferredPort) && preferredPort > 0 && preferredPort < 65536) {
    return tryListen(preferredPort).catch(() => tryListen(0));
  }
  return tryListen(0);
}

/** 会话 token：32 字节随机，hex 编码（每次启动都不同，避免本地端口被其它进程复用）。 */
export function generateToken(): string {
  return randomBytes(32).toString('hex');
}

/** 子进程环境：只注入必要变量，不继承外部 AUTH_TOKEN（避免把用户 shell 的 token 带进桌面端）。 */
export function serverEnv(input: {
  port: number;
  token: string;
  dbPath: string;
  base?: NodeJS.ProcessEnv;
}): NodeJS.ProcessEnv {
  const base = { ...(input.base ?? process.env) };
  delete base['AUTH_TOKEN'];
  return {
    ...base,
    PORT: String(input.port),
    AUTH_TOKEN: input.token,
    DAEX_DB_PATH: input.dbPath,
    // TAN-11081：桌面端升级时，server 在执行未应用的迁移前自动做一致性快照，
    // 升级失败/需要降级时可从 backups/ 恢复（见 docs/ops/TAN-11081-migration-rollback.md）。
    DAEX_MIGRATION_BACKUP: '1',
    DAEX_AUTH_API_BASE_URL:
      base['DAEX_AUTH_API_BASE_URL']?.trim() || 'https://www.daxe.online',
    DAEX_VERIFY_EMAIL_URL:
      base['DAEX_VERIFY_EMAIL_URL']?.trim() ||
      `http://127.0.0.1:${input.port}/#/verify-email`,
    // M7-1：生产 server 强制 JWT 签名密钥；桌面端未显式配置时随机生成（重启后旧会话失效）。
    DAEX_AUTH_SECRET:
      base['DAEX_AUTH_SECRET']?.trim() || randomBytes(32).toString('hex'),
    NODE_ENV: 'production',
    // TAN-11183：标记桌面运行环境，内置 server 才会自动配对/保活隧道/托管云桥。
    DAEX_DESKTOP: '1',
    // 测试可显式开启；新装桌面端不创建团队。
    DAEX_BOOTSTRAP_DEFAULT_TEAM: base['DAEX_BOOTSTRAP_DEFAULT_TEAM']?.trim() || '0',
    // 打包后 process.execPath 指向 Electron；必须让子进程以 Node 模式运行 server.js，
    // 否则会再启动一个 Electron 实例并最终超时。
    ELECTRON_RUN_AS_NODE: '1',
    // 允许局域网远程智能体接入（所有接口均有随机 AUTH_TOKEN / Worker 密钥鉴权保护）。
    HOST: base['HOST']?.trim() || '0.0.0.0',
  };
}

/** 等待 server 端口可连（TCP connect 成功即视为就绪）。 */
export async function waitForPort(
  port: number,
  timeoutMs = 15_000,
  host = '127.0.0.1',
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const ok = await new Promise<boolean>((resolveConnect) => {
      const socket = new Socket();
      socket.setTimeout(500);
      socket.once('connect', () => {
        socket.destroy();
        resolveConnect(true);
      });
      socket.once('error', () => resolveConnect(false));
      socket.once('timeout', () => {
        socket.destroy();
        resolveConnect(false);
      });
      socket.connect(port, host);
    });
    if (ok) return;
    await new Promise((resolveDelay) => setTimeout(resolveDelay, 150));
  }
  throw new Error(`server 启动超时（${timeoutMs}ms，端口 ${port}）`);
}

/** 启动内置 server；resolve 时端口已可连。 */
export async function startServer(options: ServerLaunchOptions = {}): Promise<RunningServer> {
  // 统一成绝对路径：spawn 的 cwd 是入口目录，相对路径会被二次拼接。
  const entry = resolve(options.entry ?? defaultServerEntry());
  // TAN-11191：残缺的更新产物在 spawn 前拦下，避免 `Cannot find package 'zod'` 反复崩溃。
  const preflight = preflightServerBundle(entry, { mode: options.preflight ?? 'auto' });
  if (!preflight.ok) {
    recordPreflightFailure(options.logPath, preflight);
    throw new ServerPreflightError(preflight);
  }
  const dbPath = options.dbPath ?? join(process.cwd(), 'daex.db');
  // 在实际数据库目录检查写入权限，保留已有数据库。
  const probePath = join(dirname(dbPath), `.daxe-write-check-${randomBytes(8).toString('hex')}`);
  let probeFd: number | undefined;
  try {
    mkdirSync(dirname(dbPath), { recursive: true });
    probeFd = openSync(probePath, 'wx');
  } catch (error) {
    throw new Error(`数据目录无法写入：${dirname(dbPath)}（${(error as NodeJS.ErrnoException).code ?? '未知错误'}）`, { cause: error });
  } finally {
    if (probeFd !== undefined) {
      closeSync(probeFd);
      unlinkSync(probePath);
    }
  }
  const port = await pickPort('127.0.0.1', options.preferredPort);
  const token = generateToken();
  const env = {
    ...serverEnv({ port, token, dbPath, ...(options.env ? { base: options.env } : {}) }),
    ...(options.extraEnv ?? {}),
  };
  const secrets = Object.entries(env)
    .filter(([key, value]) => /token|secret|password|api_?key|credential/i.test(key) && value && value.length >= 4)
    .map(([, value]) => value!);
  const redact = (text: string) => secrets.reduce((result, secret) => result.replaceAll(secret, '[redacted]'), text);
  let tail = '';
  let logError: string | undefined;
  if (options.logPath) {
    try {
      mkdirSync(dirname(options.logPath), { recursive: true });
      appendFileSync(options.logPath, `\n[desktop] ${new Date().toISOString()} starting server\n`, 'utf8');
    } catch (error) {
      logError = (error as NodeJS.ErrnoException).code ?? 'UNKNOWN';
    }
  }
  const record = (text: string) => {
    const safe = redact(text);
    tail = (tail + safe).slice(-8000);
    if (options.logPath && !logError) {
      try { appendFileSync(options.logPath, safe, 'utf8'); }
      catch (error) { logError = (error as NodeJS.ErrnoException).code ?? 'UNKNOWN'; }
    }
  };
  const child = spawn(options.execPath ?? process.execPath, [entry], {
    env,
    cwd: dirname(entry),
    stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
    windowsHide: true,
    detached: false,
  });
  if (options.cloudSession) attachCloudSessionBridge(child, options.cloudSession);
  if (options.deviceCredentials) {
    attachDeviceCredentialBridge(child, options.deviceCredentials);
  }
  for (const stream of [child.stdout, child.stderr]) {
    if (stream) createInterface({ input: stream }).on('line', (line) => record(`${line}\n`));
  }
  let failure: Error | undefined;
  child.once('exit', (code, signal) => {
    failure = new Error(`server 进程提前退出（code=${code}, signal=${signal}）`);
  });
  child.once('error', (error) => {
    failure = new Error(`无法启动内置服务：${error.message}`, { cause: error });
    record(`${failure.message}\n`);
  });

  try {
    // Windows 首次冷启动或更新后（含杀毒软件扫描未打包 ESM 与升级前数据库备份）可能超过 30s，
    // 默认放宽到 90s；子进程一旦异常退出仍会立即中止等待。
    const timeoutMs = options.startupTimeoutMs ?? 90_000;
    const deadline = Date.now() + timeoutMs;
    let ready = false;
    while (Date.now() < deadline) {
      if (failure) throw failure;
      try {
        const remainingMs = Math.max(200, deadline - Date.now());
        const response = await fetch(`http://127.0.0.1:${port}/ready`, {
          signal: AbortSignal.timeout(Math.min(2_000, remainingMs)),
        });
        const body = await response.json() as { ok?: boolean; ready?: boolean };
        if (response.ok && body.ok === true && body.ready === true) { ready = true; break; }
      } catch { /* 等待服务初始化，子进程退出时立即结束等待。 */ }
      await new Promise((resolveDelay) => setTimeout(resolveDelay, 150));
    }
    if (failure) throw failure;
    if (!ready) throw new Error(`server 启动超时（${timeoutMs}ms，端口 ${port}）`);
  } catch (error) {
    await stopChild(child);
    const detail = redact(error instanceof Error ? error.message : String(error));
    throw new Error([detail, options.logPath ? `日志：${options.logPath}` : '',
      logError ? `日志写入失败：${logError}` : '', tail.trim()].filter(Boolean).join('\n'), { cause: error });
  }

  return {
    child,
    port,
    token,
    baseUrl: `http://127.0.0.1:${port}`,
    stop: () => stopChild(child),
  };
}

function validCloudToken(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.length >= 8 &&
    value.length <= 8192 &&
    !/\s/.test(value)
  );
}

function normalizeCloudTokens(value: unknown): CloudSessionTokens | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  const accessToken = record['accessToken'];
  const refreshToken = record['refreshToken'];
  const rawExpiresAt = record['expiresAt'];
  if (!validCloudToken(accessToken) || !validCloudToken(refreshToken)) return null;
  if (typeof rawExpiresAt !== 'string' || !Number.isFinite(Date.parse(rawExpiresAt))) {
    return null;
  }
  return {
    accessToken,
    refreshToken,
    expiresAt: new Date(Date.parse(rawExpiresAt)).toISOString(),
    ...(typeof record['tokenType'] === 'string' && record['tokenType'].trim()
      ? { tokenType: record['tokenType'].trim().slice(0, 32) }
      : {}),
  };
}

/**
 * 内置 server → 主进程的云端凭据通道（TAN-11176）。
 *
 * 只处理 `daex:cloud-session` 请求，按 `id` 回包；错误只回错误码。
 * 通道不存在时静默跳过：server 端会得到 `SESSION_STORE_UNAVAILABLE`，不会误写明文。
 */
export function attachCloudSessionBridge(
  child: ChildProcess,
  bridge: CloudSessionBridge,
): void {
  if (typeof child.send !== 'function') return;
  const reply = (
    id: string,
    op: unknown,
    ok: boolean,
    payload: { tokens?: CloudSessionTokens; error?: string } = {},
  ): void => {
    if (!child.connected) return;
    try {
      child.send(
        {
          type: 'daex:cloud-session-result',
          id,
          ...(typeof op === 'string' ? { op } : {}),
          ok,
          ...payload,
        },
        () => undefined,
      );
    } catch {
      // 子进程已退出；丢弃回包。
    }
  };
  child.on('message', (message: unknown) => {
    if (!message || typeof message !== 'object') return;
    const request = message as {
      type?: unknown;
      id?: unknown;
      op?: unknown;
      tokens?: unknown;
    };
    if (request.type !== 'daex:cloud-session') return;
    if (typeof request.id !== 'string' || request.id.length > 128) return;
    const id = request.id;
    if (request.op === 'load') {
      void bridge.load()
        .then((tokens) => {
          const normalized = normalizeCloudTokens(tokens);
          reply(id, 'load', true, normalized ? { tokens: normalized } : {});
        })
        .catch(() => reply(id, 'load', false, { error: 'SESSION_STORE_UNAVAILABLE' }));
      return;
    }
    if (request.op === 'save') {
      const tokens = normalizeCloudTokens(request.tokens);
      if (!tokens) {
        reply(id, 'save', false, { error: 'INVALID_ARGUMENT' });
        return;
      }
      void bridge.save(tokens)
        .then(() => reply(id, 'save', true))
        .catch(() => reply(id, 'save', false, { error: 'SESSION_STORE_UNAVAILABLE' }));
      return;
    }
    if (request.op === 'clear') {
      void bridge.clear()
        .then(() => reply(id, 'clear', true))
        .catch(() => reply(id, 'clear', false, { error: 'SESSION_STORE_UNAVAILABLE' }));
      return;
    }
    reply(id, request.op, false, { error: 'INVALID_ARGUMENT' });
  });
}

function validDeviceId(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= 256 && !/\s/.test(value);
}

function validDeviceToken(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.length >= 8 &&
    value.length <= 8192 &&
    !/\s/.test(value)
  );
}

function validDeviceOrigin(value: unknown): value is string {
  if (typeof value !== 'string' || !value.trim()) return false;
  try {
    const url = new URL(value);
    return (
      (url.protocol === 'https:' || url.protocol === 'http:') &&
      !url.username &&
      !url.password
    );
  } catch {
    return false;
  }
}

function normalizeDeviceCredential(value: unknown): DeviceCredentialRecord | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  const deviceId = record['deviceId'];
  const deviceToken = record['deviceToken'];
  if (!validDeviceId(deviceId) || !validDeviceToken(deviceToken)) return null;
  const teamId = record['teamId'];
  const cloudOrigin = record['cloudOrigin'];
  if (teamId !== undefined && !validDeviceId(teamId)) return null;
  if (cloudOrigin !== undefined && !validDeviceOrigin(cloudOrigin)) return null;
  return {
    deviceId,
    deviceToken,
    ...(teamId ? { teamId } : {}),
    ...(cloudOrigin ? { cloudOrigin: cloudOrigin.replace(/\/+$/, '') } : {}),
  };
}

/**
 * TAN-11183：内置 server → 主进程的设备凭据通道。
 * 只回传 `{ deviceId, deviceToken?, teamId?, cloudOrigin? }`，错误只给错误码。
 */
export function attachDeviceCredentialBridge(
  child: ChildProcess,
  bridge: DeviceCredentialBridge,
): void {
  if (typeof child.send !== 'function') return;
  const reply = (
    id: string,
    op: unknown,
    ok: boolean,
    payload: { credential?: DeviceCredentialRecord; error?: string } = {},
  ): void => {
    if (!child.connected) return;
    try {
      child.send(
        {
          type: 'daex:device-credential-result',
          id,
          ...(typeof op === 'string' ? { op } : {}),
          ok,
          ...payload,
        },
        () => undefined,
      );
    } catch {
      // 子进程已退出。
    }
  };
  child.on('message', (message: unknown) => {
    if (!message || typeof message !== 'object') return;
    const request = message as {
      type?: unknown;
      id?: unknown;
      op?: unknown;
      credential?: unknown;
    };
    if (request.type !== 'daex:device-credential') return;
    if (typeof request.id !== 'string' || request.id.length > 128) return;
    const id = request.id;
    if (request.op === 'load') {
      void bridge.load()
        .then((credential) => {
          const normalized = normalizeDeviceCredential(credential);
          reply(id, 'load', true, normalized ? { credential: normalized } : {});
        })
        .catch(() => reply(id, 'load', false, { error: 'DEVICE_CREDENTIAL_STORE_UNAVAILABLE' }));
      return;
    }
    if (request.op === 'save') {
      const credential = normalizeDeviceCredential(request.credential);
      if (!credential) {
        reply(id, 'save', false, { error: 'INVALID_ARGUMENT' });
        return;
      }
      void bridge.save(credential)
        .then(() => reply(id, 'save', true))
        .catch(() => reply(id, 'save', false, { error: 'DEVICE_CREDENTIAL_STORE_UNAVAILABLE' }));
      return;
    }
    if (request.op === 'clear') {
      void bridge.clear()
        .then(() => reply(id, 'clear', true))
        .catch(() => reply(id, 'clear', false, { error: 'DEVICE_CREDENTIAL_STORE_UNAVAILABLE' }));
      return;
    }
    reply(id, request.op, false, { error: 'INVALID_ARGUMENT' });
  });
}

/** 优雅关闭：SIGTERM → 最多等 3s → 强杀（Windows 用 taskkill /T 保证子进程树）。 */
export async function stopChild(child: ChildProcess, graceMs = 3_000): Promise<void> {
  if (!child.pid || child.exitCode !== null || child.signalCode !== null) return;
  const exited = new Promise<void>((resolveExit) => {
    child.once('exit', () => resolveExit());
    child.once('error', () => resolveExit());
  });
  try {
    if (process.platform === 'win32') {
      child.kill('SIGTERM');
    } else {
      child.kill('SIGTERM');
    }
  } catch {
    // 已退出
  }
  const timer = new Promise<void>((resolveTimeout) => setTimeout(resolveTimeout, graceMs));
  await Promise.race([exited, timer]);
  if (child.exitCode === null && child.signalCode === null) {
    try {
      if (process.platform === 'win32' && child.pid) {
        spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], {
          windowsHide: true,
          stdio: 'ignore',
        });
      } else {
        child.kill('SIGKILL');
      }
    } catch {
      // 忽略
    }
    await Promise.race([
      exited,
      new Promise<void>((resolveTimeout) => setTimeout(resolveTimeout, 1_000)),
    ]);
  }
}

/** 默认入口：按打包布局（resources/app.asar.unpacked 与开发目录）查找。 */
export function defaultServerEntry(): string {
  const here = dirname(fileURLToPath(import.meta.url));
  const candidates = [
    join(here, '../../server/dist/server.js'),
    join(process.cwd(), 'apps/server/dist/server.js'),
    join(process.cwd(), 'server/dist/server.js'),
    join(process.resourcesPath ?? '', 'server/dist/server.js'),
  ];
  return candidates.find((candidate) => existsSync(candidate)) ?? candidates[0]!;
}
