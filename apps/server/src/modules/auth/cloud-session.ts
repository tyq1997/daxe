/**
 * 云端 JWT 会话（TAN-11176）。
 *
 * 桌面端走官网认证（`centralAuthBaseUrl`）登录后，官网返回的 `accessToken` /
 * `refreshToken` 只允许通过受保护进程通道交给 Electron 主进程，写入
 * `DesktopCredentialStore`（`__daex_auth_access__` / `__daex_auth_refresh__`），
 * 不进入浏览器 localStorage，也不写入日志。
 *
 * 这里同时提供单飞（single-flight）刷新：临期预刷新与云端 `401 TOKEN_EXPIRED`
 * 共用同一个 in-flight Promise，避免并发轮换导致旧 refreshToken 失效；refreshToken
 * 被撤销/过期后进入 `REAUTH_REQUIRED` 终态，不再重试。
 */

import { randomUUID } from 'node:crypto';
import type { FastifyInstance } from 'fastify';

export interface CloudTokens {
  accessToken: string;
  refreshToken: string;
  /** ISO-8601；由云端 `expiresIn`（默认 900 秒）换算。 */
  expiresAt: string;
  tokenType?: string;
}

export interface CloudSessionBridge {
  load(): Promise<CloudTokens | null>;
  save(tokens: CloudTokens): Promise<void>;
  clear(): Promise<void>;
}

export interface CloudSessionStatus {
  active: boolean;
  expiresAt: string | null;
  reauthRequired: boolean;
}

export type CloudSessionErrorCode =
  | 'REAUTH_REQUIRED'
  | 'REFRESH_UNAVAILABLE'
  | 'SESSION_STORE_UNAVAILABLE';

export class CloudSessionError extends Error {
  readonly code: CloudSessionErrorCode;
  readonly status: number;

  constructor(code: CloudSessionErrorCode, message: string, status: number) {
    super(message);
    this.name = 'CloudSessionError';
    this.code = code;
    this.status = status;
  }
}

declare module 'fastify' {
  interface FastifyInstance {
    /** 仅桌面官网认证模式存在；供后台同步/轮巡等模块复用同一刷新器。 */
    readonly cloudSession?: CloudTokenManager;
  }
}

const MIN_TOKEN_LENGTH = 8;
const MAX_TOKEN_LENGTH = 8192;
const DEFAULT_ACCESS_TTL_SECONDS = 900;
const DEFAULT_REFRESH_SKEW_MS = 60_000;
const DEFAULT_REQUEST_TIMEOUT_MS = 10_000;
const DEFAULT_BRIDGE_TIMEOUT_MS = 5_000;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** JWT/不透明 token 只接受不含空白的可见字符串，避免把错误文本当凭据保存。 */
export function isValidCloudToken(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.length >= MIN_TOKEN_LENGTH &&
    value.length <= MAX_TOKEN_LENGTH &&
    !/\s/.test(value)
  );
}

function isoOrNull(value: unknown): string | null {
  if (typeof value !== 'string' || !value.trim()) return null;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? new Date(parsed).toISOString() : null;
}

/** 从 JWT 的 exp 推导过期时间；解析失败返回 null（不抛错、不回显 token）。 */
export function jwtExpiresAt(token: string): string | null {
  const part = token.split('.')[1];
  if (!part) return null;
  try {
    const payload = JSON.parse(Buffer.from(part, 'base64url').toString('utf8')) as {
      exp?: unknown;
    };
    const seconds = Number(payload.exp);
    return Number.isFinite(seconds) && seconds > 0
      ? new Date(seconds * 1000).toISOString()
      : null;
  } catch {
    return null;
  }
}

export function normalizeCloudTokens(value: unknown): CloudTokens | null {
  if (!isRecord(value)) return null;
  const accessToken = value['accessToken'];
  const refreshToken = value['refreshToken'];
  if (!isValidCloudToken(accessToken) || !isValidCloudToken(refreshToken)) return null;
  const expiresAt =
    isoOrNull(value['expiresAt']) ?? jwtExpiresAt(accessToken) ?? null;
  if (!expiresAt) return null;
  const tokenType = typeof value['tokenType'] === 'string' && value['tokenType'].trim()
    ? value['tokenType'].trim().slice(0, 32)
    : 'Bearer';
  return { accessToken, refreshToken, expiresAt, tokenType };
}

