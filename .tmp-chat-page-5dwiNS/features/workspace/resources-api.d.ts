/** TAN-11006：团队主页资源 API 客户端与展示辅助。 */
import { type ApiClient } from '../../lib/api.ts';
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
export declare function resourceKindLabel(kind: TeamResourceKind): string;
/** 断链资源不提供可点击链接，避免把用户带到失效目标。 */
export declare function resourceHref(item: TeamResource): string | undefined;
export declare function groupResources(items: TeamResource[]): Array<{
    name: string;
    items: TeamResource[];
}>;
export interface TeamResourcesApi {
    list(teamId: string): Promise<TeamResource[]>;
    search(teamId: string, query: string, limit?: number): Promise<ResourceCandidate[]>;
    add(teamId: string, input: CreateResourceInput): Promise<TeamResource>;
    update(teamId: string, resourceId: string, input: UpdateResourceInput): Promise<TeamResource>;
    remove(teamId: string, resourceId: string): Promise<void>;
}
export declare function createTeamResourcesApi(client: ApiClient): TeamResourcesApi;
/** 与工作区其它页面一致：桌面门禁 token + 登录 Bearer。 */
export declare function createWorkspaceApiClient(): ApiClient;
