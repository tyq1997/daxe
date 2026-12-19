import { createApiClient, ApiError, type ApiClient } from '../../lib/api.ts';
import {
  ACCESS_TOKEN_KEY,
  createSharedTokenStorage,
  type TokenStorage,
} from '../auth/session.ts';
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

const STORAGE_KEY = 'daex.issues.views';
const ACTIVE_KEY = 'daex.issues.activeView';
const CACHE_PREFIX = 'daex.issues.views.v2';

export interface ViewStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem?(key: string): void;
}

function safeStorage(): ViewStorage | null {
  try {
    return typeof localStorage === 'undefined' ? null : localStorage;
  } catch {
    return null;
  }
}

/** 旧全局缓存的兼容函数：仅供历史调用/测试使用，页面不得再用它读登录账号数据。 */
export function loadLocalViews(storage: ViewStorage | null = safeStorage()): SavedView[] {
  if (!storage) return [];
  try {
    const raw = storage.getItem(STORAGE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw) as unknown;
    return Array.isArray(parsed) ? (parsed as SavedView[]).filter(isSavedView) : [];
  } catch {
    return [];
  }
}

/** 旧全局缓存的兼容函数：页面应改用 saveViewCache。 */
export function saveLocalViews(
  views: readonly SavedView[],
  storage: ViewStorage | null = safeStorage(),
): void {
  if (!storage) return;
  try {
    storage.setItem(STORAGE_KEY, JSON.stringify(views));
  } catch {
    // 配额满/隐私模式：忽略，不影响页面。
  }
}

export function loadActiveViewId(storage: ViewStorage | null = safeStorage()): string | null {
  return storage?.getItem(ACTIVE_KEY) ?? null;
}

export function saveActiveViewId(
  id: string | null,
  storage: ViewStorage | null = safeStorage(),
): void {
  if (!storage) return;
  try {
    if (id) storage.setItem(ACTIVE_KEY, id);
    else storage.setItem(ACTIVE_KEY, '');
  } catch {
    // 同上
  }
}

function isSavedView(value: unknown): value is SavedView {
  if (!value || typeof value !== 'object') return false;
  const v = value as Record<string, unknown>;
  return (
    typeof v['id'] === 'string' && typeof v['name'] === 'string' && typeof v['config'] === 'object'
  );
}

/** 从 JWT 里只读解析 sub 作缓存键；签名校验仍由服务端负责。 */
function jwtSubject(token: string | null): string | null {
  if (!token) return null;
  try {
    const payload = token.split('.')[1];
    if (!payload) return null;
    const normalized = payload.replace(/-/g, '+').replace(/_/g, '/');
    const decoded = atob(normalized);
    const body = JSON.parse(decoded) as { sub?: unknown };
    return typeof body.sub === 'string' && body.sub ? body.sub : null;
  } catch {
    return null;
  }
}

export interface ViewContext {
  /** user:<id> 或 local；不用 token 本身，避免轮换后缓存失效/串号。 */
  identity: string;
  authenticated: boolean;
  teamId: string | null;
}

export function currentViewContext(
  teamId: string | null,
  storage: TokenStorage | null = createSharedTokenStorage(),
): ViewContext {
  let accessToken: string | null = null;
  try {
    accessToken = storage?.getItem(ACCESS_TOKEN_KEY) ?? null;
  } catch {
    accessToken = null;
  }
  const subject = jwtSubject(accessToken);
  return subject
    ? { identity: `user:${subject}`, authenticated: true, teamId }
    : { identity: 'local', authenticated: false, teamId };
}

export function viewContextKey(context: ViewContext): string {
  const scope = context.teamId ? `team:${context.teamId}` : 'workspace';
  return `${context.identity}:${scope}`;
}

/** 请求代次守卫：切换上下文后旧请求的迟到结果一律丢弃。 */
export class ViewRequestGuard {
  private generation = 0;

