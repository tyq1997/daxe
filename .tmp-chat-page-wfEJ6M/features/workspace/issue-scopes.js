export function teamIssues(issues, teamId) {
    return teamId ? issues.filter((issue) => issue.teamId === teamId) : [];
}
/**
 * 「我的事项」的四个页签都基于同一批真实数据：
 * assigned 只认用户类型的 assignee（Agent 不算「分配给我」），
 * created 用服务端 creatorId 而不是本地 token，subscribed 用 API 返回的订阅 ID 集合。
 */
export function myIssues(issues, userId, tab, subscriptions = []) {
    if (!userId)
        return [];
    const subscribed = new Set(subscriptions);
    const mine = issues.filter((issue) => (issue.assignee?.type === 'user' && issue.assignee.id === userId)
        || (issue.creatorType === 'user' && issue.creatorId === userId)
        || subscribed.has(issue.id));
    if (tab === 'assigned')
        return mine.filter((issue) => issue.assignee?.type === 'user' && issue.assignee.id === userId);
    if (tab === 'created')
        return mine.filter((issue) => issue.creatorType === 'user' && issue.creatorId === userId);
    if (tab === 'subscribed')
        return mine.filter((issue) => subscribed.has(issue.id));
    return [...mine].sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt)).slice(0, 12);
}
//# sourceMappingURL=issue-scopes.js.map