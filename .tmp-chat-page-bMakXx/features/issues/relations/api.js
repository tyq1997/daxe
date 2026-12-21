/** 关系 / 评论 / 附件 的 HTTP 客户端（同源，复用 ApiClient 的 token 与超时）。 */
import { createApiClient } from "../../../lib/api.js";
export function createIssueRelationsApi(client = createApiClient()) {
    return {
        async listRelations(issueId, options) {
            const data = await client.get(`/api/issues/${encodeURIComponent(issueId)}/relations`, { query: options?.includeReverse ? { includeReverse: true } : undefined });
            return Array.isArray(data?.items) ? data.items : [];
        },
        addRelation(issueId, type, relatedIssueId) {
            return client.post(`/api/issues/${encodeURIComponent(issueId)}/relations`, {
                type,
                relatedIssueId,
            });
        },
        async removeRelation(issueId, relationId) {
            await client.delete(`/api/issues/${encodeURIComponent(issueId)}/relations/${encodeURIComponent(relationId)}`);
        },
        async listComments(issueId) {
            const data = await client.get(`/api/issues/${encodeURIComponent(issueId)}/comments`);
            return Array.isArray(data?.items) ? data.items : [];
        },
        addComment(issueId, body) {
            return client.post(`/api/issues/${encodeURIComponent(issueId)}/comments`, { body });
        },
        async listAttachments(issueId) {
            const data = await client.get(`/api/issues/${encodeURIComponent(issueId)}/attachments`);
            return Array.isArray(data?.items) ? data.items : [];
        },
        async uploadAttachment(issueId, file) {
            const res = await fetch(`/api/issues/${encodeURIComponent(issueId)}/attachments`, {
                method: 'POST',
                headers: {
                    'content-type': 'application/octet-stream',
                    'x-file-name': file.name,
                    'x-file-mime': file.type,
                    'x-daex-token': localStorage.getItem('daex.token') ?? '',
                },
                body: file,
            });
            const text = await res.text();
            const payload = text ? JSON.parse(text) : {};
            if (!res.ok) {
                const message = payload.error?.message;
                throw new Error(message ?? `上传失败（HTTP ${res.status}）`);
            }
            return payload;
        },
        async removeAttachment(issueId, attachmentId) {
            await client.delete(`/api/issues/${encodeURIComponent(issueId)}/attachments/${encodeURIComponent(attachmentId)}`);
        },
    };
}
//# sourceMappingURL=api.js.map