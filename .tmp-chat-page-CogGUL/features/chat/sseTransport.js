function defaultToken() {
    try {
        return globalThis.localStorage?.getItem('daex.token') ?? '';
    }
    catch {
        return '';
    }
}
/**
 * 默认传输层：POST `/v1/chat/completions`（`stream: true`），按 SSE 解析 `data:` 行。
 *
 * - `delta.content` → onDelta（首包即回调，不做整段缓冲）
 * - `delta.tool_calls`：OpenAI 的 `arguments` 是**分片增量**，按 index 聚合，
 *   在 `finish_reason=tool_calls` 或流结束时只发一次完整工具卡片
 * - `data: [DONE]` → 正常结束
 * - `error` 事件/JSON → 抛出，由 ChatDock 标记 error 并允许重试
 * - `signal` 透传给 fetch，停止生成会中断上游连接
 */
export function createChatTransport(options = {}) {
    const endpoint = options.endpoint ?? '/v1/chat/completions';
    const getToken = options.getToken ?? defaultToken;
    const fetchImpl = options.fetchImpl ?? fetch;
    return {
        async send(prompt, { onDelta, onTool, signal }, system, agentId) {
            const token = getToken();
            const response = await fetchImpl(endpoint, {
                method: 'POST',
                headers: {
                    'content-type': 'application/json',
                    accept: 'text/event-stream',
                    ...(token ? { 'x-daex-token': token } : {}),
                    // TAN-10096：智能体对话必须让服务端选中该 agent（头供路由/用量，body 供校验）。
                    ...(agentId ? { 'x-daex-agent-id': agentId } : {}),
                },
                body: JSON.stringify({
                    // 不写死 model：由网关按 provider 默认路由。
                    ...(options.model ? { model: options.model } : {}),
                    stream: true,
                    ...(agentId ? { agentId } : {}),
                    messages: [
                        ...(system ? [{ role: 'system', content: system }] : []),
                        { role: 'user', content: prompt },
                    ],
                }),
                signal,
            });
            if (!response.ok) {
                throw new Error(`网关返回 HTTP ${response.status}`);
            }
            if (!response.body)
                throw new Error('网关未返回流式响应体');
            const reader = response.body.getReader();
            const decoder = new TextDecoder();
            const pendingTools = new Map();
            const flushTools = () => {
                if (!onTool)
                    return;
                for (const tool of pendingTools.values()) {
                    if (tool.emitted)
                        continue;
                    tool.emitted = true;
                    onTool({
                        callId: tool.callId,
                        name: tool.name || 'tool',
                        ...(tool.argsText ? { arguments: parseArgs(tool.argsText) } : {}),
                    });
                }
            };
            let buffer = '';
            try {
                while (true) {
                    const { done, value } = await reader.read();
                    if (done)
                        break;
                    buffer += decoder.decode(value, { stream: true });
                    let newline = buffer.indexOf('\n');
                    while (newline >= 0) {
                        const line = buffer.slice(0, newline).trim();
                        buffer = buffer.slice(newline + 1);
                        newline = buffer.indexOf('\n');
                        if (!line || line.startsWith(':'))
                            continue;
                        if (!line.startsWith('data:'))
                            continue;
                        const data = line.slice(5).trim();
                        if (data === '[DONE]') {
                            flushTools();
                            return;
                        }
                        let payload;
                        try {
                            payload = JSON.parse(data);
                        }
                        catch {
                            continue;
                        }
                        const finishReason = chunkFinishReason(payload);
                        handleChunk(payload, onDelta, pendingTools);
                        if (finishReason === 'tool_calls' || finishReason === 'stop')
                            flushTools();
                    }
                }
                flushTools();
            }
            finally {
                reader.releaseLock?.();
            }
        },
    };
}
function chunkFinishReason(payload) {
    return payload.choices?.[0]?.finish_reason ?? null;
}
function handleChunk(payload, onDelta, pendingTools) {
    const chunk = payload;
    if (chunk.error) {
        const message = typeof chunk.error === 'string' ? chunk.error : (chunk.error.message ?? '上游返回错误');
        throw new Error(message);
    }
    const choice = chunk.choices?.[0];
    const delta = choice?.delta;
    if (delta?.content)
        onDelta(delta.content);
    for (const [fallbackIndex, call] of (delta?.tool_calls ?? []).entries()) {
        const index = call.index ?? fallbackIndex;
        const current = pendingTools.get(index) ?? {
            callId: call.id ?? `tool-${index}`,
            name: '',
            argsText: '',
            emitted: false,
        };
        if (call.id)
            current.callId = call.id;
        if (call.function?.name)
            current.name = call.function.name;
        // arguments 分片：逐片拼接，等 flush 时再整体 JSON.parse。
        if (call.function?.arguments)
            current.argsText += call.function.arguments;
        pendingTools.set(index, current);
    }
}
function parseArgs(text) {
    try {
        return JSON.parse(text);
    }
    catch {
        return text;
    }
}
//# sourceMappingURL=sseTransport.js.map