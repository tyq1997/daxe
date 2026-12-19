import {
  ACCESS_TOKEN_KEY, AUTH_EXPIRED_EVENT, REFRESH_TOKEN_KEY, clearTokens, createSharedTokenStorage,
  notifyAuthChanged, saveTokens,
  type TokenStorage, type Tokens,
} from './session-storage.ts';

interface SessionFetchOptions {
  fetchImpl?: typeof fetch;
  baseUrl?: string;
  storage?: TokenStorage | null;
}

/** Refresh tokens rotate on use. All clients in this window share the same pending renewal. */
const renewing = new Map<string, Promise<string | null>>();
/** 900 秒 access token 在到期前 60 秒预刷新，避免请求刚好撞上过期。 */
const RENEWAL_SKEW_MS = 60_000;

function tokenClaims(token: string): { sid?: string; exp?: number } {
  try {
    const payload = token.split('.')[1];
    return payload ? JSON.parse(atob(payload.replaceAll('-', '+').replaceAll('_', '/'))) ?? {} : {};
  } catch {
    return {};
  }
}

function sameSession(left: string, right: string): boolean {
  const sid = tokenClaims(left).sid;
  return left === right || Boolean(sid && sid === tokenClaims(right).sid);
}

function renewalRequired(token: string): boolean {
  const { exp } = tokenClaims(token);
  return typeof exp === 'number' && exp * 1000 - Date.now() <= RENEWAL_SKEW_MS;
}

function expiredResponse(): Response {
  return Response.json(
    { error: { code: 'REAUTH_REQUIRED', message: '登录已失效，请重新登录' } },
    { status: 401 },
  );
}

function isLocalApi(url: string): boolean {
  const location = globalThis.location;
  const target = new URL(url, location?.href ?? 'http://localhost');
  return (!location || location.origin === target.origin) && target.pathname.startsWith('/api/');
}

function renew(
  access: string,
  storage: TokenStorage,
  baseUrl: string,
  fetchImpl: typeof fetch,
  staticToken: string | null,
): Promise<string | null> {
  const key = new URL(baseUrl || '/', globalThis.location?.href ?? 'http://localhost').origin + '\0' + access;
  const running = renewing.get(key);
  if (running) return running;
  const run = async (): Promise<string | null> => {
    const current = storage.getItem(ACCESS_TOKEN_KEY);
    if (!current || !sameSession(access, current)) return null;
    if (current !== access) return current;
    const oldRefresh = storage.getItem(REFRESH_TOKEN_KEY);
    if (!oldRefresh) {
      clearTokens(storage);
      notifyAuthChanged(AUTH_EXPIRED_EVENT);
      return null;
    }
    let response: Response;
    const postRefresh = () => fetchImpl(baseUrl + '/api/auth/refresh', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        ...(staticToken ? { 'x-daex-token': staticToken } : {}),
      },
      body: JSON.stringify({ refreshToken: oldRefresh }),
      signal: AbortSignal.timeout(10_000),
    });
    try {
      response = await postRefresh();
    } catch {
      // 本地服务重启瞬间可能出现短暂连接中断，等待 600ms 重试一次
      try {
        await new Promise((resolve) => setTimeout(resolve, 600));
        response = await postRefresh();
      } catch {
        throw new TypeError('暂时无法续期，本地服务可能正在重启或网络异常，请稍后重试');
      }
    }

    const body = response.ok ? await response.json().catch(() => null) as { tokens?: Tokens } | null : null;
    if (storage.getItem(REFRESH_TOKEN_KEY) !== oldRefresh) {
      const replacement = storage.getItem(ACCESS_TOKEN_KEY);
      return replacement && sameSession(access, replacement) ? replacement : null;
    }
    if ([400, 401, 403].includes(response.status)) {
      clearTokens(storage);
      notifyAuthChanged(AUTH_EXPIRED_EVENT);
      return null;
    }
    if (!response.ok) throw new TypeError('登录服务暂时无法续期，请稍后重试');
    const next = body?.tokens;
    if (typeof next?.accessToken !== 'string' || !next.accessToken ||
        typeof next.refreshToken !== 'string' || !next.refreshToken) {
      throw new TypeError('登录服务未返回续期凭据，请稍后重试');
    }
    saveTokens(storage, next, false);
    return next.accessToken;
  };
  // 同源多个标签页共用持久会话时，也只允许一个请求轮换 refresh token。
  const lock = globalThis.navigator?.locks;
  const promise = (lock ? Promise.resolve(lock.request('daxe-session-refresh', run)) : run())
    .finally(() => renewing.delete(key));
  renewing.set(key, promise);
  return promise;
}

/** Logout must revoke the latest token if a request already started rotating it. */
export async function waitForSessionRenewal(baseUrl: string, storage: TokenStorage): Promise<void> {
  const access = storage.getItem(ACCESS_TOKEN_KEY);
  if (!access) return;
  const origin = new URL(baseUrl || '/', globalThis.location?.href ?? 'http://localhost').origin;
  await renewing.get(origin + '\0' + access)?.catch(() => null);
}

/**
 * Attach/renew only this application's session. An explicit bearer for another credential
 * or an external URL keeps its original authentication.
 */
export async function fetchWithSession(
  url: string,
  init: RequestInit = {},
  options: SessionFetchOptions = {},
): Promise<Response> {
  const fetchImpl = options.fetchImpl ?? globalThis.fetch;
  const storage = options.storage === undefined ? createSharedTokenStorage() : options.storage;
  if (!storage || !isLocalApi(url)) return fetchImpl(url, init);

  const headers = Object.fromEntries(new Headers(init.headers));
  const authPath = new URL(url, globalThis.location?.href ?? 'http://localhost').pathname;
  const canRenew = !authPath.startsWith('/api/auth/') ||
    /^\/api\/auth\/(me|sessions|onboarding)(\/|$)/.test(authPath);
  const access = storage.getItem(ACCESS_TOKEN_KEY);
  if (!canRenew || !access || (headers.authorization && headers.authorization !== 'Bearer ' + access)) {
    return fetchImpl(url, init);
  }

  const send = (token: string) => fetchImpl(url, {
    ...init,
    headers: { ...headers, authorization: 'Bearer ' + token },
  });
  const refresh = async () => {
    init.signal?.throwIfAborted();
    const base = (options.baseUrl ?? '').replace(/\/+$/, '');
    const next = await renew(access, storage, base, fetchImpl, headers['x-daex-token'] ?? null);
    init.signal?.throwIfAborted();
    return next && storage.getItem(ACCESS_TOKEN_KEY) === next ? send(next) : expiredResponse();
  };

  init.signal?.throwIfAborted();
  // Check before sending so requests that parse their input before authentication behave the same.
  if (renewalRequired(access)) return refresh();
  const response = await send(access);
  if (response.status !== 401) return response;
  void response.body?.cancel().catch(() => undefined);
  return refresh();
}
