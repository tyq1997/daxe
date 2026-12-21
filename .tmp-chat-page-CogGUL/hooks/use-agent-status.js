import { useEffect, useRef, useState } from 'react';
import { createApiClient, ApiError } from "../lib/api.js";
const EMPTY = { offline: 0, idle: 0, working: 0, error: 0, paused: 0 };
/** 初始拉取 + SSE 增量；侧栏/徽标/管理页共用这一份状态。 */
export function useAgentStatus(options = {}) {
    const [state, setState] = useState({ items: [], counts: { ...EMPTY }, error: null });
    const enabledRef = useRef(options.enabled !== false);
    enabledRef.current = options.enabled !== false;
    useEffect(() => {
        if (options.enabled === false)
            return;
        let disposed = false;
        const client = createApiClient();
        const apply = (payload) => {
            if (disposed)
                return;
            setState({
                items: payload.items ?? [],
                counts: { ...EMPTY, ...(payload.counts ?? {}) },
                error: null,
            });
        };
        void client
            .get('/api/agents/status')
            .then(apply)
            .catch((error) => {
            if (!disposed) {
                setState((previous) => ({
                    ...previous,
                    error: error instanceof ApiError ? error.message : error instanceof Error ? error.message : '加载智能体状态失败',
                }));
            }
        });
        let source = null;
        if (typeof EventSource !== 'undefined') {
            source = new EventSource(options.streamUrl ?? '/api/agents/stream');
            source.onmessage = (event) => {
                try {
                    const payload = JSON.parse(event.data);
                    if (payload.type === 'agent_status')
                        apply(payload);
                }
                catch {
                    // 坏帧忽略，下一次全量推送会覆盖。
                }
            };
        }
        return () => {
            disposed = true;
            source?.close();
        };
    }, [options.enabled, options.streamUrl]);
    return state;
}
//# sourceMappingURL=use-agent-status.js.map