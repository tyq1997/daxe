/** 当前团队上下文 + 按团队过滤（TAN-9891）。 */
export const CURRENT_TEAM_KEY = 'daex.currentTeamId';
/** 读取当前团队；没有则返回 null（个人视图）。 */
export function readCurrentTeam(storage) {
    if (!storage)
        return null;
    try {
        const value = storage.getItem(CURRENT_TEAM_KEY);
        return value && value.trim() ? value.trim() : null;
    }
    catch {
        return null;
    }
}
export function writeCurrentTeam(storage, teamId) {
    if (!storage)
        return;
    try {
        // 统一写字符串：null → 空串（readCurrentTeam 会把空串归一为 null）
        storage.setItem(CURRENT_TEAM_KEY, teamId ?? '');
    }
    catch {
        // 隐私模式忽略
    }
}
/**
 * 按团队过滤：选中团队时只保留该团队资源 + 个人资源（teamId 为空）。
 * 未选团队（个人视图）时保留 teamId 为空的资源。
 */
export function filterByTeam(items, teamId) {
    return items.filter((item) => (teamId ? item.teamId === teamId || !item.teamId : !item.teamId));
}
/** 团队切换后需要通知哪些视图刷新。 */
export const TEAM_CHANGED_EVENT = 'daex:team-changed';
export function notifyTeamChanged(target, teamId) {
    if (!target)
        return;
    try {
        const EventCtor = globalThis
            .CustomEvent;
        target.dispatchEvent(EventCtor ? new EventCtor(TEAM_CHANGED_EVENT, { detail: { teamId } }) : { type: TEAM_CHANGED_EVENT });
    }
    catch {
        // 非浏览器环境（测试）忽略
    }
}
//# sourceMappingURL=team-context.js.map