/** 统一 API 客户端：token 注入、超时、错误规范化与有限重试。 */

import { notifyAgentRegistryWrite } from './agent-registry-events.ts';
import { fetchWithSession } from './session-fetch.ts';
import { ACCESS_TOKEN_KEY, createSharedTokenStorage, type TokenStorage } from './session-storage.ts';

export type ApiErrorCode =
  | 'NETWORK'
  | 'TIMEOUT'
  | 'ABORTED'
  | 'UNAUTHORIZED'
  | 'NOT_FOUND'
  | 'VALIDATION_ERROR'
  | 'CONFLICT'
  | 'RATE_LIMITED'
  | 'SERVER_ERROR'
  | (string & {});

export interface ApiErrorDetails {
  status: number;
  code: ApiErrorCode;
  message: string;
  retryable: boolean;
  retryAfterSec?: number;
  body?: unknown;
}

/** 所有调用失败都归一成 ApiError；页面/Query 只按 code 分支，不用解析原始响应。 */
export class ApiError extends Error {
  readonly status: number;
  readonly code: ApiErrorCode;
  readonly retryable: boolean;
  readonly retryAfterSec?: number;
  readonly body?: unknown;

  constructor(details: ApiErrorDetails) {
    super(details.message);
    this.name = 'ApiError';
    this.status = details.status;
    this.code = details.code;
    this.retryable = details.retryable;
    if (details.retryAfterSec !== undefined) this.retryAfterSec = details.retryAfterSec;
    this.body = details.body;
  }

  static from(error: unknown): ApiError {
    if (error instanceof ApiError) return error;
    if (error instanceof DOMException && error.name === 'AbortError') {
      return new ApiError({ status: 0, code: 'ABORTED', message: '请求已取消', retryable: false });
    }
    return new ApiError({
      status: 0,
      code: 'NETWORK',
      message: error instanceof Error ? error.message : '网络请求失败',
      retryable: true,
    });
  }
}

export interface ApiClientOptions {
  baseUrl?: string;
  /** 默认从 localStorage 的 daex.token 读取；返回空则不带写接口鉴权头。 */
  getToken?: () => string | null | undefined;
  /** M7 JWT：存在时附带 Authorization: Bearer（团队模式）。 */
  bearerToken?: () => string | null | undefined;
  sessionStorage?: TokenStorage | null;
  /** TAN-11008 返修③：每次请求注入的默认头（函数形式用于按事项实际归属动态取团队）。 */
  headers?: Record<string, string> | (() => Record<string, string>);
  timeoutMs?: number;
  /** 额外重试次数；默认 2（总请求次数最多 3）。 */
  retries?: number;
  /** 最终失败回调；页面把它接到全局 toast。 */
  onError?: (error: ApiError) => void;
  fetchImpl?: typeof fetch;
  now?: () => number;
}

export interface RequestOptions {
  method?: 'GET' | 'HEAD' | 'POST' | 'PATCH' | 'DELETE' | 'PUT';
  query?: Record<string, string | number | boolean | null | undefined>;
  body?: unknown;
  headers?: Record<string, string>;
  signal?: AbortSignal;
  timeoutMs?: number;
  retries?: number;
}

export interface ApiClient {
  request<T>(path: string, options?: RequestOptions): Promise<T>;
  get<T>(path: string, options?: Omit<RequestOptions, 'method' | 'body'>): Promise<T>;
  post<T>(path: string, body?: unknown, options?: Omit<RequestOptions, 'method' | 'body'>): Promise<T>;
  patch<T>(path: string, body?: unknown, options?: Omit<RequestOptions, 'method' | 'body'>): Promise<T>;
  put<T>(path: string, body?: unknown, options?: Omit<RequestOptions, 'method' | 'body'>): Promise<T>;
  delete<T>(path: string, options?: Omit<RequestOptions, 'method' | 'body'>): Promise<T>;
}

const DEFAULT_TIMEOUT_MS = 15_000;
const DEFAULT_RETRIES = 2;

/** 极简全局 toast；无 DOM 环境（Node 单测）自动跳过。 */
export function toast(message: string, kind: 'error' | 'info' = 'error', durationMs = 4_000): void {
  if (typeof document === 'undefined') return;
  const id = 'daex-toast';
  let host = document.getElementById(id);
  if (!host) {
    host = document.createElement('div');
    host.id = id;
    host.setAttribute('role', 'status');
    document.body.append(host);
  }
  const repeated = Array.from(host.children).some(
    (item) => item.getAttribute('data-kind') === kind && item.textContent === message,
  );
  if (repeated) return;
  const item = document.createElement('div');
  item.textContent = message;
  item.dataset.kind = kind;
  host.append(item);
  setTimeout(() => item.remove(), durationMs);
}

export interface ActionToastOptions {
  actionLabel: string;
  onAction: () => void;
  kind?: 'info' | 'error';
  durationMs?: number;
}

