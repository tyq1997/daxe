/** 评论 API（TAN-9833）：CRUD + @提及由服务端解析。 */
import { type ApiClient } from '../../lib/api.ts';
export interface CommentView {
    id: string;
    issueId: string;
    authorType: string;
    authorId: string;
    body: string;
    parentId: string | null;
    editedAt: string | null;
    createdAt: string;
    updatedAt: string;
    version: number;
    mentions: string[];
}
export interface CommentsApi {
    list(issueId: string): Promise<CommentView[]>;
    create(issueId: string, body: string): Promise<CommentView>;
    edit(commentId: string, body: string): Promise<CommentView>;
    /** TAN-11009：订阅开关的当前状态。 */
    status(issueId: string): Promise<boolean>;
    /** TAN-11009：逐页读取当前用户的订阅 ID，供「我的事项 → 已订阅」使用。 */
    subscribedIssues(): Promise<string[]>;
    subscribe(issueId: string): Promise<{
        subscribed: boolean;
    }>;
    unsubscribe(issueId: string): Promise<void>;
}
export declare function createCommentsApi(client?: ApiClient): CommentsApi;
