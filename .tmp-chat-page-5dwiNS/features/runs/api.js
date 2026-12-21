/** Run 编排前端 API：启动/查询/事件/取消/重试/列表/SSE（同源，带 x-daex-token）。 */
export class RunApiError extends Error {
    status;
    code;
    constructor(status, code, message) {
        super(message);
        this.name = 'RunApiError';
        this.status = status;
        this.code = code;
    }
}
export function createRunApi(options = {}) {
    const base = (options.baseUrl ?? '').replace(/\/$/, '');
    const fetchImpl = options.fetchImpl ?? globalThis.fetch.bind(globalThis);
    async function request(path, init = {}) {
        const headers = {
            accept: 'application/json',
            ...init.headers,
        };
        const token = options.token?.();
        if (token)
            headers['x-daex-token'] = token;
        if (init.body)
            headers['content-type'] = 'application/json';
        const res = await fetchImpl(`${base}${path}`, { ...init, headers });
        const text = await res.text();
        const payload = text ? JSON.parse(text) : undefined;
        if (!res.ok) {
            const err = payload?.error;
            throw new RunApiError(res.status, err?.code ?? 'HTTP_ERROR', err?.message ?? `HTTP ${res.status}`);
        }
        return payload;
    }
    return {
        start: (issueId, body) => request(`/api/issues/${encodeURIComponent(issueId)}/run`, {
            method: 'POST',
            body: JSON.stringify(body),
        }),
        list: (limit = 50) => request(`/api/runs?limit=${limit}`).then((payload) => payload.items),
        get: (runId) => request(`/api/runs/${encodeURIComponent(runId)}`),
        events: (runId, after = 0) => request(`/api/runs/${encodeURIComponent(runId)}/events?after=${after}`),
        cancel: (runId) => request(`/api/runs/${encodeURIComponent(runId)}/cancel`, { method: 'POST' }),
        retry: (runId) => request(`/api/runs/${encodeURIComponent(runId)}/retry`, { method: 'POST' }),
        /** SSE：`log` 事件为 RunEvent，`done` 为最终 RunView；返回值用于中止。 */
        stream: (runId, handlers, after = 0) => {
            const token = options.token?.();
            return streamRun(`${base}/api/runs/${encodeURIComponent(runId)}/stream?after=${after}`, token ? { 'x-daex-token': token } : {}, fetchImpl, handlers);
        },
    };
}
/**
 * 解析 SSE：按 `event:`/`data:` 聚合，遇到空行派发。
 * 返回 AbortController，便于组件卸载/取消时中断。
 */
export function streamRun(url, headers, fetchImpl, handlers) {
    const controller = new AbortController();
    void (async () => {
        try {
            const response = await fetchImpl(url, {
                headers: { accept: 'text/event-stream', ...headers },
                signal: controller.signal,
            });
            if (!response.ok)
                throw new Error(`SSE 连接失败：HTTP ${response.status}`);
            if (!response.body)
                throw new Error('SSE 响应无 body');
            const reader = response.body.getReader();
            const decoder = new TextDecoder();
            let buffer = '';
            let eventName = 'message';
            let dataLines = [];
            const dispatch = () => {
                if (dataLines.length === 0) {
                    eventName = 'message';
                    return;
                }
                const raw = dataLines.join('\n');
                dataLines = [];
                const name = eventName;
                eventName = 'message';
                let payload;
                try {
                    payload = JSON.parse(raw);
                }
                catch {
                    return;
                }
                if (name === 'log')
                    handlers.onEvent(payload);
                else if (name === 'done')
                    handlers.onDone?.(payload);
                else if (name === 'error') {
                    handlers.onError?.(new Error(payload.message ?? 'stream error'));
                }
            };
            while (true) {
                const { done, value } = await reader.read();
                if (done)
                    break;
                buffer += decoder.decode(value, { stream: true });
                let newline = buffer.indexOf('\n');
                while (newline >= 0) {
                    const line = buffer.slice(0, newline).replace(/\r$/, '');
                    buffer = buffer.slice(newline + 1);
                    newline = buffer.indexOf('\n');
                    if (line === '') {
                        dispatch();
                    }
                    else if (line.startsWith('event:')) {
                        eventName = line.slice(6).trim();
                    }
                    else if (line.startsWith('data:')) {
                        dataLines.push(line.slice(5).trimStart());
                    }
                }
            }
            dispatch();
        }
        catch (error) {
            if (controller.signal.aborted)
                return;
            handlers.onError?.(error instanceof Error ? error : new Error(String(error)));
        }
    })();
    return controller;
}
//# sourceMappingURL=api.js.map