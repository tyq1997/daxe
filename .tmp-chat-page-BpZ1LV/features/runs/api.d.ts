/** Run 编排前端 API：启动/查询/事件/取消/重试/列表/SSE（同源，带 x-daex-token）。 */
export type RunState = 'queued' | 'running' | 'succeeded' | 'failed' | 'canceled';
export interface RunView {
    id: string;
    issueId: string | null;
    agentId: string;
    state: RunState;
    branch: string | null;
    workdir: string | null;
    exitCode?: number | null;
    inputTokens?: number;
    outputTokens?: number;
    costMicroYuan?: number;
    errorCode: string | null;
    errorMessage: string | null;
    log?: string | null;
    diff?: string | null;
    startedAt: string | null;
    finishedAt: string | null;
    createdAt: string;
}
export interface RunEvent {
    seq: number;
    type: string;
    payload: unknown;
    at: string;
}
export interface StartRunPayload {
    agentId: string;
    repoPath?: string;
    branch?: string;
    timeoutMs?: number;
    prompt?: string;
}
export declare class RunApiError extends Error {
    readonly status: number;
    readonly code: string;
    constructor(status: number, code: string, message: string);
}
export interface RunApiOptions {
    baseUrl?: string;
    token?: () => string | null;
    fetchImpl?: typeof fetch;
}
export interface RunStreamHandlers {
    onEvent: (event: RunEvent) => void;
    onDone?: (run: RunView) => void;
    onError?: (error: Error) => void;
}
export declare function createRunApi(options?: RunApiOptions): {
    start: (issueId: string, body: StartRunPayload) => Promise<RunView>;
    list: (limit?: number) => Promise<RunView[]>;
    get: (runId: string) => Promise<RunView>;
    events: (runId: string, after?: number) => Promise<{
        runId: string;
        events: RunEvent[];
        lastSeq: number;
    }>;
    cancel: (runId: string) => Promise<RunView>;
    retry: (runId: string) => Promise<RunView>;
    /** SSE：`log` 事件为 RunEvent，`done` 为最终 RunView；返回值用于中止。 */
    stream: (runId: string, handlers: RunStreamHandlers, after?: number) => AbortController;
};
/**
 * 解析 SSE：按 `event:`/`data:` 聚合，遇到空行派发。
 * 返回 AbortController，便于组件卸载/取消时中断。
 */
export declare function streamRun(url: string, headers: Record<string, string>, fetchImpl: typeof fetch, handlers: RunStreamHandlers): AbortController;
