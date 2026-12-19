/**
 * 标签 API 客户端：只走同源 `/api/labels` 与 `/api/issues/:id/labels`。
 *
 * 复用 `lib/api.ts` 的 token 注入/超时/错误规范化，页面不直接 fetch。
 * TAN-11011 返修：团队模式下必须带 Bearer + `x-daex-team`，否则服务端门禁会拒绝。
 */

import { createApiClient, type ApiClient, type RequestOptions } from '../../lib/api.ts';
import type {
  CreateLabelGroupPayload,
  CreateLabelPayload,
  LabelGroupListResponse,
  LabelGroupRecord,
  LabelListResponse,
  LabelRecord,
  MergeLabelResult,
} from './types.ts';

export interface LabelApiOptions {
  baseUrl?: string;
  getToken?: () => string | null | undefined;
  /** M7 JWT，与 workflow-states 客户端一致。 */
  bearerToken?: () => string | null | undefined;
  /** 当前团队：作为服务端按实际团队鉴权的上下文。 */
  getTeamId?: () => string | null | undefined;
  client?: ApiClient;
}

export interface LabelApi {
  list(params?: {
    query?: string;
    teamId?: string;
    groupId?: string;
    scope?: 'all' | 'team' | 'effective';
  }): Promise<LabelRecord[]>;
  create(payload: CreateLabelPayload): Promise<LabelRecord>;
  update(
    id: string,
    payload: { version: number; name?: string; color?: string; description?: string | null },
  ): Promise<LabelRecord>;
  remove(id: string): Promise<void>;
  merge(sourceId: string, targetId: string): Promise<MergeLabelResult>;
  issueLabels(issueId: string): Promise<LabelRecord[]>;
  setIssueLabels(issueId: string, labelIds: string[]): Promise<LabelRecord[]>;
  moveToGroup(labelId: string, groupId: string | null): Promise<LabelRecord>;
}

/** TAN-11011：标签组配置 API（重命名/移动/互斥/停用/合并）。 */
export interface LabelGroupApi {
  list(params?: {
    teamId?: string;
    scope?: 'all' | 'team' | 'effective';
    query?: string;
  }): Promise<LabelGroupRecord[]>;
  create(payload: CreateLabelGroupPayload): Promise<LabelGroupRecord>;
  update(
    id: string,
    payload: {
      version: number;
      name?: string;
      position?: number;
      isExclusive?: boolean;
      isActive?: boolean;
      replacesGroupId?: string | null;
    },
  ): Promise<LabelGroupRecord>;
  remove(id: string): Promise<void>;
  merge(sourceId: string, targetId: string): Promise<MergeLabelResult>;
}

function clientOf(options: LabelApiOptions): ApiClient {
  if (options.client) return options.client;
  return createApiClient({
    ...(options.baseUrl ? { baseUrl: options.baseUrl } : {}),
    ...(options.getToken ? { getToken: options.getToken } : {}),
    ...(options.bearerToken ? { bearerToken: options.bearerToken } : {}),
  });
}

/** 每次请求都重新读取当前团队，切换团队后无需重建客户端。 */
function withTeam(options: LabelApiOptions): Pick<RequestOptions, 'headers'> {
  const teamId = options.getTeamId?.();
  return teamId ? { headers: { 'x-daex-team': teamId } } : {};
}

export function createLabelGroupApi(options: LabelApiOptions = {}): LabelGroupApi {
  const client = clientOf(options);
  return {
    async list(params = {}) {
      const body = await client.get<LabelGroupListResponse>(
        `/api/label-groups${queryString(params)}`,
        withTeam(options),
      );
      return body.items;
    },
    create(payload) {
      return client.post<LabelGroupRecord>('/api/label-groups', payload, withTeam(options));
    },
    update(id, payload) {
      return client.request<LabelGroupRecord>(`/api/label-groups/${encodeURIComponent(id)}`, {
        method: 'PATCH',
        body: payload,
        ...withTeam(options),
      });
    },
    async remove(id) {
      await client.request<void>(`/api/label-groups/${encodeURIComponent(id)}`, {
        method: 'DELETE',
        ...withTeam(options),
      });
    },
    merge(sourceId, targetId) {
      return client.post<MergeLabelResult>(
        `/api/label-groups/${encodeURIComponent(sourceId)}/merge`,
        { targetId },
        withTeam(options),
      );
    },
  };
}

function queryString(params: Record<string, string | undefined>): string {
  const search = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) {
    if (value) search.set(key, value);
  }
  const text = search.toString();
  return text ? `?${text}` : '';
}

export function createLabelApi(options: LabelApiOptions = {}): LabelApi {
  const client = clientOf(options);

  return {
    async list(params = {}) {
      const body = await client.get<LabelListResponse>(
        `/api/labels${queryString(params)}`,
        withTeam(options),
      );
      return body.items;
    },
    create(payload) {
      return client.post<LabelRecord>('/api/labels', payload, withTeam(options));
    },
    update(id, payload) {
      return client.request<LabelRecord>(`/api/labels/${encodeURIComponent(id)}`, {
        method: 'PATCH',
        body: payload,
        ...withTeam(options),
      });
    },
    async remove(id) {
      await client.request<void>(`/api/labels/${encodeURIComponent(id)}`, {
        method: 'DELETE',
        ...withTeam(options),
      });
    },
    merge(sourceId, targetId) {
      return client.post<MergeLabelResult>(
        `/api/labels/${encodeURIComponent(sourceId)}/merge`,
        { targetId },
        withTeam(options),
      );
    },
    async issueLabels(issueId) {
      const body = await client.get<LabelListResponse>(
        `/api/issues/${encodeURIComponent(issueId)}/labels`,
        withTeam(options),
      );
      return body.items;
    },
    async setIssueLabels(issueId, labelIds) {
      const body = await client.request<LabelListResponse>(
        `/api/issues/${encodeURIComponent(issueId)}/labels`,
        { method: 'PUT', body: { labelIds }, ...withTeam(options) },
      );
      return body.items;
    },
    moveToGroup(labelId, groupId) {
      return client.post<LabelRecord>(
        `/api/labels/${encodeURIComponent(labelId)}/move`,
        { groupId },
        withTeam(options),
      );
    },
  };
}
