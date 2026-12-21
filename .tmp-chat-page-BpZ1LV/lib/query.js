import { QueryClient } from '@tanstack/react-query';
import { ApiError } from "./api.js";
/** 查询键集中管理，避免各页面字符串漂移。 */
export const queryKeys = {
    issues: (params = {}) => ['issues', params],
    issue: (id) => ['issue', id],
    runs: (issueId) => ['runs', issueId ?? null],
    runEvents: (runId, afterSeq = 0) => ['run-events', runId, afterSeq],
    providers: () => ['providers'],
};
/**
 * React Query 默认策略：
 * - 列表 30s 内视为新鲜，避免切页重复请求；
 * - 只对可重试错误（网络/5xx/429）重试，最多 2 次；
 * - mutation 不自动重试，失败交给全局 toast；
 * - 写后由调用方显式 invalidate，避免隐式全表刷新。
 */
export function createQueryClient(options = {}) {
    return new QueryClient({
        defaultOptions: {
            queries: {
                staleTime: 30_000,
                gcTime: 5 * 60_000,
                refetchOnWindowFocus: false,
                retry: (failureCount, error) => {
                    const retryable = error instanceof ApiError ? error.retryable : false;
                    return retryable && failureCount < 2;
                },
            },
            mutations: {
                retry: 0,
                onError: (error) => {
                    options.onError?.(error instanceof Error ? error : new Error(String(error)));
                },
            },
        },
    });
}
/** 写操作成功后只失效相关 key，不刷新无关页面。 */
export async function invalidateAfterWrite(client, keys) {
    await Promise.all(keys.map((queryKey) => client.invalidateQueries({ queryKey })));
}
//# sourceMappingURL=query.js.map