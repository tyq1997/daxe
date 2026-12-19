/**
 * 前端会话客户端（TAN-9889 返工①）：M7-1 access token 存储、Authorization 注入、401 自动刷新。
 *
 * 团队接口只认 `Authorization: Bearer <access token>`，因此页面不能再只靠静态 `x-daex-token`。
 */
import { createApiClient, type ApiClient, type ApiClientOptions } from '../../lib/api.ts';

import { fetchWithSession, waitForSessionRenewal } from '../../lib/session-fetch.ts';
import {
  ACCESS_TOKEN_KEY, createSharedTokenStorage, loadTokens, saveTokens, clearTokens,
  type Tokens, type TokenStorage,
} from '../../lib/session-storage.ts';

export * from '../../lib/session-storage.ts';

export interface SessionClientOptions {
  storage: TokenStorage | null;
  /** 默认 fetch；测试可注入（真实 HTTP 测试传 undici/global fetch）。 */
  fetchImpl?: typeof fetch;
  /** 基础地址（默认同源）。 */
  baseUrl?: string;
  /** 额外请求头（如 x-daex-token 的静态门禁）。 */
  headers?: Record<string, string>;
  /** token 变化（登录/刷新/失效）回调。 */
  onChange?: (tokens: Tokens | null) => void;
}

export interface SessionClient {
  get<T>(path: string): Promise<T>;
  post<T>(path: string, body?: unknown): Promise<T>;
  patch<T>(path: string, body?: unknown): Promise<T>;
  /** TAN-11005：PUT 用于整体替换语义的写入（如设置团队父团队）。 */
  put<T>(path: string, body?: unknown): Promise<T>;
  del(path: string): Promise<void>;
  /** 登录并保存 token。 */
  login(email: string, password: string): Promise<void>;
  /** 注册后等待邮箱验证，不创建登录会话。 */
  register(email: string, name: string, password: string): Promise<void>;
  requestEmailVerification(email: string): Promise<void>;
  verifyEmail(email: string, code: string): Promise<void>;
  /** 退出登录：吊销 refresh 并清空本地 token。 */
  logout(): Promise<void>;
  /** 启动时恢复会话：验证 access（必要时刷新），返回是否仍登录。 */
  restore(): Promise<boolean>;
  hasSession(): boolean;
}

export class SessionError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.name = 'SessionError';
    this.status = status;
  }
}

async function readError(response: Response): Promise<string> {
  try {
    const body = (await response.json()) as { error?: { message?: string } };
    return body.error?.message ?? `HTTP ${response.status}`;
  } catch {
    return `HTTP ${response.status}`;
  }
}

export function createSessionClient(options: SessionClientOptions): SessionClient {
  const memory = new Map<string, string>();
  const storage = options.storage ?? {
    getItem: (key: string) => memory.get(key) ?? null,
    setItem: (key: string, value: string) => { memory.set(key, value); },
    removeItem: (key: string) => { memory.delete(key); },
  };
  const fetchImpl = options.fetchImpl ?? globalThis.fetch;
  const base = (options.baseUrl ?? '').replace(/\/+$/, '');

  const update = (next: Tokens | null): void => {
    if (next) saveTokens(storage, next);
    else clearTokens(storage);
    options.onChange?.(next);
  };

  const request = async (method: string, path: string, body?: unknown): Promise<unknown> => {
    const response = await fetchWithSession(`${base}${path}`, {
      method,
      headers: {
        accept: 'application/json',
        ...(body === undefined ? {} : { 'content-type': 'application/json' }),
        ...options.headers,
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    }, { storage, fetchImpl, baseUrl: base });
    if (!response.ok) throw new SessionError(response.status, await readError(response));
    if (response.status === 204) return undefined;
    return (await response.json()) as unknown;
  };

  return {
    get: <T>(path: string) => request('GET', path) as Promise<T>,
    post: <T>(path: string, body?: unknown) => request('POST', path, body) as Promise<T>,
    patch: <T>(path: string, body?: unknown) => request('PATCH', path, body) as Promise<T>,
    put: <T>(path: string, body?: unknown) => request('PUT', path, body) as Promise<T>,
    del: async (path) => {
      await request('DELETE', path);
    },
    async login(email, password) {
      const res = await fetchImpl(`${base}/api/auth/login`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...(options.headers ?? {}) },
        body: JSON.stringify({ email, password }),
      });
      if (!res.ok) throw new SessionError(res.status, await readError(res));
      const body = (await res.json()) as { tokens?: Tokens };
      if (!body.tokens) throw new SessionError(500, '登录响应缺少 tokens');
      update(body.tokens);
    },
    async register(email, name, password) {
      const res = await fetchImpl(`${base}/api/auth/register`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...(options.headers ?? {}) },
        body: JSON.stringify({ email, name, password }),
      });
      if (!res.ok) throw new SessionError(res.status, await readError(res));
      await res.json();
    },
    async requestEmailVerification(email) {
      const res = await fetchImpl(`${base}/api/auth/email/request-verification`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...(options.headers ?? {}) },
        body: JSON.stringify({ email }),
      });
      if (!res.ok) throw new SessionError(res.status, await readError(res));
    },
    async verifyEmail(email, code) {
      const res = await fetchImpl(`${base}/api/auth/email/verify`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...(options.headers ?? {}) },
        body: JSON.stringify({ email, code }),
      });
      if (!res.ok) throw new SessionError(res.status, await readError(res));
    },
    async logout() {
      await waitForSessionRenewal(base, storage);
      const current = loadTokens(storage);
      update(null);
      if (current) {
        try {
          await fetchImpl(`${base}/api/auth/logout`, {
            method: 'POST',
            headers: { 'content-type': 'application/json', ...(options.headers ?? {}) },
            body: JSON.stringify({ refreshToken: current.refreshToken }),
          });
        } catch {
          /* 网络失败也要清本地会话 */
        }
      }
    },
    async restore() {
      if (!loadTokens(storage)) return false;
      try {
        await request('GET', '/api/auth/me');
        return true;
      } catch {
        return false;
      }
    },
    hasSession: () => Boolean(loadTokens(storage)),
  };
}

/**
 * TAN-11008 返修③：详情抽屉等页面共用的认证 API 客户端。
 *
 * `createApiClient()` 默认只带静态 `x-daex-token`，登录会话下会被 ACL 当成匿名本地
 * 请求。这里复用共享 token 存储的 access token 注入 Bearer，并按「事项实际归属
 * 团队」动态写 `x-daex-team`（不是当前选中的团队），保证搜索、子事项与关系写入
 * 都走真实的登录会话。
 */
export function createSessionApiClient(
  teamId?: string | null | (() => string | null | undefined),
  options: Pick<ApiClientOptions, 'fetchImpl' | 'onError' | 'baseUrl' | 'retries' | 'timeoutMs'> = {},
): ApiClient {
  const storage = createSharedTokenStorage();
  return createApiClient({
    ...options,
    bearerToken: () => storage.getItem(ACCESS_TOKEN_KEY),
    headers: (): Record<string, string> => {
      // TAN-11008 返修④：与 TAN-11011 的 labelTeamHeaders 一致——
      // 只有登录会话（JWT）才带团队头；桌面本地模式只带静态 token，避免
      // 「有团队头但无 JWT」被 ACL fail-closed 判为 401。
      if (!storage.getItem(ACCESS_TOKEN_KEY)) return {};
      const value = typeof teamId === 'function' ? teamId() : teamId;
      const team = value?.trim();
      return team ? { 'x-daex-team': team } : {};
    },
  });
}
