/** 统一 API 客户端：token 注入、超时、错误规范化与有限重试。 */
/** 所有调用失败都归一成 ApiError；页面/Query 只按 code 分支，不用解析原始响应。 */
export class ApiError extends Error {
    status;
    code;
    retryable;
    body;
    constructor(details) {
        super(details.message);
        this.name = 'ApiError';
        this.status = details.status;
        this.code = details.code;
        this.retryable = details.retryable;
        this.body = details.body;
    }
    static from(error) {
        if (error instanceof ApiError)
            return error;
        if (error instanceof DOMException && error.name === 'AbortError') {
            return new ApiError({ status: 0, code: 'ABORTED', message: '请求已取消', retryable: false });
        }
        return new ApiError({
            status: 0,
            code: 'NETWORK',
            message: error instanceof Error ? error.message : '网络请求失败',
            retryable: true,
        });
    }
}
const DEFAULT_TIMEOUT_MS = 15_000;
const DEFAULT_RETRIES = 2;
/** 极简全局 toast；无 DOM 环境（Node 单测）自动跳过。 */
export function toast(message, kind = 'error') {
    if (typeof document === 'undefined')
        return;
    const id = 'daex-toast';
    let host = document.getElementById(id);
    if (!host) {
        host = document.createElement('div');
        host.id = id;
        host.setAttribute('role', 'status');
        host.style.cssText =
            'position:fixed;right:16px;bottom:16px;z-index:9999;display:flex;flex-direction:column;gap:8px;max-width:min(420px,calc(100vw - 32px));';
        document.body.append(host);
    }
    const item = document.createElement('div');
    item.textContent = message;
    item.dataset.kind = kind;
    item.style.cssText =
        'padding:10px 14px;border-radius:11px;font:13px/20px system-ui,sans-serif;color:var(--text,#17171c);background:' +
            (kind === 'error' ? 'var(--danger,#e5484d)' : 'var(--panel,#fff)') +
            ';box-shadow:0 10px 30px rgba(23,23,28,.12);border:1px solid var(--border,#e9e9f2)';
    host.append(item);
    setTimeout(() => item.remove(), 4_000);
}
/** 浏览器默认 token 位置；测试可注入 getToken。
 *
 * 桌面端 preload 有时在 about:blank origin 写入 localStorage，导航到 http://127.0.0.1 后
 * 页面 origin 读不到；这里再读一次 preload 暴露的 window.__daexDesktop.token 兜底。
 */
