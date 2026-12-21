import { QueryClient } from '@tanstack/react-query';
/** 查询键集中管理，避免各页面字符串漂移。 */
export declare const queryKeys: {
    readonly issues: (params?: Record<string, unknown>) => readonly ["issues", Record<string, unknown>];
    readonly issue: (id: string) => readonly ["issue", string];
    readonly runs: (issueId?: string) => readonly ["runs", string | null];
    readonly runEvents: (runId: string, afterSeq?: number) => readonly ["run-events", string, number];
    readonly providers: () => readonly ["providers"];
};
export interface QueryClientOptions {
    onError?: (error: Error) => void;
}
/**
 * React Query 默认策略：
 * - 列表 30s 内视为新鲜，避免切页重复请求；
 * - 只对可重试错误（网络/5xx/429）重试，最多 2 次；
 * - mutation 不自动重试，失败交给全局 toast；
 * - 写后由调用方显式 invalidate，避免隐式全表刷新。
 */
export declare function createQueryClient(options?: QueryClientOptions): QueryClient;
/** 写操作成功后只失效相关 key，不刷新无关页面。 */
export declare function invalidateAfterWrite(client: QueryClient, keys: readonly (readonly unknown[])[]): Promise<void>;
