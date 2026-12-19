/**
 * Issue API 客户端（M1-2 列表接真实数据用）：列表 + 优先级 PATCH（带 version）。
 *
 * 只走同源 `/api/issues`，复用 `lib/api.ts` 的 token/超时/错误规范化。
 */

import { createApiClient, type ApiClient } from '../../lib/api.ts';
import type { IssuePriority } from '../labels/types.ts';

export interface IssueRecord {
  id: string;
  /** 人类可读编号（DCL-1）；列表必须显示它，不能拿 UUID 截断。 */
  identifier: string;
  title: string;
  state: string;
  priority: string;
  assigneeType: string | null;
  assigneeId: string | null;
  labelIds: string[];
  projectId?: string | null;
  milestoneId?: string | null;
  version: number;
  /** 看板列内手动顺序（服务端持久化值）。 */
  sortOrder: number;
  updatedAt?: string;
  createdAt?: string;
}

export interface IssueApiOptions {
  baseUrl?: string;
  getToken?: () => string | null | undefined;
  client?: ApiClient;
}

/** 一次移动涉及的完整顺序；version 用于服务端整单乐观锁校验。 */
export interface IssueOrderItem {
  id: string;
  version: number;
  state: string;
  sortOrder: number;
}

export type IssuePropertyPatch = {
  priority?: IssuePriority;
  state?: string;
  labelIds?: string[];
  assigneeType?: 'user' | 'agent' | null;
  assigneeId?: string | null;
};

export interface IssueApi {
  list(params?: { state?: string; limit?: number }): Promise<IssueRecord[]>;
  /** 按 nextCursor 翻完所有页（limit 上限 100），避免只显示第一页。 */
  listAll(params?: { state?: string; teamId?: string; signal?: AbortSignal }): Promise<IssueRecord[]>;
  /** 优先级更新：version 用于乐观锁，冲突时服务端 409。 */
  setPriority(id: string, version: number, priority: IssuePriority): Promise<IssueRecord>;
  /** 详情属性整单回写：优先级与标签共用同一 version，避免两次保存互相踩版本。 */
  setProperties(
    id: string,
    version: number,
    input: IssuePropertyPatch,
  ): Promise<IssueRecord>;
  /** 看板移动：更新 state + sortOrder（带 version 乐观锁）。 */
  move(id: string, version: number, state: string, sortOrder: number): Promise<IssueRecord>;
  /** 整列重排：单次请求在服务端事务内落库，避免多次 PATCH 部分成功。 */
  reorder(items: readonly IssueOrderItem[]): Promise<IssueRecord[]>;
  /** 看板列头快速新建（需要 teamId）。 */
  create(input: { teamId: string; title: string; state?: string }): Promise<IssueRecord>;
}

export function createIssueApi(options: IssueApiOptions = {}): IssueApi {
  const client =
    options.client ??
    createApiClient({
      ...(options.baseUrl ? { baseUrl: options.baseUrl } : {}),
      ...(options.getToken ? { getToken: options.getToken } : {}),
    });

  return {
    async list(params = {}) {
      const body = await client.request<{ items: IssueRecord[] }>('/api/issues', {
        method: 'GET',
        ...(params.state || params.limit
          ? {
              query: {
                ...(params.state ? { state: params.state } : {}),
                ...(params.limit ? { limit: params.limit } : {}),
              },
            }
          : {}),
      });
      return body.items;
    },
    async listAll(params = {}) {
      const all: IssueRecord[] = [];
      let cursor: string | null = null;
      // 与服务端 ListIssuesQuerySchema 对齐：limit ≤ 100；最多 100 页（1 万条）防止死循环。
      for (let page = 0; page < 100; page += 1) {
        const page: { items: IssueRecord[]; nextCursor: string | null } = await client.request(
          '/api/issues',
          {
            method: 'GET',
            query: {
              limit: 100,
              ...(params.state ? { state: params.state } : {}),
              ...(params.teamId ? { teamId: params.teamId } : {}),
              ...(cursor ? { cursor } : {}),
            },
            ...(params.signal ? { signal: params.signal } : {}),
          },
        );
        all.push(...page.items);
        cursor = page.nextCursor;
        if (!cursor) break;
      }
      return all;
    },
    setPriority(id, version, priority) {
      return this.setProperties(id, version, { priority });
    },
    setProperties(id, version, input) {
      return client.request<IssueRecord>(`/api/issues/${encodeURIComponent(id)}`, {
        method: 'PATCH',
        body: { ...input, version },
      });
    },
    move(id, version, state, sortOrder) {
      return client.request<IssueRecord>(`/api/issues/${encodeURIComponent(id)}`, {
        method: 'PATCH',
        body: { version, state, sortOrder },
      });
    },
    reorder(items) {
      return client
        .request<{ items: IssueRecord[] }>('/api/issues/order', {
          method: 'PUT',
          body: { items: [...items] },
        })
        .then((body) => body.items ?? []);
    },
    create(input) {
      return client.request<IssueRecord>('/api/issues', { method: 'POST', body: input });
    },
  };
}
