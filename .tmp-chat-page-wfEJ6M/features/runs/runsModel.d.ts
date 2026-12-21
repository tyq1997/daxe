/** 运行控制台的纯逻辑：日志分级/过滤、工具调用配对、汇总、事件合并。 */
export type LogLevel = 'debug' | 'info' | 'warn' | 'error';
export interface LogLine {
    seq: number;
    at: string;
    level: LogLevel;
    text: string;
}
export interface RunSummaryInput {
    state: string;
    startedAt: string | null;
    finishedAt: string | null;
    exitCode?: number | null;
    inputTokens?: number;
    outputTokens?: number;
    costMicroYuan?: number;
}
export interface RunSummary {
    state: string;
    durationMs: number;
    tokens: number;
    costYuan: number;
    exitCode: number | null;
    durationText: string;
}
/**
 * 把 run events 里的文本事件展开成日志行。
 * 非文本事件（tool_call/tool_result/status）不在这里渲染。
 */
export declare function toLogLines(events: readonly {
    seq: number;
    type: string;
    payload: unknown;
    at: string;
}[]): LogLine[];
/** 级别过滤：minLevel 及以上；`all` 不过滤。 */
export declare function filterLines(lines: readonly LogLine[], minLevel: LogLevel | 'all'): LogLine[];
/** 按 seq 合并增量事件（SSE 重连会重放，必须去重）。 */
export declare function mergeEvents<T extends {
    seq: number;
}>(existing: readonly T[], incoming: readonly T[]): T[];
export interface ToolCallCard {
    callId: string;
    name: string;
    input: unknown;
    output: unknown;
    status: 'running' | 'ok' | 'error';
    durationMs: number | null;
}
interface ToolEvent {
    seq: number;
    type: string;
    payload: unknown;
    at: string;
}
/**
 * 工具调用配对：`tool_call` 建立卡片，`tool_result` 按 callId 回填输出/耗时。
 * 找不到对应 call 的 result 也会生成卡片（避免丢日志）。
 */
export declare function groupToolCalls(events: readonly ToolEvent[]): ToolCallCard[];
export declare function summarizeRun(run: RunSummaryInput): RunSummary;
export declare function formatDuration(ms: number): string;
export declare function formatCost(yuan: number): string;
/** 运行状态是否已结束（决定是否停止 SSE）。 */
export declare function isTerminal(state: string): boolean;
export {};
