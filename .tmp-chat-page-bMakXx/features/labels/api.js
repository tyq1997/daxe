/**
 * 标签 API 客户端：只走同源 `/api/labels` 与 `/api/issues/:id/labels`。
 *
 * 复用 `lib/api.ts` 的 token 注入/超时/错误规范化，页面不直接 fetch。
 * TAN-11011 返修：团队模式下必须带 Bearer + `x-daex-team`，否则服务端门禁会拒绝。
 */
import { createApiClient } from "../../lib/api.js";
function clientOf(options) {
    if (options.client)
        return options.client;
    return createApiClient({
        ...(options.baseUrl ? { baseUrl: options.baseUrl } : {}),
        ...(options.getToken ? { getToken: options.getToken } : {}),
        ...(options.bearerToken ? { bearerToken: options.bearerToken } : {}),
    });
}
/** 每次请求都重新读取当前团队，切换团队后无需重建客户端。 */
function withTeam(options) {
    const teamId = options.getTeamId?.();
    return teamId ? { headers: { 'x-daex-team': teamId } } : {};
}
export function createLabelGroupApi(options = {}) {
    const client = clientOf(options);
    return {
        async list(params = {}) {
            const body = await client.get(`/api/label-groups${queryString(params)}`, withTeam(options));
            return body.items;
        },
        create(payload) {
            return client.post('/api/label-groups', payload, withTeam(options));
        },
        update(id, payload) {
            return client.request(`/api/label-groups/${encodeURIComponent(id)}`, {
                method: 'PATCH',
                body: payload,
                ...withTeam(options),
            });
        },
        async remove(id) {
            await client.request(`/api/label-groups/${encodeURIComponent(id)}`, {
                method: 'DELETE',
                ...withTeam(options),
            });
        },
        merge(sourceId, targetId) {
            return client.post(`/api/label-groups/${encodeURIComponent(sourceId)}/merge`, { targetId }, withTeam(options));
        },
    };
}
function queryString(params) {
    const search = new URLSearchParams();
    for (const [key, value] of Object.entries(params)) {
        if (value)
            search.set(key, value);
    }
    const text = search.toString();
    return text ? `?${text}` : '';
}
export function createLabelApi(options = {}) {
    const client = clientOf(options);
    return {
        async list(params = {}) {
            const body = await client.get(`/api/labels${queryString(params)}`, withTeam(options));
            return body.items;
        },
        create(payload) {
            return client.post('/api/labels', payload, withTeam(options));
        },
        update(id, payload) {
            return client.request(`/api/labels/${encodeURIComponent(id)}`, {
                method: 'PATCH',
                body: payload,
                ...withTeam(options),
            });
        },
        async remove(id) {
            await client.request(`/api/labels/${encodeURIComponent(id)}`, {
                method: 'DELETE',
                ...withTeam(options),
            });
        },
        merge(sourceId, targetId) {
            return client.post(`/api/labels/${encodeURIComponent(sourceId)}/merge`, { targetId }, withTeam(options));
        },
        async issueLabels(issueId) {
            const body = await client.get(`/api/issues/${encodeURIComponent(issueId)}/labels`, withTeam(options));
            return body.items;
        },
        async setIssueLabels(issueId, labelIds) {
            const body = await client.request(`/api/issues/${encodeURIComponent(issueId)}/labels`, { method: 'PUT', body: { labelIds }, ...withTeam(options) });
            return body.items;
        },
        moveToGroup(labelId, groupId) {
            return client.post(`/api/labels/${encodeURIComponent(labelId)}/move`, { groupId }, withTeam(options));
        },
    };
}
//# sourceMappingURL=api.js.map