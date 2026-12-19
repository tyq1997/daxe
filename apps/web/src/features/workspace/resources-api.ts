/** TAN-11006：团队主页资源 API 客户端与展示辅助。 */
import { createApiClient, type ApiClient } from '../../lib/api.ts';
import { ACCESS_TOKEN_KEY, createSharedTokenStorage } from '../auth/session.ts';

export type TeamResourceKind = 'kb' | 'link' | 'project';

export interface TeamResource {
  id: string;
  teamId: string;
  kind: TeamResourceKind;
  /** 失效资源不返回来源 ID / URL，避免泄漏无权访问的元数据。 */
  refId?: string;
  title: string;
  url?: string;
  group: string;
  sortOrder: number;
  broken: boolean;
  brokenReason: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface ResourceCandidate {
  kind: 'kb' | 'project';
  refId: string;
  title: string;
  subtitle: string;
  url: string;
}

export interface CreateResourceInput {
  kind: TeamResourceKind;
  refId?: string;
  url?: string;
  title?: string;
  group?: string;
  sortOrder?: number;
}

export interface UpdateResourceInput {
  group?: string;
  sortOrder?: number;
}

const KIND_LABEL: Record<TeamResourceKind, string> = { kb: '文档', link: '链接', project: '项目' };

export function resourceKindLabel(kind: TeamResourceKind): string {
  return KIND_LABEL[kind] ?? kind;
}

/** 断链资源不提供可点击链接，避免把用户带到失效目标。 */
export function resourceHref(item: TeamResource): string | undefined {
  return item.broken ? undefined : item.url;
}

export function groupResources(items: TeamResource[]): Array<{ name: string; items: TeamResource[] }> {
  const groups = new Map<string, TeamResource[]>();
  for (const item of [...items].sort((a, b) => a.sortOrder - b.sortOrder || a.createdAt.localeCompare(b.createdAt))) {
    const name = item.group || '资源';
    const bucket = groups.get(name) ?? [];
    bucket.push(item);
    groups.set(name, bucket);
  }
  return [...groups.entries()].map(([name, groupItems]) => ({ name, items: groupItems }));
}

export interface TeamResourcesApi {
  list(teamId: string): Promise<TeamResource[]>;
  search(teamId: string, query: string, limit?: number): Promise<ResourceCandidate[]>;
  add(teamId: string, input: CreateResourceInput): Promise<TeamResource>;
  update(teamId: string, resourceId: string, input: UpdateResourceInput): Promise<TeamResource>;
  remove(teamId: string, resourceId: string): Promise<void>;
}

export function createTeamResourcesApi(client: ApiClient): TeamResourcesApi {
  const path = (teamId: string) => `/api/teams/${encodeURIComponent(teamId)}`;
  return {
    async list(teamId) {
      const data = await client.get<{ items?: TeamResource[] }>(`${path(teamId)}/resources`);
      return data.items ?? [];
    },
    async search(teamId, query, limit = 20) {
      const data = await client.get<{ items?: ResourceCandidate[] }>(`${path(teamId)}/resource-candidates`, {
        query: { q: query, limit },
      });
      return data.items ?? [];
    },
    async add(teamId, input) {
      const data = await client.post<{ item: TeamResource }>(`${path(teamId)}/resources`, input);
      return data.item;
    },
    async update(teamId, resourceId, input) {
      const data = await client.patch<{ item: TeamResource }>(`${path(teamId)}/resources/${encodeURIComponent(resourceId)}`, input);
      return data.item;
    },
    async remove(teamId, resourceId) {
      await client.delete(`${path(teamId)}/resources/${encodeURIComponent(resourceId)}`);
    },
  };
}

/** 与工作区其它页面一致：桌面门禁 token + 登录 Bearer。 */
export function createWorkspaceApiClient(): ApiClient {
  return createApiClient({
    onError: () => {},
    bearerToken: () => createSharedTokenStorage().getItem(ACCESS_TOKEN_KEY),
  });
}