function cloneTokens(tokens: CloudTokens): CloudTokens {
  return { ...tokens };
}

function reauthRequired(): CloudSessionError {
  return new CloudSessionError(
    'REAUTH_REQUIRED',
    '云端登录已失效，请重新登录',
    401,
  );
}

function storeUnavailable(): CloudSessionError {
  return new CloudSessionError(
    'SESSION_STORE_UNAVAILABLE',
    '无法访问桌面安全存储，云端会话未保存',
    503,
  );
}

/** 测试与无 Electron 父进程时使用的内存实现；不落盘。 */
export class MemoryCloudSessionBridge implements CloudSessionBridge {
  tokens: CloudTokens | null = null;
  saves = 0;
  clears = 0;

  async load(): Promise<CloudTokens | null> {
    return this.tokens ? cloneTokens(this.tokens) : null;
  }

  async save(tokens: CloudTokens): Promise<void> {
    const normalized = normalizeCloudTokens(tokens);
    if (!normalized) throw storeUnavailable();
    this.tokens = normalized;
    this.saves += 1;
  }

  async clear(): Promise<void> {
    this.tokens = null;
    this.clears += 1;
  }
}

interface PendingRequest {
  op: 'load' | 'save' | 'clear';
  resolve(value: CloudTokens | null): void;
  reject(error: Error): void;
  timer: ReturnType<typeof setTimeout>;
}

/**
 * 内置 server → Electron 主进程的受保护通道。
 *
 * 只传 `{ id, op, tokens }`；响应只含凭据或错误码。任何日志/异常都不拼接 token。
 */
export class ProcessCloudSessionBridge implements CloudSessionBridge {
  private readonly pending = new Map<string, PendingRequest>();
  private listening = false;
  private readonly timeoutMs: number;

  constructor(timeoutMs = DEFAULT_BRIDGE_TIMEOUT_MS) {
    this.timeoutMs = Math.max(1_000, timeoutMs);
  }

  load(): Promise<CloudTokens | null> {
    return this.request('load');
  }

  async save(tokens: CloudTokens): Promise<void> {
    const normalized = normalizeCloudTokens(tokens);
    if (!normalized) throw storeUnavailable();
    await this.request('save', normalized);
  }

  async clear(): Promise<void> {
    await this.request('clear');
  }

  private ensureListening(): void {
    if (this.listening) return;
    if (typeof process.send !== 'function' || typeof process.on !== 'function') {
      throw storeUnavailable();
    }
    process.on('message', this.onMessage);
    this.listening = true;
  }

  private readonly onMessage = (message: unknown): void => {
    if (!isRecord(message) || message['type'] !== 'daex:cloud-session-result') return;
    const id = message['id'];
    if (typeof id !== 'string') return;
    const pending = this.pending.get(id);
    if (!pending) return;
    this.pending.delete(id);
    clearTimeout(pending.timer);
    if (message['ok'] !== true) {
      pending.reject(storeUnavailable());
      return;
    }
    if (pending.op === 'load') {
      const tokens = normalizeCloudTokens(message['tokens']);
      pending.resolve(tokens);
      return;
    }
    pending.resolve(null);
  };

  private request(op: 'load' | 'save' | 'clear', tokens?: CloudTokens): Promise<CloudTokens | null> {
    this.ensureListening();
    if (typeof process.send !== 'function' || process.connected === false) {
      return Promise.reject(storeUnavailable());
    }
    const id = randomUUID();
    return new Promise<CloudTokens | null>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(storeUnavailable());
      }, this.timeoutMs);
      timer.unref?.();
      this.pending.set(id, { op, resolve, reject, timer });
      try {
        process.send!(
          {
            type: 'daex:cloud-session',
            id,
            op,
            ...(tokens ? { tokens } : {}),
          },
          (error) => {
            if (!error) return;
            const pending = this.pending.get(id);
            if (!pending) return;
            this.pending.delete(id);
            clearTimeout(pending.timer);
            pending.reject(storeUnavailable());
          },
        );
      } catch {
        const pending = this.pending.get(id);
        if (pending) {
          this.pending.delete(id);
          clearTimeout(pending.timer);
        }
        reject(storeUnavailable());
      }
    });
  }
}

