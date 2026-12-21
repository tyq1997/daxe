/**
 * 标签 API 客户端：只走同源 `/api/labels` 与 `/api/issues/:id/labels`。
 *
 * 复用 `lib/api.ts` 的 token 注入/超时/错误规范化，页面不直接 fetch。
 * TAN-11011 返修：团队模式下必须带 Bearer + `x-daex-team`，否则服务端门禁会拒绝。
 */
import { type ApiClient } from '../../lib/api.ts';
import type { CreateLabelGroupPayload, CreateLabelPayload, LabelGroupRecord, LabelRecord, MergeLabelResult } from './types.ts';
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
    update(id: string, payload: {
        version: number;
        name?: string;
        color?: string;
        description?: string | null;
    }): Promise<LabelRecord>;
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
    update(id: string, payload: {
        version: number;
        name?: string;
        position?: number;
        isExclusive?: boolean;
        isActive?: boolean;
        replacesGroupId?: string | null;
    }): Promise<LabelGroupRecord>;
    remove(id: string): Promise<void>;
    merge(sourceId: string, targetId: string): Promise<MergeLabelResult>;
}
export declare function createLabelGroupApi(options?: LabelApiOptions): LabelGroupApi;
export declare function createLabelApi(options?: LabelApiOptions): LabelApi;
