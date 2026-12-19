/** 评论 API（TAN-9833 / UX03）：CRUD + 单层回复 + 回执幂等 + @提及由服务端解析。 */
import { ApiError, createApiClient, type ApiClient } from '../../lib/api.ts';

export interface CommentView {
  id: string;
  issueId: string;
  authorType: string;
  authorId: string;
  /** UX03：服务端按作者记录解析的展示名；老接口/测试可缺省。 */
  authorName?: string;
  body: string;
  parentId: string | null;
  editedAt: string | null;
  createdAt: string;
  updatedAt: string;
  version: number;
  mentions: string[];
}

export interface CreateCommentOptions {
  /** 单层回复的目标评论 ID；根评论传 null。 */
  parentId?: string | null;
  /** 每次提交生成一个；超时按同一 key 先查回执再重试。 */
  clientKey?: string;
}

export interface RetryCommentOptions extends CreateCommentOptions {
  /** 待确认重试必须沿用首次提交的 key，服务端按此去重。 */
  clientKey: string;
}

/** UX03 返修：提交结果必须三态。202/404 回执是 pending，绝不能当成已保存。 */
export type CommentSubmitResult =
  | { status: 'confirmed'; comment: CommentView }
  | { status: 'pending'; clientKey: string };

export interface CommentsApi {
  list(issueId: string): Promise<CommentView[]>;
  create(issueId: string, body: string, options?: CreateCommentOptions): Promise<CommentSubmitResult>;
  /** 待确认后重试：先用同一 key 查回执，仍未落库再用同一 key 重发。 */
  retry?(issueId: string, body: string, options: RetryCommentOptions): Promise<CommentSubmitResult>;
  /** UX03：当前登录账号，用于编辑权限与草稿隔离；未登录返回 null。 */
  me?(): Promise<{ id: string } | null>;
  /** UX03：查询该次提交是否已落库；202 与 404 均返回 pending。 */
  receipt?(issueId: string, clientKey: string): Promise<CommentSubmitResult>;
  edit(commentId: string, body: string): Promise<CommentView>;
  /** TAN-11009：订阅开关的当前状态。 */
  status(issueId: string): Promise<boolean>;
  /** TAN-11009：逐页读取当前用户的订阅 ID，供「我的事项 → 已订阅」使用。 */
  subscribedIssues(): Promise<string[]>;
  subscribe(issueId: string): Promise<{ subscribed: boolean }>;
  unsubscribe(issueId: string): Promise<void>;
}

const SUBSCRIPTION_PAGE_LIMIT = 100;
const MAX_SUBSCRIPTION_PAGES = 100;

export function newClientKey(): string {
  const cryptoRef = globalThis.crypto;
  if (cryptoRef && typeof cryptoRef.randomUUID === 'function') return cryptoRef.randomUUID();
  return `c-${Date.now()}-${Math.random().toString(36).slice(2)}`;
}

/** 只有带 id 且确实属于当前事项的记录才算已确认保存。 */
function isConfirmedComment(issueId: string, value: unknown): value is CommentView {
  if (!value || typeof value !== 'object') return false;
  const record = value as Record<string, unknown>;
  return (
    typeof record['id'] === 'string' &&
    record['id'].length > 0 &&
    typeof record['issueId'] === 'string' &&
    record['issueId'] === issueId
  );
}

/** 超时/网络异常属于「结果未知」，与明确的 4xx 失败分开处理。 */
function isUncertain(cause: unknown): boolean {
  return (
    cause instanceof ApiError &&
    (cause.code === 'TIMEOUT' || cause.code === 'NETWORK' || cause.code === 'ABORTED')
  );
}

async function fetchReceipt(
  client: ApiClient,
  issueId: string,
  clientKey: string,
): Promise<CommentSubmitResult> {
  const pending: CommentSubmitResult = { status: 'pending', clientKey };
  try {
    // 202 是 2xx，通用 ApiClient 不会抛错：body 为 { pending: true }，必须按形状判定。
    const value = await client.get<unknown>(
      `/api/issues/${encodeURIComponent(issueId)}/comments/receipt`,
      { query: { clientKey } },
    );
    return isConfirmedComment(issueId, value) ? { status: 'confirmed', comment: value } : pending;
  } catch (cause) {
    if (cause instanceof ApiError && (cause.status === 202 || cause.status === 404)) return pending;
    throw cause;
  }
}

