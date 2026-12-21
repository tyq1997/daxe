export type SseStatus = 'idle' | 'connecting' | 'open' | 'reconnecting' | 'paused' | 'closed';
export interface SseEvent {
    /** 服务端的 Last-Event-ID；数字 seq 或 UUID 都按不透明字符串处理。 */
    id: string;
    event: string;
    data: string;
    receivedAt: number;
}
export interface UseSseOptions {
    enabled?: boolean;
    /** 初始 Last-Event-ID；数字/字符串都转成字符串，绝不 parseInt UUID。 */
    initialLastEventId?: string | number;
    onEvent?: (event: SseEvent) => void;
    onStatus?: (status: SseStatus) => void;
    /** 命名的 SSE event（如 agents、run），默认只监听 message。 */
    events?: string[];
    /** 注入 EventSource，测试可替换。 */
    eventSourceFactory?: (url: string) => EventSource;
    /** 最大重连等待，默认 2000ms（验收要求 2s 内）。 */
    maxRetryMs?: number;
}
export interface UseSseResult {
    status: SseStatus;
    lastEventId: string;
    error: string | null;
}
/** 指数退避：250 → 500 → 1000 → 2000（封顶），保证 2s 内重连。 */
export declare function nextRetryDelay(attempt: number, maxMs?: number): number;
/** 只接受与上次不同的 id；相同 id 的重放直接丢弃。 */
export declare function acceptEventId(lastEventId: string, rawId: string | undefined): string | null;
/** 重连 URL 带 lastEventId；生产 SseHub 已支持该 query。 */
export declare function buildSseUrl(url: string, lastEventId: string | number): string;
export interface SseConnectionOptions {
    initialLastEventId?: string | number;
    events?: string[];
    maxRetryMs?: number;
    eventSourceFactory?: (url: string) => EventSource;
    onEvent?: (event: SseEvent) => void;
    onStatus?: (status: SseStatus) => void;
}
/**
 * 可独立测试的 SSE 连接（不依赖 React）：
 * - 250ms 起指数退避，封顶 2s；
 * - 用不透明字符串 id 去重，兼容 seq 与 UUID；
 * - 页面隐藏时 pause，回前台 resume 并带 lastEventId。
 */
export declare class SseConnection {
    private readonly url;
    private readonly options;
    private source;
    private timer;
    private closed;
    private paused;
    private attempt;
    private last;
    constructor(url: string, options?: SseConnectionOptions);
    get lastEventId(): string;
    start(): void;
    stop(): void;
    pause(): void;
    resume(): void;
    private connect;
    private scheduleRetry;
    private status;
}
/**
 * SSE 订阅 Hook：
 * - 底层用 SseConnection，便于 fake EventSource 真实重连测试；
 * - hidden 暂停，回前台从 lastEventId 继续；
 * - unmount/禁用时 stop，不再重连。
 */
export declare function useSse(url: string, options?: UseSseOptions): UseSseResult;
