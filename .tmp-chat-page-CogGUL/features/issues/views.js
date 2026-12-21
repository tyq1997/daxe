import { createApiClient, ApiError, defaultToken } from "../../lib/api.js";
import { ACCESS_TOKEN_KEY, clearTokens, createSharedTokenStorage, loadTokens, saveTokens, } from "../auth/session.js";
const STORAGE_KEY = 'daex.issues.views';
const ACTIVE_KEY = 'daex.issues.activeView';
const CACHE_PREFIX = 'daex.issues.views.v2';
function safeStorage() {
    try {
        return typeof localStorage === 'undefined' ? null : localStorage;
    }
    catch {
        return null;
    }
}
/** 旧全局缓存的兼容函数：仅供历史调用/测试使用，页面不得再用它读登录账号数据。 */
export function loadLocalViews(storage = safeStorage()) {
    if (!storage)
        return [];
    try {
        const raw = storage.getItem(STORAGE_KEY);
        if (!raw)
            return [];
        const parsed = JSON.parse(raw);
        return Array.isArray(parsed) ? parsed.filter(isSavedView) : [];
    }
    catch {
        return [];
    }
}
/** 旧全局缓存的兼容函数：页面应改用 saveViewCache。 */
export function saveLocalViews(views, storage = safeStorage()) {
    if (!storage)
        return;
    try {
        storage.setItem(STORAGE_KEY, JSON.stringify(views));
    }
    catch {
        // 配额满/隐私模式：忽略，不影响页面。
    }
}
export function loadActiveViewId(storage = safeStorage()) {
    return storage?.getItem(ACTIVE_KEY) ?? null;
}
export function saveActiveViewId(id, storage = safeStorage()) {
    if (!storage)
        return;
    try {
        if (id)
            storage.setItem(ACTIVE_KEY, id);
        else
            storage.setItem(ACTIVE_KEY, '');
    }
    catch {
        // 同上
    }
}
function isSavedView(value) {
    if (!value || typeof value !== 'object')
        return false;
    const v = value;
    return (typeof v['id'] === 'string' && typeof v['name'] === 'string' && typeof v['config'] === 'object');
}
/** 从 JWT 里只读解析 sub 作缓存键；签名校验仍由服务端负责。 */
function jwtSubject(token) {
    if (!token)
        return null;
    try {
        const payload = token.split('.')[1];
        if (!payload)
            return null;
        const normalized = payload.replace(/-/g, '+').replace(/_/g, '/');
        const decoded = atob(normalized);
        const body = JSON.parse(decoded);
        return typeof body.sub === 'string' && body.sub ? body.sub : null;
    }
    catch {
        return null;
    }
}
export function currentViewContext(teamId, storage = createSharedTokenStorage()) {
    let accessToken = null;
    try {
        accessToken = storage?.getItem(ACCESS_TOKEN_KEY) ?? null;
    }
    catch {
        accessToken = null;
    }
    const subject = jwtSubject(accessToken);
    return subject
        ? { identity: `user:${subject}`, authenticated: true, teamId }
        : { identity: 'local', authenticated: false, teamId };
}
export function viewContextKey(context) {
    const scope = context.teamId ? `team:${context.teamId}` : 'workspace';
    return `${context.identity}:${scope}`;
}
/** 请求代次守卫：切换上下文后旧请求的迟到结果一律丢弃。 */
export class ViewRequestGuard {
    generation = 0;
    begin(contextKey) {
        const generation = ++this.generation;
        return { contextKey, isCurrent: () => generation === this.generation };
    }
    invalidate() {
        this.generation += 1;
    }
}
function cacheKeys(context) {
    const prefix = `${CACHE_PREFIX}:${viewContextKey(context)}`;
    return { views: `${prefix}.views`, active: `${prefix}.active` };
}
/** 读取当前上下文缓存；网络断开时由页面展示，401/403 后调用 clearViewCache 丢弃。 */
export function loadViewCache(context, storage = safeStorage()) {
    const empty = { views: [], activeViewId: null };
    if (!storage)
        return empty;
    const keys = cacheKeys(context);
    try {
        const rawViews = storage.getItem(keys.views);
        const views = rawViews
            ? JSON.parse(rawViews)
            : null;
        const active = storage.getItem(keys.active);
        return {
            views: Array.isArray(views) ? views.filter(isSavedView) : [],
            activeViewId: active && active.trim() ? active.trim() : null,
        };
    }
    catch {
        return empty;
    }
}
export function saveViewCache(context, entry, storage = safeStorage()) {
    if (!storage)
        return;
    const keys = cacheKeys(context);
    try {
        storage.setItem(keys.views, JSON.stringify(entry.views));
        storage.setItem(keys.active, entry.activeViewId ?? '');
    }
    catch {
        // 隐私模式/配额满：忽略。
    }
}
export function clearViewCache(context, storage = safeStorage()) {
    if (!storage)
        return;
    const keys = cacheKeys(context);
    try {
        storage.removeItem?.(keys.views);
        storage.removeItem?.(keys.active);
    }
    catch {
        // 忽略
    }
}
/** 从 search 或 hash 查询串里取分享 token（hash 路由下 view 参数在 #/issues? 后面）。 */
export function extractSharedViewToken(search, hash = '') {
    const inSearch = new URLSearchParams(search).get('view');
    if (inSearch)
        return inSearch;
    const mark = hash.indexOf('?');
    if (mark < 0)
        return null;
    return new URLSearchParams(hash.slice(mark + 1)).get('view');
}
export function shareUrl(token) {
    return `#/issues?view=${encodeURIComponent(token)}`;
}
/** 兼容旧签名 new ViewApi(client)；新代码传 ViewApiOptions。 */
function normalizeOptions(input) {
    if (!input)
        return {};
    if (typeof input.request === 'function')
        return { client: input };
    return input;
}
/**
 * 服务端视图 API。
 *
 * 默认每次请求都从共享会话存储读取最新 access token（沿用登录页的 Bearer 约定），
 * 401 时先刷新一次再重试，覆盖过期/轮换；刷新失败即视为登录失效，不当成网络错误。
 */
