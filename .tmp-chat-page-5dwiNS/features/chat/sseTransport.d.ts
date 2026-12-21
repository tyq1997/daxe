import type { ChatTransport } from './ChatDock.tsx';
export interface ChatTransportOptions {
    /** 默认同源 `/v1/chat/completions`。 */
    endpoint?: string;
    /** 可选：不传则由网关按 provider 默认路由（不要写死厂商模型名）。 */
    model?: string;
    /** 默认读 `localStorage['daex.token']`。 */
    getToken?: () => string;
    fetchImpl?: typeof fetch;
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
export declare function createChatTransport(options?: ChatTransportOptions): ChatTransport;
