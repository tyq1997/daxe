/** Inbox API（TAN-9833）：未读列表 + 标记已读。 */
import { type ApiClient } from '../../lib/api.ts';
export interface InboxItem {
    id: string;
    userId: string;
    teamId: string;
    issueId: string;
    commentId: string | null;
    kind: 'mention' | 'comment' | string;
    unread: number;
    createdAt: string;
    readAt: string | null;
}
export interface InboxApi {
    list(options?: {
        unreadOnly?: boolean;
    }): Promise<InboxItem[]>;
    markRead(id: string): Promise<void>;
    markAllRead(): Promise<void>;
}
export declare function createInboxApi(client?: ApiClient): InboxApi;