export class ViewApi {
    client;
    storage;
    fetchImpl;
    onUnauthorized;
    constructor(input = {}) {
        const options = normalizeOptions(input);
        this.storage = options.storage ?? createSharedTokenStorage();
        this.fetchImpl = options.fetchImpl ?? (typeof fetch === 'function' ? fetch : undefined);
        this.onUnauthorized = options.onUnauthorized;
        this.client =
            options.client ??
                createApiClient({
                    onError: () => { },
                    ...(this.fetchImpl ? { fetchImpl: this.fetchImpl } : {}),
                    bearerToken: () => {
                        try {
                            return this.storage?.getItem(ACCESS_TOKEN_KEY) ?? null;
                        }
                        catch {
                            return null;
                        }
                    },
                });
    }
    /** 401 → 用当前 refresh token 刷新一次；轮换后的 token 写回共享存储供下次请求使用。 */
    async refreshAccess() {
        const tokens = loadTokens(this.storage);
        if (!tokens?.refreshToken || !this.fetchImpl)
            return false;
        try {
            const staticToken = defaultToken();
            const response = await this.fetchImpl('/api/auth/refresh', {
                method: 'POST',
                headers: {
                    'content-type': 'application/json',
                    ...(staticToken ? { 'x-daex-token': staticToken } : {}),
                },
                body: JSON.stringify({ refreshToken: tokens.refreshToken }),
            });
            if (!response.ok) {
                // 只有明确的服务端拒绝才清本地会话；网络异常保留供下一次刷新。
                if (response.status >= 400 && response.status < 600)
                    clearTokens(this.storage);
                return false;
            }
            const body = (await response.json());
            if (!body.tokens?.accessToken || !body.tokens.refreshToken) {
                clearTokens(this.storage);
                return false;
            }
            saveTokens(this.storage, body.tokens);
            return true;
        }
        catch {
            return false;
        }
    }
    async call(run, allowRefresh = true) {
        try {
            return await run(this.client);
        }
        catch (error) {
            const apiError = ApiError.from(error);
            if (apiError.status === 401 && allowRefresh && (await this.refreshAccess())) {
                return this.call(run, false);
            }
            if (apiError.status === 401)
                this.onUnauthorized?.();
            throw apiError;
        }
    }
    /** 列表刷新：显式区分成功空列表、离线、401/403；调用方据此决定缓存去留。 */
    async listViews(teamId, signal) {
        try {
            const data = await this.call((client) => client.get('/api/views', {
                ...(teamId ? { query: { teamId } } : {}),
                ...(signal ? { signal } : {}),
            }));
            return { ok: true, views: Array.isArray(data?.views) ? data.views : [] };
        }
        catch (error) {
            const apiError = ApiError.from(error);
            if (apiError.status === 401)
                return { ok: false, reason: 'unauthorized', error: apiError };
            if (apiError.status === 403)
                return { ok: false, reason: 'forbidden', error: apiError };
            if (apiError.code === 'NETWORK' || apiError.code === 'TIMEOUT' || apiError.code === 'ABORTED') {
                return { ok: false, reason: 'offline', error: apiError };
            }
            return { ok: false, reason: 'error', error: apiError };
        }
    }
    /** 兼容旧调用；业务错误统一返回空列表，由 listViews 提供精确分支。 */
    async list(teamId) {
        const result = await this.listViews(teamId ?? null);
        return result.ok ? result.views : [];
    }
    async getShared(token) {
        const data = await this.call((client) => client.get(`/api/views/shared/${encodeURIComponent(token)}`));
        return { ...data.view, viaShare: true, canEdit: false, shareToken: null };
    }
    async save(name, config, scope = 'personal', teamId) {
        return this.call((client) => client.post('/api/views', {
            name,
            config,
            scope,
            ...(scope === 'team' ? { teamId } : {}),
        }));
    }
    async update(id, patch) {
        return this.call((client) => client.patch(`/api/views/${encodeURIComponent(id)}`, patch));
    }
    async remove(id) {
        await this.call((client) => client.delete(`/api/views/${encodeURIComponent(id)}`));
    }
    async duplicate(id) {
        return this.call((client) => client.post(`/api/views/${encodeURIComponent(id)}/duplicate`, {}));
    }
    async setFavorite(id, favorite) {
        return this.call((client) => client.request(`/api/views/${encodeURIComponent(id)}/favorite`, {
            method: 'PUT',
            body: { favorite },
        }));
    }
    async setShare(id, shared) {
        return this.call((client) => client.post(`/api/views/${encodeURIComponent(id)}/share`, { shared }));
    }
}
//# sourceMappingURL=views.js.map