/**
 * 桌面端凭据分区（TAN-11176）。
 *
 * `DesktopCredentialStore` 里同时存在两类会话，必须分开存放：
 * - 云端 JWT：`__daex_auth_access__` / `__daex_auth_refresh__` / `__daex_auth_expires__`，
 *   只由内置 server 通过受保护进程通道读写，绝不注入渲染进程；
 * - 本机 JWT：`__daex_local_access__` / `__daex_local_refresh__`，供 preload 跨随机端口
 *   恢复本机工作台会话。
 *
 * 旧版本把本机 JWT 存在 `__daex_auth_*`；首次启动会迁移到 `__daex_local_*`，避免升级后
 * 把本机令牌误当云端令牌。
 */

export const CLOUD_ACCESS_KEY = '__daex_auth_access__';
export const CLOUD_REFRESH_KEY = '__daex_auth_refresh__';
export const CLOUD_EXPIRES_KEY = '__daex_auth_expires__';
export const LOCAL_ACCESS_KEY = '__daex_local_access__';
export const LOCAL_REFRESH_KEY = '__daex_local_refresh__';

const AUTH_SCOPE_KEY = '__daex_auth_scope__';
const LOCAL_MIGRATED_KEY = '__daex_local_migrated__';

const MIN_TOKEN_LENGTH = 8;
const MAX_TOKEN_LENGTH = 8192;

export interface CloudSessionTokens {
  accessToken: string;
  refreshToken: string;
  expiresAt: string;
  tokenType?: string;
}

export interface LocalSessionTokens {
  accessToken: string;
  refreshToken: string;
}

export interface CredentialStoreLike {
  get(key: string): string | null;
  set(key: string, value: string): void;
  delete(key: string): void;
  /** 可选：一次文件写入完成多键更新，云端双令牌使用。 */
  setMany?(entries: Record<string, string>): void;
  deleteMany?(keys: string[]): void;
}

function validToken(value: unknown): value is string {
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

/** 从 JWT exp 推导过期时间；解析失败返回 null。 */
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

export class DesktopAuthSessionStore {
  private readonly store: CredentialStoreLike;

  constructor(store: CredentialStoreLike) {
    this.store = store;
    this.migrateLegacyLocal();
  }

  loadCloud(): CloudSessionTokens | null {
    const accessToken = this.store.get(CLOUD_ACCESS_KEY);
    const refreshToken = this.store.get(CLOUD_REFRESH_KEY);
    if (!validToken(accessToken) || !validToken(refreshToken)) return null;
    const expiresAt =
      isoOrNull(this.store.get(CLOUD_EXPIRES_KEY)) ?? jwtExpiresAt(accessToken);
    if (!expiresAt) return null;
    return { accessToken, refreshToken, expiresAt, tokenType: 'Bearer' };
  }

  saveCloud(tokens: CloudSessionTokens): void {
    if (!validToken(tokens.accessToken) || !validToken(tokens.refreshToken)) {
      throw new Error('无效云端会话');
    }
    const expiresAt = isoOrNull(tokens.expiresAt);
    if (!expiresAt) throw new Error('无效云端会话过期时间');
    const entries = {
      [CLOUD_ACCESS_KEY]: tokens.accessToken,
      [CLOUD_REFRESH_KEY]: tokens.refreshToken,
      [CLOUD_EXPIRES_KEY]: expiresAt,
      [AUTH_SCOPE_KEY]: 'cloud',
    };
    if (this.store.setMany) this.store.setMany(entries);
    else for (const [key, value] of Object.entries(entries)) this.store.set(key, value);
  }

  clearCloud(): void {
    const keys = [CLOUD_ACCESS_KEY, CLOUD_REFRESH_KEY, CLOUD_EXPIRES_KEY];
    if (this.store.get(AUTH_SCOPE_KEY) === 'cloud') keys.push(AUTH_SCOPE_KEY);
    if (this.store.deleteMany) this.store.deleteMany(keys);
    else for (const key of keys) this.store.delete(key);
  }

  loadLocal(): LocalSessionTokens | null {
    const accessToken = this.store.get(LOCAL_ACCESS_KEY);
    const refreshToken = this.store.get(LOCAL_REFRESH_KEY);
    return validToken(accessToken) && validToken(refreshToken)
      ? { accessToken, refreshToken }
      : null;
  }

  saveLocal(tokens: LocalSessionTokens): void {
    if (!validToken(tokens.accessToken) || !validToken(tokens.refreshToken)) {
      throw new Error('无效登录凭据');
    }
    this.store.set(LOCAL_ACCESS_KEY, tokens.accessToken);
    this.store.set(LOCAL_REFRESH_KEY, tokens.refreshToken);
  }

  clearLocal(): void {
    this.store.delete(LOCAL_ACCESS_KEY);
    this.store.delete(LOCAL_REFRESH_KEY);
  }

  /** 给 preload/设置页的状态：只有是否有效和过期时间，不含凭据。 */
  cloudStatus(): { active: boolean; expiresAt: string | null } {
    const tokens = this.loadCloud();
    return {
      active: Boolean(tokens),
      expiresAt: tokens?.expiresAt ?? null,
    };
  }

  /** 旧版本的本机 token（`__daex_auth_*`）搬家，只做一次。 */
  private migrateLegacyLocal(): void {
    try {
      if (this.store.get(LOCAL_MIGRATED_KEY)) return;
      if (this.store.get(AUTH_SCOPE_KEY) !== 'cloud') {
        const accessToken = this.store.get(CLOUD_ACCESS_KEY);
        const refreshToken = this.store.get(CLOUD_REFRESH_KEY);
        if (validToken(accessToken) && validToken(refreshToken)) {
          this.store.set(LOCAL_ACCESS_KEY, accessToken);
          this.store.set(LOCAL_REFRESH_KEY, refreshToken);
          this.store.delete(CLOUD_ACCESS_KEY);
          this.store.delete(CLOUD_REFRESH_KEY);
          this.store.delete(CLOUD_EXPIRES_KEY);
        }
      }
      this.store.set(LOCAL_MIGRATED_KEY, '1');
    } catch {
      // 安全存储暂不可用时不阻断启动；下次启动再迁移。
    }
  }
}
