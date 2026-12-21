/** 当前团队上下文 + 按团队过滤（TAN-9891）。 */
export declare const CURRENT_TEAM_KEY = "daex.currentTeamId";
export interface TeamOption {
    id: string;
    name: string;
    key: string;
}
export interface TeamScoped {
    teamId?: string | null;
}
/** 读取当前团队；没有则返回 null（个人视图）。 */
export declare function readCurrentTeam(storage: {
    getItem(key: string): string | null;
} | null): string | null;
export declare function writeCurrentTeam(storage: {
    setItem(key: string, value: string): void;
    removeItem?(key: string): void;
} | null, teamId: string | null): void;
/**
 * 按团队过滤：选中团队时只保留该团队资源 + 个人资源（teamId 为空）。
 * 未选团队（个人视图）时保留 teamId 为空的资源。
 */
export declare function filterByTeam<T extends TeamScoped>(items: readonly T[], teamId: string | null): T[];
/** 团队切换后需要通知哪些视图刷新。 */
export declare const TEAM_CHANGED_EVENT = "daex:team-changed";
export declare function notifyTeamChanged(target: {
    dispatchEvent(event: unknown): boolean;
} | null, teamId: string | null): void;
