import { type ReactElement } from 'react';
import type { TeamSummary } from './api.ts';
export interface TeamSwitcherProps {
    teams: TeamSummary[];
    storage?: {
        getItem(key: string): string | null;
        setItem(key: string, value: string): void;
    } | null;
    onChange?: (teamId: string | null) => void;
}
/**
 * 顶部团队切换（TAN-9891）。
 *
 * - 选中团队写入 localStorage 并广播 `daex:team-changed`；
 * - 「个人」选项表示不按团队过滤；
 * - issue/agent/知识库列表监听该事件后按 `filterByTeam` 过滤。
 */
export declare function TeamSwitcher({ teams, storage, onChange }: TeamSwitcherProps): ReactElement;
