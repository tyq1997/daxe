/**
 * 前端会话客户端（TAN-9889 返工①）：M7-1 access token 存储、Authorization 注入、401 自动刷新。
 *
 * 团队接口只认 `Authorization: Bearer <access token>`，因此页面不能再只靠静态 `x-daex-token`。
 */
import { type ApiClient, type ApiClientOptions } from '../../lib/api.ts';
export declare const ACCESS_TOKEN_KEY = "daex.accessToken";
export declare const REFRESH_TOKEN_KEY = "daex.refreshToken";
export declare const REMEMBER_SESSION_KEY = "daex.rememberSession";
/** 同一标签页登录/退出时通知按身份缓存的页面立即换上下文。 */
export declare const AUTH_CHANGED_EVENT = "daex:auth-changed";
export interface TokenStorage {
    getItem(key: string): string | null;
    setItem(key: string, value: string): void;
    removeItem?(key: string): void;
}
export interface Tokens {
    accessToken: string;
    refreshToken: string;
}
export declare function notifyAuthChanged(): void;
export declare function loadTokens(storage: TokenStorage | null): Tokens | null;
export declare function saveTokens(storage: TokenStorage | null, tokens: Tokens): void;
export declare function clearTokens(storage: TokenStorage | null): void;
/**
 * 所有页面共用的浏览器 token 存储：
 * - 读取 local + session 两处，登录页无论勾选/未勾选都能被主应用读到；
 * - 写入按 daex.rememberSession 选目标并清另一处；
 * - 删除同时清两处。
 */
export declare function createSharedTokenStorage(): TokenStorage;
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
    verifyEmail(token: string): Promise<void>;
    /** 退出登录：吊销 refresh 并清空本地 token。 */
    logout(): Promise<void>;
    /** 启动时恢复会话：验证 access（必要时刷新），返回是否仍登录。 */
    restore(): Promise<boolean>;
    hasSession(): boolean;
}
export declare class SessionError extends Error {
    readonly status: number;
    constructor(status: number, message: string);
}
export declare function createSessionClient(options: SessionClientOptions): SessionClient;
/**
 * TAN-11008 返修③：详情抽屉等页面共用的认证 API 客户端。
 *
 * `createApiClient()` 默认只带静态 `x-daex-token`，登录会话下会被 ACL 当成匿名本地
 * 请求。这里复用共享 token 存储的 access token 注入 Bearer，并按「事项实际归属
 * 团队」动态写 `x-daex-team`（不是当前选中的团队），保证搜索、子事项与关系写入
 * 都走真实的登录会话。
 */
export declare function createSessionApiClient(teamId?: string | null | (() => string | null | undefined), options?: Pick<ApiClientOptions, 'fetchImpl' | 'onError' | 'baseUrl' | 'retries' | 'timeoutMs'>): ApiClient;