export function createCommentsApi(client: ApiClient = createApiClient()): CommentsApi {
  return {
    async list(issueId) {
      const res = await client.request<{ items: CommentView[] }>(
        `/api/issues/${encodeURIComponent(issueId)}/comments`,
        { method: 'GET' },
      );
      return res.items;
    },
    async create(issueId, body, options = {}) {
      const clientKey = options.clientKey ?? newClientKey();
      const url = `/api/issues/${encodeURIComponent(issueId)}/comments`;
      const payload = { body, parentId: options.parentId ?? null, clientKey };
      const post = async (): Promise<CommentSubmitResult> => {
        const value = await client.request<unknown>(url, { method: 'POST', body: payload });
        // 正常为 201 CommentView；202 { pending: true } 或无 id 的响应只算待确认。
        return isConfirmedComment(issueId, value)
          ? { status: 'confirmed', comment: value }
          : { status: 'pending', clientKey };
      };
      try {
        return await post();
      } catch (cause) {
        if (!isUncertain(cause)) throw cause;
        // 写请求不自动重发：先用同一 key 查回执；仍待确认则交 UI 保留草稿并提示重试。
        try {
          const existing = await fetchReceipt(client, issueId, clientKey);
          if (existing.status === 'confirmed') return existing;
        } catch {
          // 回执查询失败也不换 key，用户重试时服务端仍按同一 key 去重。
        }
        return { status: 'pending', clientKey };
      }
    },
    async retry(issueId, body, options) {
      const clientKey = options.clientKey;
      const url = `/api/issues/${encodeURIComponent(issueId)}/comments`;
      const payload = { body, parentId: options.parentId ?? null, clientKey };
      try {
        const existing = await fetchReceipt(client, issueId, clientKey);
        if (existing.status === 'confirmed') return existing;
      } catch {
        // 回执暂时查不到时按同一 key 重发，服务端幂等去重。
      }
      try {
        const value = await client.request<unknown>(url, { method: 'POST', body: payload });
        return isConfirmedComment(issueId, value)
          ? { status: 'confirmed', comment: value }
          : { status: 'pending', clientKey };
      } catch (cause) {
        if (cause instanceof ApiError && (cause.status === 409 || cause.code === 'IDEMPOTENT_IN_PROGRESS')) {
          // 服务端仍在用同一 key 处理原请求：继续待确认，不是失败。
          return { status: 'pending', clientKey };
        }
        if (!isUncertain(cause)) throw cause;
        try {
          const existing = await fetchReceipt(client, issueId, clientKey);
          if (existing.status === 'confirmed') return existing;
        } catch {
          // 同上：保留 pending，绝不把未确认结果当成功。
        }
        return { status: 'pending', clientKey };
      }
    },
    async me() {
      try {
        const result = await client.get<{ user: { id: string } }>('/api/auth/me');
        return result?.user?.id ? { id: result.user.id } : null;
      } catch (cause) {
        if (cause instanceof ApiError && cause.status === 401) return null;
        throw cause;
      }
    },
    receipt(issueId, clientKey) {
      return fetchReceipt(client, issueId, clientKey);
    },
    edit(commentId, body) {
      return client.request<CommentView>(`/api/comments/${encodeURIComponent(commentId)}`, {
        method: 'PATCH',
        body: { body },
      });
    },
    async status(issueId) {
      const result = await client.request<{ subscribed: boolean }>(
        `/api/issues/${encodeURIComponent(issueId)}/subscription`,
        { method: 'GET' },
      );
      return result.subscribed;
    },
    async subscribedIssues() {
      const ids: string[] = [];
      let cursor: string | null = null;
      for (let page = 0; page < MAX_SUBSCRIPTION_PAGES; page += 1) {
        const query: Record<string, string | number> = { limit: SUBSCRIPTION_PAGE_LIMIT };
        if (cursor) query['cursor'] = cursor;
        const result = await client.request<{ issueIds: string[]; nextCursor: string | null }>(
          '/api/issue-subscriptions',
          { method: 'GET', query },
        );
        ids.push(...(result.issueIds ?? []));
        cursor = result.nextCursor ?? null;
        if (!cursor || (result.issueIds ?? []).length === 0) break;
      }
      return ids;
    },
    subscribe(issueId) {
      return client.request<{ subscribed: boolean }>(
        `/api/issues/${encodeURIComponent(issueId)}/subscription`,
        { method: 'POST', body: {} },
      );
    },
    async unsubscribe(issueId) {
      // 与服务端测试一致：显式发送空 JSON 对象，避免只带 JSON 头却没有 body 的 400。
      await client.request(`/api/issues/${encodeURIComponent(issueId)}/subscription`, {
        method: 'DELETE',
        body: {},
      });
    },
  };
}