/** 桌面子进程用进程通道；独立 server（非 Electron）退化为内存，避免误用调用方进程。 */
export function defaultCloudSessionBridge(): CloudSessionBridge {
  return typeof process.send === 'function' && process.connected !== false
    ? new ProcessCloudSessionBridge()
    : new MemoryCloudSessionBridge();
}

export interface CloudTokenManagerOptions {
  centralBase: string;
  bridge?: CloudSessionBridge;
  fetchImpl?: typeof fetch;
  now?: () => number;
  /** 到期前多久开始预刷新，默认 60 秒；云端 access token 有效期 900 秒。 */
  refreshSkewMs?: number;
  requestTimeoutMs?: number;
  /** 只接收脱敏事件名与过期时间，绝不接收 token。 */
  logger?: (event: string, fields?: Record<string, string | number | boolean | null>) => void;
}

interface ParsedCentralTokens {
  tokens: CloudTokens;
}

/**
 * 单飞云端 token 管理器。
 *
 * - 临期（默认提前 60 秒）自动刷新；
 * - 收到云端 `401 TOKEN_EXPIRED` 时刷新并只重放一次；
 * - 刷新失败为 401/403/400 时清空安全存储并进入 `REAUTH_REQUIRED`，不再发请求；
 * - 网络/5xx 返回 `REFRESH_UNAVAILABLE`，保留 refreshToken 供下次重试。
 */
export class CloudTokenManager {
  private readonly centralBase: string;
  private readonly bridge: CloudSessionBridge;
  private readonly fetchImpl: typeof fetch;
  private readonly now: () => number;
  private readonly refreshSkewMs: number;
  private readonly requestTimeoutMs: number;
  private readonly logger?: CloudTokenManagerOptions['logger'];
  private tokens: CloudTokens | null | undefined;
  private loading: Promise<CloudTokens | null> | null = null;
  private refreshing: Promise<CloudTokens> | null = null;
  private reauth = false;
  private readonly listeners = new Set<(event: 'saved' | 'cleared') => void>();

