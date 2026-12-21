/**
 * 前端会话客户端（TAN-9889 返工①）：M7-1 access token 存储、Authorization 注入、401 自动刷新。
 *
 * 团队接口只认 `Authorization: Bearer <access token>`，因此页面不能再只靠静态 `x-daex-token`。
 */
import { createApiClient } from "../../lib/api.js";
export const ACCESS_TOKEN_KEY = 'daex.accessToken';
export const REFRESH_TOKEN_KEY = 'daex.refreshToken';
export const REMEMBER_SESSION_KEY = 'daex.rememberSession';
/** 同一标签页登录/退出时通知按身份缓存的页面立即换上下文。 */
export const AUTH_CHANGED_EVENT = 'daex:auth-changed';
export function notifyAuthChanged() {
    try {
        const target = globalThis;
        if (target.dispatchEvent && target.Event) {
            target.dispatchEvent(new target.Event(AUTH_CHANGED_EVENT));
        }
    }
    catch {
        // 非浏览器环境忽略
    }
}
export function loadTokens(storage) {
    if (!storage)
        return null;
    try {
        const accessToken = storage.getItem(ACCESS_TOKEN_KEY);
        const refreshToken = storage.getItem(REFRESH_TOKEN_KEY);
        if (!accessToken || !refreshToken)
            return null;
        return { accessToken, refreshToken };
    }
    catch {
        return null;
    }
}
export function saveTokens(storage, tokens) {
    if (!storage)
        return;
    try {
        storage.setItem(ACCESS_TOKEN_KEY, tokens.accessToken);
        storage.setItem(REFRESH_TOKEN_KEY, tokens.refreshToken);
    }
    catch {
        // 隐私模式忽略
    }
    notifyAuthChanged();
}
export function clearTokens(storage) {
    if (!storage)
        return;
    try {
        storage.removeItem?.(ACCESS_TOKEN_KEY);
        storage.removeItem?.(REFRESH_TOKEN_KEY);
    }
    catch {
        // 忽略
    }
    notifyAuthChanged();
}
/**
 * 所有页面共用的浏览器 token 存储：
 * - 读取 local + session 两处，登录页无论勾选/未勾选都能被主应用读到；
 * - 写入按 daex.rememberSession 选目标并清另一处；
 * - 删除同时清两处。
 */
