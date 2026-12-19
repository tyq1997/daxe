/** Inbox API（TAN-9833）：未读列表 + 标记已读。 */
import { createApiClient, type ApiClient } from '../../lib/api.ts';

export interface InboxItem {
  id: string;
  userId: string;
  teamId: string;
  issueId: string;
  commentId: string | null;
  kind: 'mention' | 'comment' | 'reply' | 'issue_assigned' | 'issue_state' | 'issue_updated' | 'patrol_result' | 'admin' | string;
  unread: number;
  createdAt: string;
  readAt: string | null;
  title?: string | null;
  body?: string | null;
  /** AND-13：账号级通知序号与目标引用（不含正文）。 */
  seq?: number;
  targetType?: string;
  targetId?: string | null;
  targetAvailable?: boolean;
  actorType?: string | null;
  actorId?: string | null;
  payload?: unknown;
}

export interface InboxApi {
  list(options?: { unreadOnly?: boolean }): Promise<InboxItem[]>;
  markRead(id: string): Promise<void>;
  markAllRead(): Promise<void>;
  /** AND-13：账号级未读数；旧注入实现可省略，列表会退回本地统计。 */
  unreadCount?(): Promise<number>;
}

export function createInboxApi(client: ApiClient = createApiClient()): InboxApi {
  return {
    async list(options = {}) {
      const res = await client.request<{ items: InboxItem[] }>('/api/notifications', {
        method: 'GET',
        query: options.unreadOnly ? { unread: 1 } : {},
      });
      return res.items;
    },
    async markRead(id) {
      await client.request(`/api/notifications/${encodeURIComponent(id)}/read`, {
        method: 'POST',
        body: {},
      });
    },
    async markAllRead() {
      await client.request('/api/notifications/read-all', { method: 'POST', body: {} });
    },
    async unreadCount() {
      const res = await client.request<{ unreadCount: number }>('/api/notifications/unread-count', {
        method: 'GET',
      });
      return res.unreadCount;
    },
  };
}