  begin(contextKey: string): { contextKey: string; isCurrent: () => boolean } {
    const generation = ++this.generation;
    return { contextKey, isCurrent: () => generation === this.generation };
  }

  invalidate(): void {
    this.generation += 1;
  }
}

export interface ViewCacheEntry {
  views: SavedView[];
  activeViewId: string | null;
}

function cacheKeys(context: ViewContext): { views: string; active: string } {
  const prefix = `${CACHE_PREFIX}:${viewContextKey(context)}`;
  return { views: `${prefix}.views`, active: `${prefix}.active` };
}

/** 读取当前上下文缓存；网络断开时由页面展示，401/403 后调用 clearViewCache 丢弃。 */
export function loadViewCache(
  context: ViewContext,
  storage: ViewStorage | null = safeStorage(),
): ViewCacheEntry {
  const empty: ViewCacheEntry = { views: [], activeViewId: null };
  if (!storage) return empty;
  const keys = cacheKeys(context);
  try {
    const rawViews = storage.getItem(keys.views);
    const views = rawViews
      ? (JSON.parse(rawViews) as unknown)
      : null;
    const active = storage.getItem(keys.active);
    return {
      views: Array.isArray(views) ? (views as SavedView[]).filter(isSavedView) : [],
      activeViewId: active && active.trim() ? active.trim() : null,
    };
  } catch {
    return empty;
  }
}

export function saveViewCache(
  context: ViewContext,
  entry: ViewCacheEntry,
  storage: ViewStorage | null = safeStorage(),
): void {
  if (!storage) return;
  const keys = cacheKeys(context);
  try {
    storage.setItem(keys.views, JSON.stringify(entry.views));
    storage.setItem(keys.active, entry.activeViewId ?? '');
  } catch {
    // 隐私模式/配额满：忽略。
  }
}

export function clearViewCache(
  context: ViewContext,
  storage: ViewStorage | null = safeStorage(),
): void {
  if (!storage) return;
  const keys = cacheKeys(context);
  try {
    storage.removeItem?.(keys.views);
    storage.removeItem?.(keys.active);
  } catch {
    // 忽略
  }
}

/** 从 search 或 hash 查询串里取分享 token（hash 路由下 view 参数在 #/issues? 后面）。 */
export function extractSharedViewToken(search: string, hash = ''): string | null {
  const inSearch = new URLSearchParams(search).get('view');
  if (inSearch) return inSearch;
  const mark = hash.indexOf('?');
  if (mark < 0) return null;
  return new URLSearchParams(hash.slice(mark + 1)).get('view');
}

export function shareUrl(token: string): string {
  return `#/issues?view=${encodeURIComponent(token)}`;
}

export type ViewListFailure = 'unauthorized' | 'forbidden' | 'offline' | 'error';

export type ViewListResult =
  | { ok: true; views: SavedView[] }
  | { ok: false; reason: ViewListFailure; error: ApiError };

export interface ViewApiOptions {
  client?: ApiClient;
  storage?: TokenStorage | null;
  fetchImpl?: typeof fetch;
  /** 401 刷新失败（会话撤销/过期）时通知页面清理登录态。 */
  onUnauthorized?: () => void;
}

/** 兼容旧签名 new ViewApi(client)；新代码传 ViewApiOptions。 */
function normalizeOptions(input: ViewApiOptions | ApiClient | undefined): ViewApiOptions {
  if (!input) return {};
  if (typeof (input as ApiClient).request === 'function') return { client: input as ApiClient };
  return input as ViewApiOptions;
}

/**
 * 服务端视图 API。
 *
 * 默认每次请求都从共享会话存储读取最新 access token（沿用登录页的 Bearer 约定），
 * 401 时先刷新一次再重试，覆盖过期/轮换；刷新失败即视为登录失效，不当成网络错误。
 */
export class ViewApi {
  private readonly client: ApiClient;
  private readonly onUnauthorized: (() => void) | undefined;

