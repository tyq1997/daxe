import { ApiError, type ApiClient } from '../../lib/api.ts';
import { type TokenStorage } from '../auth/session.ts';
import type { ViewConfig } from './types.ts';
/**
 * 视图持久化（TAN-11010 / 返修）。
 *
 * 服务端是唯一权威数据源；localStorage 只作为当前「登录用户 + 团队/工作区」上下文的离线缓存。
 * 旧版全局 key（daex.issues.views / daex.issues.activeView）没有账号归属，绝不导入登录账号。
 */
export type ViewScope = 'personal' | 'team' | 'workspace';
export interface SavedView {
    id: string;
    name: string;
    config: ViewConfig;
    updatedAt: string;
    scope?: ViewScope;
    ownerId?: string | null;
    teamId?: string | null;
    favorite?: boolean;
    canEdit?: boolean;
    shared?: boolean;
    shareToken?: string | null;
    version?: number;
    /** 通过分享链接只读打开；不代表登录身份，不能据此编辑原视图。 */
    viaShare?: boolean;
}
export interface ViewStorage {
    getItem(key: string): string | null;
    setItem(key: string, value: string): void;
    removeItem?(key: string): void;
}
/** 旧全局缓存的兼容函数：仅供历史调用/测试使用，页面不得再用它读登录账号数据。 */
export declare function loadLocalViews(storage?: ViewStorage | null): SavedView[];
/** 旧全局缓存的兼容函数：页面应改用 saveViewCache。 */
export declare function saveLocalViews(views: readonly SavedView[], storage?: ViewStorage | null): void;
export declare function loadActiveViewId(storage?: ViewStorage | null): string | null;
export declare function saveActiveViewId(id: string | null, storage?: ViewStorage | null): void;
export interface ViewContext {
    /** user:<id> 或 local；不用 token 本身，避免轮换后缓存失效/串号。 */
    identity: string;
    authenticated: boolean;
    teamId: string | null;
}
export declare function currentViewContext(teamId: string | null, storage?: TokenStorage | null): ViewContext;
export declare function viewContextKey(context: ViewContext): string;
/** 请求代次守卫：切换上下文后旧请求的迟到结果一律丢弃。 */
export declare class ViewRequestGuard {
    private generation;
    begin(contextKey: string): {
        contextKey: string;
        isCurrent: () => boolean;
    };
    invalidate(): void;
}
export interface ViewCacheEntry {
    views: SavedView[];
    activeViewId: string | null;
}
/** 读取当前上下文缓存；网络断开时由页面展示，401/403 后调用 clearViewCache 丢弃。 */
export declare function loadViewCache(context: ViewContext, storage?: ViewStorage | null): ViewCacheEntry;
export declare function saveViewCache(context: ViewContext, entry: ViewCacheEntry, storage?: ViewStorage | null): void;
export declare function clearViewCache(context: ViewContext, storage?: ViewStorage | null): void;
/** 从 search 或 hash 查询串里取分享 token（hash 路由下 view 参数在 #/issues? 后面）。 */
export declare function extractSharedViewToken(search: string, hash?: string): string | null;
export declare function shareUrl(token: string): string;
export type ViewListFailure = 'unauthorized' | 'forbidden' | 'offline' | 'error';
export type ViewListResult = {
    ok: true;
    views: SavedView[];
} | {
    ok: false;
    reason: ViewListFailure;
    error: ApiError;
};
export interface ViewApiOptions {
    client?: ApiClient;
    storage?: TokenStorage | null;
    fetchImpl?: typeof fetch;
    /** 401 刷新失败（会话撤销/过期）时通知页面清理登录态。 */
    onUnauthorized?: () => void;
}
/**
 * 服务端视图 API。
 *
 * 默认每次请求都从共享会话存储读取最新 access token（沿用登录页的 Bearer 约定），
 * 401 时先刷新一次再重试，覆盖过期/轮换；刷新失败即视为登录失效，不当成网络错误。
 */
export declare class ViewApi {
    private readonly client;
    private readonly storage;
    private readonly fetchImpl;
    private readonly onUnauthorized;
    constructor(input?: ViewApiOptions | ApiClient);
    /** 401 → 用当前 refresh token 刷新一次；轮换后的 token 写回共享存储供下次请求使用。 */
    private refreshAccess;
    private call;
    /** 列表刷新：显式区分成功空列表、离线、401/403；调用方据此决定缓存去留。 */
    listViews(teamId: string | null, signal?: AbortSignal): Promise<ViewListResult>;
    /** 兼容旧调用；业务错误统一返回空列表，由 listViews 提供精确分支。 */
    list(teamId?: string | null): Promise<SavedView[]>;
    getShared(token: string): Promise<SavedView>;
    save(name: string, config: ViewConfig, scope?: ViewScope, teamId?: string | null): Promise<SavedView>;
    update(id: string, patch: {
        name?: string;
        config?: ViewConfig;
        version?: number;
        scope?: ViewScope;
        teamId?: string | null;
    }): Promise<SavedView>;
    remove(id: string): Promise<void>;
    duplicate(id: string): Promise<SavedView>;
    setFavorite(id: string, favorite: boolean): Promise<SavedView>;
    setShare(id: string, shared: boolean): Promise<{
        view: SavedView;
        shareUrl: string | null;
    }>;
}