  /** 订阅云端会话写入/清空事件（用于后台同步与自动入云在重新登录后立即恢复）。 */
  subscribe(listener: (event: 'saved' | 'cleared') => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  private notify(event: 'saved' | 'cleared'): void {
    for (const listener of this.listeners) {
      try {
        listener(event);
      } catch {
        // 监听器异常不影响登录/退出主路径。
      }
    }
  }

  constructor(options: CloudTokenManagerOptions) {
    this.centralBase = options.centralBase.trim().replace(/\/+$/, '');
    if (!this.centralBase) throw new Error('缺少云端认证服务地址');
    this.bridge = options.bridge ?? defaultCloudSessionBridge();
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.now = options.now ?? (() => Date.now());
    this.refreshSkewMs = Math.max(0, options.refreshSkewMs ?? DEFAULT_REFRESH_SKEW_MS);
    this.requestTimeoutMs = Math.max(1_000, options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS);
    this.logger = options.logger;
  }

  /** 本地登录/注册拿到官网 tokens 后写入；没有完整双令牌时返回 false（不报错）。 */
  async saveFromCentral(raw: unknown): Promise<boolean> {
    const parsed = this.parseCentralTokens(raw);
    if (!parsed) return false;
    try {
      await this.bridge.save(parsed.tokens);
    } catch (error) {
      if (error instanceof CloudSessionError) throw error;
      throw storeUnavailable();
    }
    this.tokens = cloneTokens(parsed.tokens);
    this.reauth = false;
    this.logger?.('cloud-session.saved', { expiresAt: parsed.tokens.expiresAt });
    this.notify('saved');
    return true;
  }

  /** 只读状态：不返回任何 token。 */
  async status(): Promise<CloudSessionStatus> {
    if (!this.reauth) {
      try {
        await this.load();
      } catch {
        return { active: false, expiresAt: null, reauthRequired: false };
      }
    }
    const active = Boolean(this.tokens?.accessToken && this.tokens.refreshToken);
    return {
      active,
      expiresAt: active ? this.tokens?.expiresAt ?? null : null,
      reauthRequired: this.reauth,
    };
  }

  /** 供后台同步使用：拿到可用的云端 access token，必要时先刷新。 */
  async getAccessToken(): Promise<string> {
    const current = await this.load();
    if (!current) throw reauthRequired();
    if (this.needsRefresh(current)) {
      const refreshed = await this.refresh();
      return refreshed.accessToken;
    }
    return current.accessToken;
  }

  /** 手动强制刷新（受保护通道/诊断用）；并发调用共享同一个请求。 */
  async refreshNow(): Promise<CloudSessionStatus> {
    if (this.reauth) throw reauthRequired();
    await this.refresh();
    return this.status();
  }

  /**
   * 带云端 Bearer 的请求：401 TOKEN_EXPIRED 时串行刷新并只重放一次。
   * 其他 401 原样返回，避免把权限/参数错误误判成会话过期。
   */
  async requestWithAuth(pathOrUrl: string, init: RequestInit = {}): Promise<Response> {
    const url = /^https?:\/\//i.test(pathOrUrl)
      ? pathOrUrl
      : `${this.centralBase}${pathOrUrl.startsWith('/') ? '' : '/'}${pathOrUrl}`;
    const access = await this.getAccessToken();
    const response = await this.fetchImpl(url, this.withBearer(init, access));
    if (response.status !== 401) return response;
    // 用 clone 读取错误码，非 TOKEN_EXPIRED 时把原响应完整交给调用方。
    const body = await response.clone().json().catch(() => null);
    if (!isRecord(body) || !isRecord(body['error']) ||
        body['error']['code'] !== 'TOKEN_EXPIRED') {
      return response;
    }
    void response.body?.cancel().catch(() => undefined);
    const rotated = await this.refreshFor(access);
    return this.fetchImpl(url, this.withBearer(init, rotated.accessToken));
  }

  /** 显式退出：清空本地安全存储，并尽力吊销云端会话（失败也不阻塞退出）。 */
  async logout(): Promise<void> {
    const current = this.tokens ?? (await this.load().catch(() => null));
    const refreshToken = current?.refreshToken;
    this.tokens = null;
    this.reauth = false;
    await this.bridge.clear().catch(() => undefined);
    this.notify('cleared');
    if (!refreshToken) return;
    // 退出不能被官网网络拖住：本地凭据已清空，云端吊销尽力而为。
    void this.fetchImpl(`${this.centralBase}/api/auth/logout`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ refreshToken }),
        signal: AbortSignal.timeout(this.requestTimeoutMs),
      }).catch(() => undefined);
    this.logger?.('cloud-session.cleared');
  }

  private async load(): Promise<CloudTokens | null> {
    if (this.reauth) throw reauthRequired();
    if (this.tokens !== undefined) return this.tokens;
    if (!this.loading) {
      this.loading = (async () => {
        let loaded: CloudTokens | null;
        try {
          loaded = normalizeCloudTokens(await this.bridge.load());
        } catch (error) {
          if (error instanceof CloudSessionError) throw error;
          throw storeUnavailable();
        }
        if (!loaded) {
          this.tokens = null;
          return null;
        }
        this.tokens = loaded;
        return loaded;
      })().finally(() => {
        this.loading = null;
      });
    }
    return this.loading;
  }

  private needsRefresh(tokens: CloudTokens): boolean {
    const expires = Date.parse(tokens.expiresAt);
    if (!Number.isFinite(expires)) return true;
    return expires - this.now() <= this.refreshSkewMs;
  }

  private refresh(): Promise<CloudTokens> {
    if (this.refreshing) return this.refreshing;
    const run = (async (): Promise<CloudTokens> => {
      const current = await this.load();
      if (!current) throw reauthRequired();
      return this.performRefresh(current);
    })();
    const tracked = run.finally(() => {
      if (this.refreshing === tracked) this.refreshing = null;
    });
    this.refreshing = tracked;
    return tracked;
  }

  /** 401 时如果别的请求已经轮换过 token，直接复用，不重复刷新。 */
  private async refreshFor(usedAccessToken: string): Promise<CloudTokens> {
    const current = await this.load();
    if (!current) throw reauthRequired();
    if (current.accessToken !== usedAccessToken) return current;
    return this.refresh();
  }

  private async performRefresh(current: CloudTokens): Promise<CloudTokens> {
    let response: Response;
    try {
      response = await this.fetchImpl(`${this.centralBase}/api/auth/refresh`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ refreshToken: current.refreshToken }),
        signal: AbortSignal.timeout(this.requestTimeoutMs),
      });
    } catch {
      throw new CloudSessionError(
        'REFRESH_UNAVAILABLE',
        '暂时无法连接云端认证服务，请稍后重试',
        503,
      );
    }
    const body = await response.json().catch(() => null);
    if (!response.ok) {
      if ([400, 401, 403].includes(response.status)) {
        await this.failReauth();
      }
      throw new CloudSessionError(
        'REFRESH_UNAVAILABLE',
        '云端会话暂时无法续期，请稍后重试',
        503,
      );
    }
    const parsed = this.parseCentralTokens(body);
    if (!parsed) {
      throw new CloudSessionError(
        'REFRESH_UNAVAILABLE',
        '云端认证服务返回的续期凭据无效',
        503,
      );
    }
    try {
      await this.bridge.save(parsed.tokens);
    } catch (error) {
      // 新 refreshToken 已经轮换；内存先保留，避免本次会话立刻失效。
      this.tokens = cloneTokens(parsed.tokens);
      if (error instanceof CloudSessionError) throw error;
      throw storeUnavailable();
    }
    this.tokens = cloneTokens(parsed.tokens);
    this.reauth = false;
    this.logger?.('cloud-session.refreshed', { expiresAt: parsed.tokens.expiresAt });
    return this.tokens;
  }

  private async failReauth(): Promise<never> {
    this.tokens = null;
    this.reauth = true;
    await this.bridge.clear().catch(() => undefined);
    const error = reauthRequired();
    this.logger?.('cloud-session.reauth-required');
    throw error;
  }

  private parseCentralTokens(raw: unknown): ParsedCentralTokens | null {
    if (!isRecord(raw)) return null;
    const nested = isRecord(raw['tokens']) ? raw['tokens'] : raw;
    const accessToken = nested['accessToken'];
    const refreshToken = nested['refreshToken'];
    if (!isValidCloudToken(accessToken) || !isValidCloudToken(refreshToken)) return null;
    const rawTtl = Number(nested['expiresIn'] ?? nested['expires_in']);
    const ttlSeconds =
      Number.isFinite(rawTtl) && rawTtl > 0 && rawTtl <= 7 * 24 * 3600
        ? rawTtl
        : DEFAULT_ACCESS_TTL_SECONDS;
    const expiresAt = new Date(this.now() + ttlSeconds * 1000).toISOString();
    const tokenType = typeof nested['tokenType'] === 'string' && nested['tokenType'].trim()
      ? nested['tokenType'].trim().slice(0, 32)
      : 'Bearer';
    return {
      tokens: { accessToken, refreshToken, expiresAt, tokenType },
    };
  }

  private withBearer(init: RequestInit, token: string): RequestInit {
    const headers = new Headers(init.headers);
    headers.set('authorization', `Bearer ${token}`);
    return { ...init, headers };
  }
}

/** 供 routes/app 取用：统一从 app 装饰器读取，后台模块无需重复构造刷新器。 */
export function cloudSessionOf(app: FastifyInstance): CloudTokenManager | undefined {
  return app.cloudSession;
}