export function createSharedTokenStorage() {
    const all = () => {
        try {
            return [globalThis.localStorage, globalThis.sessionStorage].filter(Boolean);
        }
        catch {
            return [];
        }
    };
    const writeTarget = () => {
        try {
            return globalThis.localStorage?.getItem(REMEMBER_SESSION_KEY) === 'false'
                ? globalThis.sessionStorage
                : globalThis.localStorage;
        }
        catch {
            return null;
        }
    };
    return {
        getItem(key) {
            // 以 remember 目标存储优先；另一处仅作兼容回退，避免旧 local token 盖过 session。
            const preferred = writeTarget();
            const primary = preferred?.getItem(key) ?? null;
            if (primary !== null)
                return primary;
            for (const storage of all()) {
                if (storage === preferred)
                    continue;
                const value = storage.getItem(key);
                if (value !== null)
                    return value;
            }
            return null;
        },
        setItem(key, value) {
            const target = writeTarget();
            if (!target)
                return;
            target.setItem(key, value);
            for (const storage of all())
                if (storage !== target)
                    storage.removeItem(key);
        },
        removeItem(key) {
            for (const storage of all())
                storage.removeItem(key);
        },
    };
}
export class SessionError extends Error {
    status;
    constructor(status, message) {
        super(message);
        this.name = 'SessionError';
        this.status = status;
    }
}
async function readError(response) {
    try {
        const body = (await response.json());
        return body.error?.message ?? `HTTP ${response.status}`;
    }
    catch {
        return `HTTP ${response.status}`;
    }
}
export function createSessionClient(options) {
    const storage = options.storage;
    const fetchImpl = options.fetchImpl ?? (typeof fetch === 'function' ? fetch : undefined);
    if (!fetchImpl)
        throw new Error('createSessionClient 需要 fetch');
    const base = options.baseUrl ?? '';
    let tokens = loadTokens(storage);
    const update = (next) => {
        tokens = next;
        if (next)
            saveTokens(storage, next);
        else
            clearTokens(storage);
        options.onChange?.(next);
    };
    const refresh = async () => {
        if (!tokens)
            return false;
        const res = await fetchImpl(`${base}/api/auth/refresh`, {
            method: 'POST',
            headers: { 'content-type': 'application/json', ...(options.headers ?? {}) },
            body: JSON.stringify({ refreshToken: tokens.refreshToken }),
        });
        if (!res.ok) {
            update(null);
            return false;
        }
        const body = (await res.json());
        if (!body.tokens) {
            update(null);
            return false;
        }
        update(body.tokens);
        return true;
    };
    const request = async (method, path, body) => {
        const send = async () => fetchImpl(`${base}${path}`, {
            method,
            headers: {
                accept: 'application/json',
                ...(body === undefined ? {} : { 'content-type': 'application/json' }),
                ...(options.headers ?? {}),
                ...(tokens ? { authorization: `Bearer ${tokens.accessToken}` } : {}),
            },
            ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        });
        let response = await send();
        if (response.status === 401 && tokens?.refreshToken) {
            // access 过期：刷新一次后重试；失败则清空会话并抛 401。
            if (await refresh())
                response = await send();
        }
        if (!response.ok) {
            const message = await readError(response);
            if (response.status === 401)
                update(null);
            throw new SessionError(response.status, message);
        }
        if (response.status === 204)
            return undefined;
        return (await response.json());
    };
    return {
        get: (path) => request('GET', path),
        post: (path, body) => request('POST', path, body),
        patch: (path, body) => request('PATCH', path, body),
        put: (path, body) => request('PUT', path, body),
        del: async (path) => {
            await request('DELETE', path);
        },
        async login(email, password) {
            const res = await fetchImpl(`${base}/api/auth/login`, {
                method: 'POST',
                headers: { 'content-type': 'application/json', ...(options.headers ?? {}) },
                body: JSON.stringify({ email, password }),
            });
            if (!res.ok)
                throw new SessionError(res.status, await readError(res));
            const body = (await res.json());
            if (!body.tokens)
                throw new SessionError(500, '登录响应缺少 tokens');
            update(body.tokens);
        },
        async register(email, name, password) {
            const res = await fetchImpl(`${base}/api/auth/register`, {
                method: 'POST',
                headers: { 'content-type': 'application/json', ...(options.headers ?? {}) },
                body: JSON.stringify({ email, name, password }),
            });
            if (!res.ok)
                throw new SessionError(res.status, await readError(res));
            await res.json();
        },
        async requestEmailVerification(email) {
            const res = await fetchImpl(`${base}/api/auth/email/request-verification`, {
                method: 'POST',
                headers: { 'content-type': 'application/json', ...(options.headers ?? {}) },
                body: JSON.stringify({ email }),
            });
            if (!res.ok)
                throw new SessionError(res.status, await readError(res));
        },
        async verifyEmail(token) {
            const res = await fetchImpl(`${base}/api/auth/email/verify`, {
                method: 'POST',
                headers: { 'content-type': 'application/json', ...(options.headers ?? {}) },
                body: JSON.stringify({ token }),
            });
            if (!res.ok)
                throw new SessionError(res.status, await readError(res));
        },
        async logout() {
            const current = tokens;
            if (current) {
                try {
                    await fetchImpl(`${base}/api/auth/logout`, {
                        method: 'POST',
                        headers: { 'content-type': 'application/json', ...(options.headers ?? {}) },
                        body: JSON.stringify({ refreshToken: current.refreshToken }),
                    });
                }
                catch {
                    /* 网络失败也要清本地会话 */
                }
            }
            update(null);
        },
        async restore() {
            if (!tokens)
                return false;
            try {
                await request('GET', '/api/auth/me');
                return true;
            }
            catch {
                return false;
            }
        },
        hasSession: () => Boolean(tokens),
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
export function createSessionApiClient(teamId, options = {}) {
    const storage = createSharedTokenStorage();
    return createApiClient({
        ...options,
        bearerToken: () => storage.getItem(ACCESS_TOKEN_KEY),
        headers: () => {
            // TAN-11008 返修④：与 TAN-11011 的 labelTeamHeaders 一致——
            // 只有登录会话（JWT）才带团队头；桌面本地模式只带静态 token，避免
            // 「有团队头但无 JWT」被 ACL fail-closed 判为 401。
            if (!storage.getItem(ACCESS_TOKEN_KEY))
                return {};
            const value = typeof teamId === 'function' ? teamId() : teamId;
            const team = value?.trim();
            return team ? { 'x-daex-team': team } : {};
        },
    });
}
//# sourceMappingURL=session.js.map