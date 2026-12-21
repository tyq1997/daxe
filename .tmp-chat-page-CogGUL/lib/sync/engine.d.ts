/**
 * 客户端同步引擎（TAN-9886 / M6-3）。
 *
 * - outbox 持久化（localStorage/IndexedDB 适配均可）：断网继续入队，恢复后按序推送；
 * - push 失败指数退避，不丢 mutation；成功后清除；服务端按 mutation id 幂等，重试不重复；
 * - pull 用 cursor 增量拉取，成功后推进本地 cursor；
 * - status：idle / syncing / offline / error，供 UI 显示「待同步 N 条」。
 */
export interface SyncMutationLike {
    id: string;
    entityType: 'issue' | 'comment' | 'activity';
    entityId: string;
    op: 'create' | 'update' | 'delete';
    fields: Record<string, unknown>;
    baseVersion: number;
    clientAt: string;
    deviceId: string;
    clientId: string;
}
export interface SyncApi {
    push(input: {
        clientId: string;
        deviceId: string;
        mutations: SyncMutationLike[];
    }): Promise<{
        applied: number;
        cursor: number;
        /** 逐条结果；服务端 HTTP 200 也可能单条 ok=false（需要保留在 outbox 重试）。 */
        results?: Array<{
            mutationId: string;
            ok: boolean;
            error?: string;
        }>;
    }>;
    pull(cursor: number): Promise<{
        changes: Array<{
            seq: number;
            entityType: string;
            entityId: string;
            fields: Record<string, unknown>;
        }>;
        nextCursor: number;
        hasMore: boolean;
    }>;
}
export interface SyncStorage {
    getItem(key: string): string | null;
    setItem(key: string, value: string): void;
}
export type SyncStatus = 'idle' | 'syncing' | 'offline' | 'error';
export interface OutboxItem {
    mutation: SyncMutationLike;
    attempts: number;
    nextAt: number;
}
export interface SyncEngineOptions {
    api: SyncApi;
    storage?: SyncStorage | null;
    clientId: string;
    deviceId: string;
    now?: () => number;
    maxAttempts?: number;
    baseBackoffMs?: number;
    onStatus?: (status: SyncStatus, pending: number) => void;
}
export declare class SyncEngine {
    private readonly api;
    private readonly storage;
    private readonly clientId;
    private readonly deviceId;
    private readonly now;
    private readonly maxAttempts;
    private readonly baseBackoffMs;
    private readonly onStatus?;
    private outbox;
    private cursor;
    private status;
    constructor(options: SyncEngineOptions);
    private load;
    private loadCursor;
    private persist;
    private setStatus;
    pending(): number;
    currentStatus(): SyncStatus;
    getCursor(): number;
    /** 离线/在线写操作统一入口：先入队（持久化），再尝试 flush。 */
    enqueue(mutation: SyncMutationLike): void;
    /** 拉取服务端增量；返回变更并推进 cursor。 */
    pull(): Promise<Array<{
        seq: number;
        entityType: string;
        entityId: string;
        fields: Record<string, unknown>;
    }>>;
    /** 推送 outbox；失败的项保留并退避，返回成功应用的数量。 */
    flush(): Promise<{
        pushed: number;
        failed: number;
    }>;
    /** 一次性同步：flush 后 pull。 */
    syncNow(): Promise<{
        pushed: number;
        changes: number;
    }>;
}
