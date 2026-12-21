/** TAN-11006：团队主页资源 API 客户端与展示辅助。 */
import { createApiClient } from "../../lib/api.js";
import { ACCESS_TOKEN_KEY, createSharedTokenStorage } from "../auth/session.js";
const KIND_LABEL = { kb: '文档', link: '链接', project: '项目' };
export function resourceKindLabel(kind) {
    return KIND_LABEL[kind] ?? kind;
}
/** 断链资源不提供可点击链接，避免把用户带到失效目标。 */
export function resourceHref(item) {
    return item.broken ? undefined : item.url;
}
export function groupResources(items) {
    const groups = new Map();
    for (const item of [...items].sort((a, b) => a.sortOrder - b.sortOrder || a.createdAt.localeCompare(b.createdAt))) {
        const name = item.group || '资源';
        const bucket = groups.get(name) ?? [];
        bucket.push(item);
        groups.set(name, bucket);
    }
    return [...groups.entries()].map(([name, groupItems]) => ({ name, items: groupItems }));
}
export function createTeamResourcesApi(client) {
    const path = (teamId) => `/api/teams/${encodeURIComponent(teamId)}`;
    return {
        async list(teamId) {
            const data = await client.get(`${path(teamId)}/resources`);
            return data.items ?? [];
        },
        async search(teamId, query, limit = 20) {
            const data = await client.get(`${path(teamId)}/resource-candidates`, {
                query: { q: query, limit },
            });
            return data.items ?? [];
        },
        async add(teamId, input) {
            const data = await client.post(`${path(teamId)}/resources`, input);
            return data.item;
        },
        async update(teamId, resourceId, input) {
            const data = await client.patch(`${path(teamId)}/resources/${encodeURIComponent(resourceId)}`, input);
            return data.item;
        },
        async remove(teamId, resourceId) {
            await client.delete(`${path(teamId)}/resources/${encodeURIComponent(resourceId)}`);
        },
    };
}
/** 与工作区其它页面一致：桌面门禁 token + 登录 Bearer。 */
export function createWorkspaceApiClient() {
    return createApiClient({
        onError: () => { },
        bearerToken: () => createSharedTokenStorage().getItem(ACCESS_TOKEN_KEY),
    });
}
//# sourceMappingURL=resources-api.js.map