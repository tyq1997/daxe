/**
 * Issue API 客户端（M1-2 列表接真实数据用）：列表 + 优先级 PATCH（带 version）。
 *
 * 只走同源 `/api/issues`，复用 `lib/api.ts` 的 token/超时/错误规范化。
 */
import { createApiClient } from "../../lib/api.js";
export function createIssueApi(options = {}) {
    const client = options.client ??
        createApiClient({
            ...(options.baseUrl ? { baseUrl: options.baseUrl } : {}),
            ...(options.getToken ? { getToken: options.getToken } : {}),
        });
    return {
        async list(params = {}) {
            const body = await client.request('/api/issues', {
                method: 'GET',
                ...(params.state || params.limit
                    ? {
                        query: {
                            ...(params.state ? { state: params.state } : {}),
                            ...(params.limit ? { limit: params.limit } : {}),
                        },
                    }
                    : {}),
            });
            return body.items;
        },
        async listAll(params = {}) {
            const all = [];
            let cursor = null;
            // 与服务端 ListIssuesQuerySchema 对齐：limit ≤ 100；最多 100 页（1 万条）防止死循环。
            for (let page = 0; page < 100; page += 1) {
                const page = await client.request('/api/issues', {
                    method: 'GET',
                    query: {
                        limit: 100,
                        ...(params.state ? { state: params.state } : {}),
                        ...(cursor ? { cursor } : {}),
                    },
                });
                all.push(...page.items);
                cursor = page.nextCursor;
                if (!cursor)
                    break;
            }
            return all;
        },
        setPriority(id, version, priority) {
            return client.request(`/api/issues/${encodeURIComponent(id)}`, {
                method: 'PATCH',
                body: { version, priority },
            });
        },
        move(id, version, state, sortOrder) {
            return client.request(`/api/issues/${encodeURIComponent(id)}`, {
                method: 'PATCH',
                body: { version, state, sortOrder },
            });
        },
        create(input) {
            return client.request('/api/issues', { method: 'POST', body: input });
        },
    };
}
//# sourceMappingURL=issues-api.js.map