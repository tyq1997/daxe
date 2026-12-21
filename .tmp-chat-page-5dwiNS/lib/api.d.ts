/** 统一 API 客户端：token 注入、超时、错误规范化与有限重试。 */
export type ApiErrorCode = 'NETWORK' | 'TIMEOUT' | 'ABORTED' | 'UNAUTHORIZED' | 'NOT_FOUND' | 'VALIDATION_ERROR' | 'CONFLICT' | 'RATE_LIMITED' | 'SERVER_ERROR' | (string & {});
export interface ApiErrorDetails {
    status: number;
    code: ApiErrorCode;
    message: string;
    retryable: boolean;
    body?: unknown;
}
/** 所有调用失败都归一成 ApiError；页面/Query 只按 code 分支，不用解析原始响应。 */
export declare class ApiError extends Error {
    readonly status: number;
    readonly code: ApiErrorCode;
    readonly retryable: boolean;
    readonly body?: unknown;
    constructor(details: ApiErrorDetails);
    static from(error: unknown): ApiError;
}
export interface ApiClientOptions {
    baseUrl?: string;
    /** 默认从 localStorage 的 daex.token 读取；返回空则不带写接口鉴权头。 */
    getToken?: () => string | null | undefined;
    /** M7 JWT：存在时附带 Authorization: Bearer（团队模式）。 */
    bearerToken?: () => string | null | undefined;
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
/** 极简全局 toast；无 DOM 环境（Node 单测）自动跳过。 */
export declare function toast(message: string, kind?: 'error' | 'info'): void;
/** 浏览器默认 token 位置；测试可注入 getToken。
 *
 * 桌面端 preload 有时在 about:blank origin 写入 localStorage，导航到 http://127.0.0.1 后
 * 页面 origin 读不到；这里再读一次 preload 暴露的 window.__daexDesktop.token 兜底。
 */
export declare function defaultToken(): string | null;
/** 规范化 HTTP 响应；即使服务端返回 HTML/空 body，也不会把原始内容直接抛给 UI。 */
export declare function normalizeResponseError(response: Response): Promise<ApiError>;
export declare function createApiClient(options?: ApiClientOptions): ApiClient;