/** 带操作按钮的右下角 toast（如 WorkBuddy 一键授权提示），点击按钮或关闭即消失。 */
export function toastAction(message: string, options: ActionToastOptions): () => void {
  if (typeof document === 'undefined') return () => undefined;
  const kind = options.kind ?? 'info';
  const durationMs = options.durationMs ?? 15_000;
  const id = 'daex-toast';
  let host = document.getElementById(id);
  if (!host) {
    host = document.createElement('div');
    host.id = id;
    host.setAttribute('role', 'status');
    document.body.append(host);
  }
  const repeated = Array.from(host.children).some(
    (item) => item.getAttribute('data-kind') === kind && item.getAttribute('data-message') === message,
  );
  if (repeated) return () => undefined;

  const item = document.createElement('div');
  item.className = 'daex-toast__item daex-toast__item--action';
  item.dataset.kind = kind;
  item.dataset.message = message;

  const text = document.createElement('span');
  text.className = 'daex-toast__text';
  text.textContent = message;

  const controls = document.createElement('span');
  controls.className = 'daex-toast__controls';

  let timer: ReturnType<typeof setTimeout> | null = null;
  const dismiss = (): void => {
    if (timer !== null) {
      clearTimeout(timer);
      timer = null;
    }
    item.remove();
  };

  const actionBtn = document.createElement('button');
  actionBtn.type = 'button';
  actionBtn.className = 'daex-toast__action';
  actionBtn.dataset.testid = 'toast-action-btn';
  actionBtn.textContent = options.actionLabel;
  actionBtn.addEventListener('click', () => {
    dismiss();
    options.onAction();
  });

  const closeBtn = document.createElement('button');
  closeBtn.type = 'button';
  closeBtn.className = 'daex-toast__close';
  closeBtn.setAttribute('aria-label', '关闭提示');
  closeBtn.textContent = '×';
  closeBtn.addEventListener('click', dismiss);

  controls.append(actionBtn, closeBtn);
  item.append(text, controls);
  host.append(item);
  if (durationMs > 0) {
    timer = setTimeout(dismiss, durationMs);
  }
  return dismiss;
}

/** 浏览器默认 token 位置；测试可注入 getToken。
 *
 * 桌面端 preload 有时在 about:blank origin 写入 localStorage，导航到 http://127.0.0.1 后
 * 页面 origin 读不到；这里再读一次 preload 暴露的 window.__daexDesktop.token 兜底。
 */
/** 当前团队：登录态统一 ACL 需要 x-daex-team；认证/团队自身/视图路由由各自规则处理。 */
export function currentTeam(): string | null {
  try {
    return typeof localStorage === 'undefined' ? null : localStorage.getItem('daex.currentTeamId');
  } catch {
    return null;
  }
}

export function defaultToken(): string | null {
  try {
    const fromStorage = typeof localStorage === 'undefined' ? null : localStorage.getItem('daex.token');
    if (fromStorage) return fromStorage;
    const desktop = (globalThis as { __daexDesktop?: { token?: string } }).__daexDesktop;
    return desktop?.token?.trim() ? desktop.token.trim() : null;
  } catch {
    return null;
  }
}

/** 规范化 HTTP 响应；即使服务端返回 HTML/空 body，也不会把原始内容直接抛给 UI。 */
export async function normalizeResponseError(response: Response): Promise<ApiError> {
  const status = response.status;
  const text = await response.text().catch(() => '');
  let body: unknown = text;
  try {
    body = text ? JSON.parse(text) : undefined;
  } catch {
    // 非 JSON 响应保留 text，但 message 不直接暴露整页 HTML。
  }
  const record = body && typeof body === 'object' ? (body as Record<string, unknown>) : undefined;
  const nested = record && typeof record['error'] === 'object' ? (record['error'] as Record<string, unknown>) : undefined;
  const code =
    (nested?.['code'] as string | undefined) ??
    (status === 401
      ? 'UNAUTHORIZED'
      : status === 404
        ? 'NOT_FOUND'
        : status === 409
          ? 'CONFLICT'
          : status === 429
            ? 'RATE_LIMITED'
            : status >= 500
              ? 'SERVER_ERROR'
              : `HTTP_${status}`);
  const message =
    (nested?.['message'] as string | undefined) ??
    (typeof body === 'string' && body && !body.startsWith('<') ? body.slice(0, 300) : `HTTP ${status}`);
  const retryAfterHeader = response.headers.get('retry-after');
  const parsedRetryAfter = retryAfterHeader ? Number.parseInt(retryAfterHeader.trim(), 10) : NaN;
  const retryAfterSec =
    Number.isFinite(parsedRetryAfter) && parsedRetryAfter > 0 ? parsedRetryAfter : undefined;
  return new ApiError({
    status,
    code,
    message,
    // HTTP 429 不自动短间隔重试，避免进一步放大限流风暴；由上层按 retryAfterSec 退避。
    retryable: status >= 500,
    ...(retryAfterSec !== undefined ? { retryAfterSec } : {}),
    body,
  });
}