  constructor(input: ViewApiOptions | ApiClient = {}) {
    const options = normalizeOptions(input);
    this.onUnauthorized = options.onUnauthorized;
    this.client = options.client ?? createApiClient({
      onError: () => {},
      ...(options.fetchImpl ? { fetchImpl: options.fetchImpl } : {}),
      sessionStorage: options.storage ?? createSharedTokenStorage(),
    });
  }

  private async call<T>(run: (client: ApiClient) => Promise<T>): Promise<T> {
    try {
      return await run(this.client);
    } catch (error) {
      const apiError = ApiError.from(error);
      if (apiError.status === 401) this.onUnauthorized?.();
      throw apiError;
    }
  }

  /** 列表刷新：显式区分成功空列表、离线、401/403；调用方据此决定缓存去留。 */
  async listViews(teamId: string | null, signal?: AbortSignal): Promise<ViewListResult> {
    try {
      const data = await this.call((client) =>
        client.get<{ views?: SavedView[] }>('/api/views', {
          ...(teamId ? { query: { teamId } } : {}),
          ...(signal ? { signal } : {}),
        }),
      );
      return { ok: true, views: Array.isArray(data?.views) ? data.views : [] };
    } catch (error) {
      const apiError = ApiError.from(error);
      if (apiError.status === 401) return { ok: false, reason: 'unauthorized', error: apiError };
      if (apiError.status === 403) return { ok: false, reason: 'forbidden', error: apiError };
      if (apiError.code === 'NETWORK' || apiError.code === 'TIMEOUT' || apiError.code === 'ABORTED') {
        return { ok: false, reason: 'offline', error: apiError };
      }
      return { ok: false, reason: 'error', error: apiError };
    }
  }

  /** 兼容旧调用；业务错误统一返回空列表，由 listViews 提供精确分支。 */
  async list(teamId?: string | null): Promise<SavedView[]> {
    const result = await this.listViews(teamId ?? null);
    return result.ok ? result.views : [];
  }

  async getShared(token: string): Promise<SavedView> {
    const data = await this.call((client) =>
      client.get<{ view: SavedView }>(`/api/views/shared/${encodeURIComponent(token)}`),
    );
    return { ...data.view, viaShare: true, canEdit: false, shareToken: null };
  }

  async save(
    name: string,
    config: ViewConfig,
    scope: ViewScope = 'personal',
    teamId?: string | null,
  ): Promise<SavedView> {
    return this.call((client) =>
      client.post<SavedView>('/api/views', {
        name,
        config,
        scope,
        ...(scope === 'team' ? { teamId } : {}),
      }),
    );
  }

  async update(
    id: string,
    patch: { name?: string; config?: ViewConfig; version?: number; scope?: ViewScope; teamId?: string | null },
  ): Promise<SavedView> {
    return this.call((client) => client.patch<SavedView>(`/api/views/${encodeURIComponent(id)}`, patch));
  }

  async remove(id: string): Promise<void> {
    await this.call((client) => client.delete<void>(`/api/views/${encodeURIComponent(id)}`));
  }

  async duplicate(id: string): Promise<SavedView> {
    return this.call((client) =>
      client.post<SavedView>(`/api/views/${encodeURIComponent(id)}/duplicate`, {}),
    );
  }

  async setFavorite(id: string, favorite: boolean): Promise<SavedView> {
    return this.call((client) =>
      client.request<SavedView>(`/api/views/${encodeURIComponent(id)}/favorite`, {
        method: 'PUT',
        body: { favorite },
      }),
    );
  }

  async setShare(id: string, shared: boolean): Promise<{ view: SavedView; shareUrl: string | null }> {
    return this.call((client) =>
      client.post<{ view: SavedView; shareUrl: string | null }>(
        `/api/views/${encodeURIComponent(id)}/share`,
        { shared },
      ),
    );
  }
}
