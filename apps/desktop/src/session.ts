/**
 * 桌面端本机会话注入：把主进程给的 baseUrl/token 写进页面 origin 的 localStorage。
 *
 * web 的 `lib/api.ts` 默认从 `localStorage['daex.token']` 取写接口 token，因此
 * preload 在页面脚本前写入即可让 `/api/*` 写请求通过鉴权；同源托管后 baseUrl 也可用。
 *
 * 云端 JWT 不在这里：它只存 `DesktopCredentialStore`，由内置 server 经受保护进程通道
 * 读取（TAN-11176）。
 */

export interface DesktopSession {
  baseUrl: string;
  token: string;
  accessToken?: string;
  refreshToken?: string;
}

export interface SessionStorageLike {
  setItem(key: string, value: string): void;
}

export const TOKEN_STORAGE_KEY = 'daex.token';
export const BASE_URL_STORAGE_KEY = 'daex.desktop.baseUrl';
export const ACCESS_TOKEN_STORAGE_KEY = 'daex.accessToken';
export const REFRESH_TOKEN_STORAGE_KEY = 'daex.refreshToken';

/** 写入 localStorage；非法/空值不写入（避免把 "undefined" 当 token）。 */
export function applyDesktopSession(storage: SessionStorageLike, session: DesktopSession): void {
  if (typeof session.token === 'string' && session.token.trim().length > 0) {
    storage.setItem(TOKEN_STORAGE_KEY, session.token);
  }
  if (typeof session.baseUrl === 'string' && /^https?:\/\//.test(session.baseUrl)) {
    storage.setItem(BASE_URL_STORAGE_KEY, session.baseUrl);
  }
  if (typeof session.accessToken === 'string' && session.accessToken.trim().length > 0) {
    storage.setItem(ACCESS_TOKEN_STORAGE_KEY, session.accessToken);
  }
  if (typeof session.refreshToken === 'string' && session.refreshToken.trim().length > 0) {
    storage.setItem(REFRESH_TOKEN_STORAGE_KEY, session.refreshToken);
  }
}
