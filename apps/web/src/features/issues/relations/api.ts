/** 关系 / 评论 / 附件 的 HTTP 客户端（同源，复用 ApiClient 的 token 与超时）。 */
import { fetchWithSession } from '../../../lib/session-fetch.ts';
import { createApiClient, type ApiClient } from '../../../lib/api.ts';
import type { CommentView, RelationType, RelationView } from './types.ts';

export interface AttachmentMeta {
  id: string;
  issueId: string;
  name: string;
  ext: string;
  mime: string;
  size: number;
  createdAt: string;
}

export interface IssueRelationsApi {
  listRelations(issueId: string, options?: { includeReverse?: boolean }): Promise<RelationView[]>;
  addRelation(issueId: string, type: RelationType, relatedIssueId: string): Promise<RelationView>;
  removeRelation(issueId: string, relationId: string): Promise<void>;
  listComments(issueId: string): Promise<CommentView[]>;
  addComment(issueId: string, body: string): Promise<CommentView>;
  listAttachments(issueId: string): Promise<AttachmentMeta[]>;
  uploadAttachment(issueId: string, file: File): Promise<AttachmentMeta>;
  removeAttachment(issueId: string, attachmentId: string): Promise<void>;
}

export function createIssueRelationsApi(client: ApiClient = createApiClient()): IssueRelationsApi {
  return {
    async listRelations(issueId, options) {
      const data = await client.get<{ items?: RelationView[] }>(
        `/api/issues/${encodeURIComponent(issueId)}/relations`,
        { query: options?.includeReverse ? { includeReverse: true } : undefined },
      );
      return Array.isArray(data?.items) ? data.items : [];
    },
    addRelation(issueId, type, relatedIssueId) {
      return client.post<RelationView>(`/api/issues/${encodeURIComponent(issueId)}/relations`, {
        type,
        relatedIssueId,
      });
    },
    async removeRelation(issueId, relationId) {
      await client.delete<void>(
        `/api/issues/${encodeURIComponent(issueId)}/relations/${encodeURIComponent(relationId)}`,
      );
    },
    async listComments(issueId) {
      const data = await client.get<{ items?: CommentView[] }>(`/api/issues/${encodeURIComponent(issueId)}/comments`);
      return Array.isArray(data?.items) ? data.items : [];
    },
    addComment(issueId, body) {
      return client.post<CommentView>(`/api/issues/${encodeURIComponent(issueId)}/comments`, { body });
    },
    async listAttachments(issueId) {
      const data = await client.get<{ items?: AttachmentMeta[] }>(
        `/api/issues/${encodeURIComponent(issueId)}/attachments`,
      );
      return Array.isArray(data?.items) ? data.items : [];
    },
    async uploadAttachment(issueId, file) {
      const res = await fetchWithSession(`/api/issues/${encodeURIComponent(issueId)}/attachments`, {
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
      const payload = text ? (JSON.parse(text) as unknown) : {};
      if (!res.ok) {
        const message = (payload as { error?: { message?: string } }).error?.message;
        throw new Error(message ?? `上传失败（HTTP ${res.status}）`);
      }
      return payload as AttachmentMeta;
    },
    async removeAttachment(issueId, attachmentId) {
      await client.delete<void>(
        `/api/issues/${encodeURIComponent(issueId)}/attachments/${encodeURIComponent(attachmentId)}`,
      );
    },
  };
}
