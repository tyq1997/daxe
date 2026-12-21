/** 评论 API（TAN-9833）：CRUD + @提及由服务端解析。 */
import { createApiClient } from "../../lib/api.js";
const SUBSCRIPTION_PAGE_LIMIT = 100;
const MAX_SUBSCRIPTION_PAGES = 100;
export function createCommentsApi(client = createApiClient()) {
    return {
        async list(issueId) {
            const res = await client.request(`/api/issues/${encodeURIComponent(issueId)}/comments`, { method: 'GET' });
            return res.items;
        },
        create(issueId, body) {
            return client.request(`/api/issues/${encodeURIComponent(issueId)}/comments`, {
                method: 'POST',
                body: { body },
            });
        },
        edit(commentId, body) {
            return client.request(`/api/comments/${encodeURIComponent(commentId)}`, {
                method: 'PATCH',
                body: { body },
            });
        },
        async status(issueId) {
            const result = await client.request(`/api/issues/${encodeURIComponent(issueId)}/subscription`, { method: 'GET' });
            return result.subscribed;
        },
        async subscribedIssues() {
            const ids = [];
            let cursor = null;
            for (let page = 0; page < MAX_SUBSCRIPTION_PAGES; page += 1) {
                const query = { limit: SUBSCRIPTION_PAGE_LIMIT };
                if (cursor)
                    query['cursor'] = cursor;
                const result = await client.request('/api/issue-subscriptions', { method: 'GET', query });
                ids.push(...(result.issueIds ?? []));
                cursor = result.nextCursor ?? null;
                if (!cursor || (result.issueIds ?? []).length === 0)
                    break;
            }
            return ids;
        },
        subscribe(issueId) {
            return client.request(`/api/issues/${encodeURIComponent(issueId)}/subscription`, { method: 'POST', body: {} });
        },
        async unsubscribe(issueId) {
            // 与服务端测试一致：显式发送空 JSON 对象，避免只带 JSON 头却没有 body 的 400。
            await client.request(`/api/issues/${encodeURIComponent(issueId)}/subscription`, {
                method: 'DELETE',
                body: {},
            });
        },
    };
}
//# sourceMappingURL=api.js.map