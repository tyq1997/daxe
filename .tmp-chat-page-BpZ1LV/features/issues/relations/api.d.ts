/** 关系 / 评论 / 附件 的 HTTP 客户端（同源，复用 ApiClient 的 token 与超时）。 */
import { type ApiClient } from '../../../lib/api.ts';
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
    listRelations(issueId: string, options?: {
        includeReverse?: boolean;
    }): Promise<RelationView[]>;
    addRelation(issueId: string, type: RelationType, relatedIssueId: string): Promise<RelationView>;
    removeRelation(issueId: string, relationId: string): Promise<void>;
    listComments(issueId: string): Promise<CommentView[]>;
    addComment(issueId: string, body: string): Promise<CommentView>;
    listAttachments(issueId: string): Promise<AttachmentMeta[]>;
    uploadAttachment(issueId: string, file: File): Promise<AttachmentMeta>;
    removeAttachment(issueId: string, attachmentId: string): Promise<void>;
}
export declare function createIssueRelationsApi(client?: ApiClient): IssueRelationsApi;
