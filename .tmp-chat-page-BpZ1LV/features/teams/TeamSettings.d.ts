import { type ReactElement } from 'react';
import { type TeamsApi, type TeamSummary } from './api.ts';
export interface TeamSettingsProps {
    api: TeamsApi;
    teams: TeamSummary[];
    storage?: {
        getItem(key: string): string | null;
        setItem(key: string, value: string): void;
    } | null;
    onChanged?: () => void;
}
/**
 * 团队设置（TAN-9891）：成员 / 邀请 / 角色 / 活动。
 *
 * 数据全部走服务端；角色修改与邀请成功后重新拉取，刷新页面仍生效。
 */
export declare function TeamSettings({ api, teams, storage, onChanged }: TeamSettingsProps): ReactElement;
