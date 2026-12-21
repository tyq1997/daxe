/**
 * Issue API 客户端（M1-2 列表接真实数据用）：列表 + 优先级 PATCH（带 version）。
 *
 * 只走同源 `/api/issues`，复用 `lib/api.ts` 的 token/超时/错误规范化。
 */
import { type ApiClient } from '../../lib/api.ts';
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
    version: number;
    updatedAt?: string;
    createdAt?: string;
}
export interface IssueApiOptions {
    baseUrl?: string;
    getToken?: () => string | null | undefined;
    client?: ApiClient;
}
export interface IssueApi {
    list(params?: {
        state?: string;
        limit?: number;
    }): Promise<IssueRecord[]>;
    /** 按 nextCursor 翻完所有页（limit 上限 100），避免只显示第一页。 */
    listAll(params?: {
        state?: string;
    }): Promise<IssueRecord[]>;
    /** 优先级更新：version 用于乐观锁，冲突时服务端 409。 */
    setPriority(id: string, version: number, priority: IssuePriority): Promise<IssueRecord>;
    /** 看板移动：更新 state + sortOrder（带 version 乐观锁）。 */
    move(id: string, version: number, state: string, sortOrder: number): Promise<IssueRecord>;
    /** 看板列头快速新建（需要 teamId）。 */
    create(input: {
        teamId: string;
        title: string;
        state?: string;
    }): Promise<IssueRecord>;
}
export declare function createIssueApi(options?: IssueApiOptions): IssueApi;
