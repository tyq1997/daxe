export const ACCESS_TOKEN_KEY = 'daex.accessToken';
export const REFRESH_TOKEN_KEY = 'daex.refreshToken';
export const REMEMBER_SESSION_KEY = 'daex.rememberSession';
/** 同一标签页登录/退出时通知按身份缓存的页面立即换上下文。 */
export const AUTH_CHANGED_EVENT = 'daex:auth-changed';
export const AUTH_EXPIRED_EVENT = 'daex:auth-expired';

export interface TokenStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem?(key: string): void;
}

export interface Tokens {
  accessToken: string;
  refreshToken: string;
}

export function notifyAuthChanged(event = AUTH_CHANGED_EVENT): void {
  try {
    const target = globalThis as {
      dispatchEvent?: (event: unknown) => boolean;
      Event?: new (type: string) => unknown;
    };
    if (target.dispatchEvent && target.Event) {
      target.dispatchEvent(new target.Event(event));
    }
  } catch {
    // 非浏览器环境忽略
  }
}

export function loadTokens(storage: TokenStorage | null): Tokens | null {
  if (!storage) return null;
  try {
    const accessToken = storage.getItem(ACCESS_TOKEN_KEY);
    const refreshToken = storage.getItem(REFRESH_TOKEN_KEY);
    if (!accessToken || !refreshToken) return null;
    return { accessToken, refreshToken };
  } catch {
    return null;
  }
}

export function saveTokens(storage: TokenStorage | null, tokens: Tokens, notify = true): void {
  if (!storage) return;
  try {
    storage.setItem(ACCESS_TOKEN_KEY, tokens.accessToken);
    storage.setItem(REFRESH_TOKEN_KEY, tokens.refreshToken);
  } catch {
    // 隐私模式忽略
  }
  try {
    const desktop = (globalThis as {
      daexDesktop?: { saveAuthTokens?: (accessToken: string, refreshToken: string) => Promise<void> };
    }).daexDesktop;
    void desktop?.saveAuthTokens?.(tokens.accessToken, tokens.refreshToken).catch(() => {});
  } catch {
    // 非桌面环境忽略
  }
  if (notify) notifyAuthChanged();
}

export function clearTokens(storage: TokenStorage | null): void {
  if (!storage) return;
  try {
    storage.removeItem?.(ACCESS_TOKEN_KEY);
    storage.removeItem?.(REFRESH_TOKEN_KEY);
  } catch {
    // 忽略
  }
  try {
    const desktop = (globalThis as {
      daexDesktop?: { clearAuthTokens?: () => Promise<void> };
    }).daexDesktop;
    void desktop?.clearAuthTokens?.().catch(() => {});
  } catch {
    // 非桌面环境忽略
  }
  notifyAuthChanged();
}


/**
 * 所有页面共用的浏览器 token 存储：
 * - 读取 local + session 两处，登录页无论勾选/未勾选都能被主应用读到；
 * - 写入按 daex.rememberSession 选目标并清另一处；
 * - 删除同时清两处。
 */
export function createSharedTokenStorage(): TokenStorage {
  const all = (): Storage[] => {
    try {
      return [globalThis.localStorage, globalThis.sessionStorage].filter(Boolean) as Storage[];
    } catch {
      return [];
    }
  };
  const writeTarget = (): Storage | null => {
    try {
      return globalThis.localStorage?.getItem(REMEMBER_SESSION_KEY) === 'false'
        ? globalThis.sessionStorage
        : globalThis.localStorage;
    } catch {
      return null;
    }
  };
  return {
    getItem(key) {
      // 以 remember 目标存储优先，兼容旧 local/session 存档。
      try {
        const preferred = writeTarget();
        const primary = preferred?.getItem(key) ?? null;
        if (primary !== null) return primary;
        for (const storage of all()) {
          if (storage === preferred) continue;
          const value = storage.getItem(key);
          if (value !== null) return value;
        }
      } catch {
        // 浏览器可能禁止访问持久存储。
      }
      return null;
    },
    setItem(key, value) {
      const target = writeTarget();
      if (!target) return;
      target.setItem(key, value);
      for (const storage of all()) if (storage !== target) storage.removeItem(key);
    },
    removeItem(key) {
      for (const storage of all()) storage.removeItem(key);
    },
  };
}
