/** Inbox API（TAN-9833）：未读列表 + 标记已读。 */
import { createApiClient } from "../../lib/api.js";
export function createInboxApi(client = createApiClient()) {
    return {
        async list(options = {}) {
            const res = await client.request('/api/inbox', {
                method: 'GET',
                query: options.unreadOnly ? { unread: 1 } : {},
            });
            return res.items;
        },
        async markRead(id) {
            await client.request(`/api/inbox/${encodeURIComponent(id)}/read`, { method: 'POST', body: {} });
        },
        async markAllRead() {
            await client.request('/api/inbox/read-all', { method: 'POST', body: {} });
        },
    };
}
//# sourceMappingURL=api.js.map