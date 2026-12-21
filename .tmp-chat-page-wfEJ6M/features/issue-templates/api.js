import { createApiClient } from "../../lib/api.js";
import { ACCESS_TOKEN_KEY, createSharedTokenStorage } from "../auth/session.js";
import { labelTeamHeaders } from "../labels/team-auth.js";
function defaultClient() {
    return createApiClient({
        bearerToken: () => createSharedTokenStorage().getItem(ACCESS_TOKEN_KEY),
    });
}
/** TAN-11012：事项模板 API；云端 JWT 需带 x-daex-team，桌面静态令牌由客户端自动注入。 */
export function createIssueTemplatesApi(options = {}) {
    const client = options.client ?? defaultClient();
    const headers = options.teamHeaders ?? labelTeamHeaders;
    return {
        async list(teamId, includeInactive = false) {
            const response = await client.get('/api/issue-templates', {
                query: {
                    ...(teamId ? { teamId } : {}),
                    ...(includeInactive ? { includeInactive: true } : {}),
                },
                headers: headers(teamId),
            });
            return response.items ?? [];
        },
        async getDefault(teamId) {
            const response = await client.get('/api/issue-templates/default', { query: { teamId }, headers: headers(teamId) });
            return response.item ?? null;
        },
        async create(payload, contextTeamId) {
            return client.post('/api/issue-templates', payload, {
                headers: headers(contextTeamId ?? payload.teamId ?? undefined),
            });
        },
        async update(id, payload, teamId) {
            return client.patch(`/api/issue-templates/${encodeURIComponent(id)}`, payload, { headers: headers(teamId ?? undefined) });
        },
        async copy(id, payload, teamId) {
            return client.post(`/api/issue-templates/${encodeURIComponent(id)}/copy`, payload, { headers: headers(teamId ?? payload.teamId ?? undefined) });
        },
        async deactivate(id, version, teamId) {
            return client.post(`/api/issue-templates/${encodeURIComponent(id)}/deactivate`, { version }, { headers: headers(teamId ?? undefined) });
        },
        async setDefault(id, version, teamId) {
            return client.post(`/api/issue-templates/${encodeURIComponent(id)}/default`, { version }, { headers: headers(teamId ?? undefined) });
        },
        async apply(id, payload) {
            return client.post(`/api/issue-templates/${encodeURIComponent(id)}/apply`, payload, { headers: headers(payload.teamId) });
        },
        async policy(teamId) {
            const response = await client.get(`/api/teams/${encodeURIComponent(teamId)}/template-policy`, { headers: headers(teamId) });
            return response.policy;
        },
        async updatePolicy(teamId, policy) {
            const response = await client.put(`/api/teams/${encodeURIComponent(teamId)}/template-policy`, policy, { headers: headers(teamId) });
            return response.policy;
        },
        async archiveField(teamId, key, payload) {
            const response = await client.post(`/api/teams/${encodeURIComponent(teamId)}/template-fields/${encodeURIComponent(key)}/archive`, payload, { headers: headers(teamId) });
            return response.policy;
        },
        async restoreField(teamId, key) {
            const response = await client.post(`/api/teams/${encodeURIComponent(teamId)}/template-fields/${encodeURIComponent(key)}/restore`, {}, { headers: headers(teamId) });
            return response.policy;
        },
    };
}
//# sourceMappingURL=api.js.map