/** 与 TAN-9825 约定的 token 存储键。 */
export const TOKEN_STORAGE_KEY = 'daex.token';
export function readStoredToken(storage) {
    try {
        const store = storage ?? (typeof localStorage === 'undefined' ? undefined : localStorage);
        const value = store?.getItem(TOKEN_STORAGE_KEY)?.trim();
        return value ? value : null;
    }
    catch {
        return null;
    }
}
export function saveStoredToken(token, storage) {
    try {
        const store = storage ?? (typeof localStorage === 'undefined' ? undefined : localStorage);
        const value = token.trim();
        if (!store)
            return;
        if (value)
            store.setItem(TOKEN_STORAGE_KEY, value);
    }
    catch {
        /* 隐私模式下 localStorage 不可写，忽略 */
    }
}
function resolveToken(deps) {
    if (typeof deps.token === 'function')
        return deps.token();
    if (typeof deps.token === 'string')
        return deps.token.trim() || null;
    return readStoredToken();
}
function url(deps, path) {
    return `${(deps.baseUrl ?? '').replace(/\/+$/, '')}${path}`;
}
async function json(response) {
    if (!response.ok) {
        let message = `HTTP ${response.status}`;
        try {
            const body = (await response.json());
            if (body.error?.message)
                message = body.error.message;
            const code = body.error?.code ?? 'HTTP_ERROR';
            const error = new Error(message);
            error.code = code;
            error.status = response.status;
            throw error;
        }
        catch (parseError) {
            if (parseError instanceof Error && parseError.status)
                throw parseError;
            const error = new Error(message);
            error.status = response.status;
            throw error;
        }
    }
    if (response.status === 204)
        return undefined;
    const text = await response.text();
    if (text.trim().length === 0)
        return undefined;
    return JSON.parse(text);
}
/** 每个请求都带上访问令牌；GET 在 dev 下可匿名，但带上是无害且必要的（生产写请求必需）。 */
function authHeaders(deps, extra = {}) {
    const token = resolveToken(deps);
    return { accept: 'application/json', ...(token ? { 'x-daex-token': token } : {}), ...extra };
}
export function createProvidersApi(deps = {}) {
    const fetchImpl = deps.fetchImpl ?? fetch;
    return {
        async list() {
            const response = await fetchImpl(url(deps, '/api/providers'), {
                headers: authHeaders(deps),
            });
            const body = await json(response);
            return body.items;
        },
        /** 新建或轮换：同一个 provider 用固定 label，服务端以 (provider,label) 去重后 rotate。 */
        async saveKey(input) {
            if (input.existingKeyId) {
                await json(await fetchImpl(url(deps, `/api/keys/${input.existingKeyId}`), {
                    method: 'PATCH',
                    headers: authHeaders(deps, { 'content-type': 'application/json' }),
                    body: JSON.stringify({ secret: input.key }),
                }));
                return;
            }
            await json(await fetchImpl(url(deps, '/api/keys'), {
                method: 'POST',
                headers: authHeaders(deps, { 'content-type': 'application/json' }),
                body: JSON.stringify({ provider: input.provider, label: input.label, secret: input.key }),
            }));
        },
        async updateSettings(provider, patch) {
            await json(await fetchImpl(url(deps, `/api/providers/${encodeURIComponent(provider)}`), {
                method: 'PATCH',
                headers: authHeaders(deps, { 'content-type': 'application/json' }),
                body: JSON.stringify(patch),
            }));
        },
        async test(provider, options = {}) {
            const response = await fetchImpl(url(deps, `/api/providers/${encodeURIComponent(provider)}/test`), {
                method: 'POST',
                headers: authHeaders(deps, { 'content-type': 'application/json' }),
                body: JSON.stringify(options),
            });
            return json(response);
        },
        async remove(provider) {
            await json(await fetchImpl(url(deps, `/api/providers/${encodeURIComponent(provider)}`), {
                method: 'DELETE',
            }));
        },
    };
}
/** 前端只做轻校验，最终以服务端与厂商返回为准。 */
export function validateKey(key) {
    const value = key.trim();
    if (value.length === 0)
        return { ok: false, message: '请填写 API Key' };
    if (value.length < 8)
        return { ok: false, message: 'Key 太短（至少 8 个字符）' };
    if (/\s/.test(value))
        return { ok: false, message: 'Key 不能包含空格或换行' };
    if (/^[<{].*[>}]$/.test(value) || /^(your[-_]?key|xxx+|\*+)$/i.test(value)) {
        return { ok: false, message: '这是占位符，不是真实 Key' };
    }
    return { ok: true };
}
export function statusLabel(status) {
    if (status === 'ok')
        return '可用';
    if (status === 'error')
        return '失败';
    return '未测试';
}
/** 只在拿到服务端掩码时展示；服务端未配置则显示「未配置」。 */
export function displayMask(provider) {
    return provider.key?.masked ?? '未配置';
}
//# sourceMappingURL=api.js.map