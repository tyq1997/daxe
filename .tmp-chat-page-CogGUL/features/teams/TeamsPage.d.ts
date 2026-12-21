import { type ReactElement } from 'react';
import { type TeamsApi } from './api.ts';
export interface TeamsPageProps {
    api: TeamsApi;
    /** 初始 hash（默认 window.location.hash）；邀请页用它取 token。 */
    hash?: string;
}
/**
 * 团队页（TAN-9889 返工②）：团队列表 → 成员/邀请；`#/teams/invite?token=` 显示接受邀请。
 *
 * 所有写操作都由服务端鉴权（access token），这里只按角色隐藏按钮。
 */
export declare function TeamsPage({ api, hash }: TeamsPageProps): ReactElement;