export function defaultToken() {
    try {
        const fromStorage = typeof localStorage === 'undefined' ? null : localStorage.getItem('daex.token');
        if (fromStorage)
            return fromStorage;
        const desktop = globalThis.__daexDesktop;
        return desktop?.token?.trim() ? desktop.token.trim() : null;
    }
    catch {
        return null;
    }
}
/** 规范化 HTTP 响应；即使服务端返回 HTML/空 body，也不会把原始内容直接抛给 UI。 */
export async function normalizeResponseError(response) {
    const status = response.status;
    const text = await response.text().catch(() => '');
    let body = text;
    try {
        body = text ? JSON.parse(text) : undefined;
    }
    catch {
        // 非 JSON 响应保留 text，但 message 不直接暴露整页 HTML。
    }
    const record = body && typeof body === 'object' ? body : undefined;
    const nested = record && typeof record['error'] === 'object' ? record['error'] : undefined;
    const code = nested?.['code'] ??
        (status === 401
            ? 'UNAUTHORIZED'
            : status === 404
                ? 'NOT_FOUND'
                : status === 409
                    ? 'CONFLICT'
                    : status === 429
                        ? 'RATE_LIMITED'
                        : status >= 500
                            ? 'SERVER_ERROR'
                            : `HTTP_${status}`);
    const message = nested?.['message'] ??
        (typeof body === 'string' && body && !body.startsWith('<') ? body.slice(0, 300) : `HTTP ${status}`);
    return new ApiError({
        status,
        code,
        message,
        retryable: status === 429 || status >= 500,
        body,
    });
}
export function createApiClient(options = {}) {
    const baseUrl = (options.baseUrl ?? '').replace(/\/+$/, '');
    const getToken = options.getToken ?? defaultToken;
    const fetchImpl = options.fetchImpl ?? fetch;
    const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    const retries = Math.max(0, options.retries ?? DEFAULT_RETRIES);
    const request = async (path, requestOptions = {}) => {
        const url = buildUrl(baseUrl, path, requestOptions.query);
        const method = requestOptions.method ?? 'GET';
        // 写请求默认不重试：POST/PATCH/DELETE/PUT 重试可能重复创建/扣费。
        const defaultRetries = method === 'GET' || method === 'HEAD' ? retries : 0;
        const maxAttempts = 1 + Math.max(0, requestOptions.retries ?? defaultRetries);
        let last;
        for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
            if (requestOptions.signal?.aborted) {
                last = new ApiError({ status: 0, code: 'ABORTED', message: '请求已取消', retryable: false });
                break;
            }
            const controller = new AbortController();
            const onAbort = () => controller.abort();
            requestOptions.signal?.addEventListener('abort', onAbort, { once: true });
            const timer = setTimeout(() => controller.abort(), requestOptions.timeoutMs ?? timeoutMs);
            try {
                const defaultHeaders = typeof options.headers === 'function' ? options.headers() : options.headers ?? {};
                const headers = {
                    accept: 'application/json',
                    ...defaultHeaders,
                    ...requestOptions.headers,
                };
                const token = getToken();
                if (token)
                    headers['x-daex-token'] = token;
                const bearer = options.bearerToken?.();
                if (bearer)
                    headers.authorization = `Bearer ${bearer}`;
                let body;
                if (requestOptions.body !== undefined) {
                    headers['content-type'] ??= 'application/json';
                    body = JSON.stringify(requestOptions.body);
                }
                const response = await fetchImpl(url, {
                    method,
                    headers,
                    ...(body === undefined ? {} : { body }),
                    signal: controller.signal,
                });
                if (!response.ok) {
                    last = await normalizeResponseError(response);
                    if (!last.retryable)
                        break;
                }
                else if (response.status === 204) {
                    return undefined;
                }
                else {
                    const text = await response.text();
                    return (text ? JSON.parse(text) : undefined);
                }
            }
            catch (error) {
                const normalized = ApiError.from(error);
                last =
                    controller.signal.aborted && !requestOptions.signal?.aborted
                        ? new ApiError({
                            status: 0,
                            code: 'TIMEOUT',
                            message: `请求超时（${requestOptions.timeoutMs ?? timeoutMs}ms）`,
                            retryable: true,
                        })
                        : normalized;
                if (!last.retryable)
                    break;
            }
            finally {
                clearTimeout(timer);
                requestOptions.signal?.removeEventListener('abort', onAbort);
            }
            if (attempt + 1 < maxAttempts)
                await delay(100 * 2 ** attempt);
        }
        const final = last ?? new ApiError({ status: 0, code: 'NETWORK', message: '请求失败', retryable: true });
        (options.onError ?? ((error) => toast(error.message)))(final);
        throw final;
    };
    return {
        request,
        get: (path, requestOptions) => request(path, { ...requestOptions, method: 'GET' }),
        post: (path, body, requestOptions) => request(path, { ...requestOptions, method: 'POST', body }),
        patch: (path, body, requestOptions) => request(path, { ...requestOptions, method: 'PATCH', body }),
        put: (path, body, requestOptions) => request(path, { ...requestOptions, method: 'PUT', body }),
        delete: (path, requestOptions) => request(path, { ...requestOptions, method: 'DELETE' }),
    };
}
function buildUrl(baseUrl, path, query) {
    const joined = `${baseUrl}${path.startsWith('/') ? path : `/${path}`}`;
    if (!query)
        return joined;
    const params = new URLSearchParams();
    for (const [key, value] of Object.entries(query)) {
        if (value !== undefined && value !== null)
            params.set(key, String(value));
    }
    const suffix = params.toString();
    return suffix ? `${joined}${joined.includes('?') ? '&' : '?'}${suffix}` : joined;
}
function delay(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
}
//# sourceMappingURL=api.js.map