export function createApiClient(options: ApiClientOptions = {}): ApiClient {
  const baseUrl = (options.baseUrl ?? '').replace(/\/+$/, '');
  const getToken = options.getToken ?? defaultToken;
  const storage = options.sessionStorage === undefined ? createSharedTokenStorage() : options.sessionStorage;
  const fetchImpl = options.fetchImpl ?? fetch;
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const retries = Math.max(0, options.retries ?? DEFAULT_RETRIES);

  const request = async <T>(path: string, requestOptions: RequestOptions = {}): Promise<T> => {
    const url = buildUrl(baseUrl, path, requestOptions.query);
    const method = requestOptions.method ?? 'GET';
    // 写请求默认不重试：POST/PATCH/DELETE/PUT 重试可能重复创建/扣费。
    const defaultRetries = method === 'GET' || method === 'HEAD' ? retries : 0;
    const maxAttempts = 1 + Math.max(0, requestOptions.retries ?? defaultRetries);
    let last: ApiError | undefined;

    for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
      if (requestOptions.signal?.aborted) {
        last = new ApiError({ status: 0, code: 'ABORTED', message: '请求已取消', retryable: false });
        break;
      }
      const controller = new AbortController();
      const onAbort = () => controller.abort();
      requestOptions.signal?.addEventListener('abort', onAbort, { once: true });
      const timer = setTimeout(() => controller.abort(), requestOptions.timeoutMs ?? timeoutMs);
      try {
        const defaultHeaders =
          typeof options.headers === 'function' ? options.headers() : options.headers ?? {};
        const headers: Record<string, string> = {
          accept: 'application/json',
          ...defaultHeaders,
          ...requestOptions.headers,
        };
        const token = getToken();
        if (token) headers['x-daex-token'] = token;
        const bearer = options.bearerToken?.() ?? storage?.getItem(ACCESS_TOKEN_KEY);
        if (bearer) headers.authorization = `Bearer ${bearer}`;
        if (
          bearer &&
          !headers['x-daex-team'] &&
          !path.startsWith('/api/auth') &&
          !path.startsWith('/api/teams') &&
          !path.startsWith('/api/views')
        ) {
          const team = currentTeam();
          if (team) headers['x-daex-team'] = team;
        }
        let body: BodyInit | undefined;
        if (requestOptions.body !== undefined) {
          headers['content-type'] ??= 'application/json';
          body = JSON.stringify(requestOptions.body);
        }
        const response = await fetchWithSession(url, {
          method,
          headers,
          ...(body === undefined ? {} : { body }),
          signal: controller.signal,
        }, { fetchImpl, baseUrl, storage });
        if (!response.ok) {
          last = await normalizeResponseError(response);
          if (!last.retryable) break;
        } else {
          const text = response.status === 204 ? '' : await response.text();
          const result = (text ? JSON.parse(text) : undefined) as T;
          notifyAgentRegistryWrite(url, method);
          return result;
        }
      } catch (error) {
        const normalized = ApiError.from(error);
        last =
          controller.signal.aborted && !requestOptions.signal?.aborted
            ? new ApiError({
                status: 0,
                code: 'TIMEOUT',
                message: `请求超时（${requestOptions.timeoutMs ?? timeoutMs}ms）`,
                retryable: true,
              })
            : normalized;
        if (!last.retryable) break;
      } finally {
        clearTimeout(timer);
        requestOptions.signal?.removeEventListener('abort', onAbort);
      }
      if (attempt + 1 < maxAttempts) await delay(100 * 2 ** attempt);
    }

    const final = last ?? new ApiError({ status: 0, code: 'NETWORK', message: '请求失败', retryable: true });
    (options.onError ?? ((error) => toast(error.message)))(final);
    throw final;
  };

  return {
    request,
    get: (path, requestOptions) => request(path, { ...requestOptions, method: 'GET' }),
    post: (path, body, requestOptions) => request(path, { ...requestOptions, method: 'POST', body }),
    patch: (path, body, requestOptions) => request(path, { ...requestOptions, method: 'PATCH', body }),
    put: (path, body, requestOptions) => request(path, { ...requestOptions, method: 'PUT', body }),
    delete: (path, requestOptions) => request(path, { ...requestOptions, method: 'DELETE' }),
  };
}

function buildUrl(
  baseUrl: string,
  path: string,
  query?: Record<string, string | number | boolean | null | undefined>,
): string {
  const joined = `${baseUrl}${path.startsWith('/') ? path : `/${path}`}`;
  if (!query) return joined;
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(query)) {
    if (value !== undefined && value !== null) params.set(key, String(value));
  }
  const suffix = params.toString();
  return suffix ? `${joined}${joined.includes('?') ? '&' : '?'}${suffix}` : joined;
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
